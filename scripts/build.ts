// Makes what the site loads from the originals in assets-src/ (see fetch.ts) into
// ../soumetsu-cdn/, which upload.ts puts online, and the rest into dist/. Only remakes what
// changed:
// `npm run build`
//
// 1. ../soumetsu-cdn/icons/<kind>/<id>.webp, shrunk to fit ICON_SIZES. An icon is remade when
//    its original is newer, so after changing ICON_SIZES or QUALITY, delete
//    ../soumetsu-cdn/icons/ to remake them all.
// 2. ../soumetsu-cdn/art/wish/<id>.webp and dist/art/cutout/<id>.webp (see wish-art.ts), and
//    <id>@2x.webp of each at twice the scale, in dist/art/wish/ and dist/art/cutout/. Making it
//    upscales the originals (see upscale.ts), which takes a few seconds a character and downloads
//    the model the first time. Art is remade when its inputs change, tracked in .inputs.json in
//    dist/art/wish/.
// 3. ../soumetsu-cdn/art/wish-thumb/<id>.webp, the 1× art shrunk to THUMB_WIDTH for the site's
//    small cards, made with it. A missing thumbnail is made on its own from the 1× art alone, so
//    after changing THUMB_WIDTH, delete ../soumetsu-cdn/art/wish-thumb/ to remake them all.
// 4. dist/data/cutouts.json, the IDs of the characters with a cutout.

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, parse } from 'node:path';
import sharp from 'sharp';
import { MODEL_SHA256 as UPSCALER } from './upscale.ts';
import {
    CDN_DIR,
    CUTOUT_OUT_DIR,
    cutout,
    FEATHER,
    maskFile,
    maskFits,
    NO_CUTOUT,
    readAlignments,
    readMasks,
    ROOT,
    WISH_2X_OUT_DIR,
    WISH_OUT_DIR,
    wishArt,
    wishSources,
    ZOOM
} from './wish-art.ts';

const QUALITY = 80;
/** The art's scales: <id>.webp at 1×, <id>@2x.webp at 2×. */
const SCALES = [1, 2];
const THUMB_OUT_DIR = join(CDN_DIR, 'art/wish-thumb');
/** The thumbnails' width in px: half the close-up art's. */
const THUMB_WIDTH = 178;
const ICON_SRC_DIR = join(ROOT, 'assets-src/icons');
const ICON_OUT_DIR = join(CDN_DIR, 'icons');
const DATA_OUT_DIR = join(ROOT, 'dist/data');
/** The largest width and height for each kind's icons, in px. */
const ICON_SIZES: Record<string, number> = {
    characters: 256,
    weapons: 256,
    artifacts: 256,
    elements: 128,
    'weapon-types': 128,
    portraits: 256
};
const INPUTS = join(WISH_2X_OUT_DIR, '.inputs.json');

const modified = async (file?: string) => file && (await stat(file)).mtimeMs;

// Icons.

let iconsMade = 0;
let iconsUnchanged = 0;
for (const [kind, size] of Object.entries(ICON_SIZES)) {
    const dir = join(ICON_SRC_DIR, kind);
    if (!existsSync(dir)) continue;
    await mkdir(join(ICON_OUT_DIR, kind), { recursive: true });
    for (const name of await readdir(dir)) {
        if (!/\.(png|webp)$/.test(name)) continue;
        const src = join(dir, name);
        const out = join(ICON_OUT_DIR, kind, `${parse(name).name}.webp`);
        if (existsSync(out) && (await modified(out))! >= (await modified(src))!) {
            iconsUnchanged++;
            continue;
        }
        await sharp(src)
            .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: QUALITY })
            .toFile(out);
        iconsMade++;
    }
}
console.log(`Icons: ${iconsMade} made, ${iconsUnchanged} unchanged`);

// The wish art.

const alignments = await readAlignments();
const masks = await readMasks();
await mkdir(WISH_OUT_DIR, { recursive: true });
await mkdir(WISH_2X_OUT_DIR, { recursive: true });
await mkdir(CUTOUT_OUT_DIR, { recursive: true });
await mkdir(THUMB_OUT_DIR, { recursive: true });
await mkdir(DATA_OUT_DIR, { recursive: true });
const previous: Record<string, string> = existsSync(INPUTS)
    ? JSON.parse(await readFile(INPUTS, 'utf8'))
    : {};
const inputs: Record<string, string> = {};
const unaligned: string[] = [];
const uncut: string[] = [];
const cutouts: string[] = [];
let artMade = 0;
let thumbsMade = 0;

const thumbnail = (art: Buffer, file: string) =>
    sharp(art)
        .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
        .webp({ quality: QUALITY })
        .toFile(file);

for (const s of await wishSources()) {
    const alignment = alignments[s.id];
    if (s.closeUp && !alignment) {
        unaligned.push(s.id);
        continue;
    }
    const mask = maskFile(s.id);
    let cut = !NO_CUTOUT.has(s.id);
    if (cut && !maskFits(s, alignment, masks)) {
        uncut.push(s.id);
        cut = false;
    }
    const names = SCALES.map((k) => `${s.id}${k === 1 ? '' : `@${k}x`}.webp`);
    const files = SCALES.map((k, i) => join(k === 1 ? WISH_OUT_DIR : WISH_2X_OUT_DIR, names[i]));
    const cutoutFiles = names.map((name) => join(CUTOUT_OUT_DIR, name));
    const thumbFile = join(THUMB_OUT_DIR, `${s.id}.webp`);
    if (cut) cutouts.push(s.id);
    else for (const file of cutoutFiles) await rm(file, { force: true });
    const key = JSON.stringify([
        await modified(s.splash),
        await modified(s.closeUp),
        alignment,
        cut && (await modified(mask)),
        ZOOM,
        FEATHER,
        QUALITY,
        UPSCALER
    ]);
    inputs[s.id] = key;
    const outputs = cut ? [...files, ...cutoutFiles] : files;
    const artUnchanged = previous[s.id] === key && outputs.every((file) => existsSync(file));
    if (artUnchanged && existsSync(thumbFile)) continue;

    const started = performance.now();
    if (artUnchanged) {
        await thumbnail(await (await wishArt(s, alignment, 1)).png().toBuffer(), thumbFile);
    } else {
        for (const [i, k] of SCALES.entries()) {
            const art = await (await wishArt(s, alignment, k)).png().toBuffer();
            await sharp(art).webp({ quality: QUALITY }).toFile(files[i]);
            if (k === 1) await thumbnail(art, thumbFile);
            if (!cut) continue;
            await (await cutout(art, mask, k)).webp({ quality: QUALITY }).toFile(cutoutFiles[i]);
        }
        artMade++;
    }
    thumbsMade++;
    console.log(`${s.id}: ${((performance.now() - started) / 1000).toFixed(1)}s`);
}

await writeFile(INPUTS, JSON.stringify(inputs, null, 4) + '\n');
await writeFile(join(DATA_OUT_DIR, 'cutouts.json'), JSON.stringify(cutouts, null, 4) + '\n');
console.log(`Wish art: ${artMade} made, ${Object.keys(inputs).length - artMade} unchanged`);
console.log(`Thumbnails: ${thumbsMade} made, ${Object.keys(inputs).length - thumbsMade} unchanged`);
console.log(`Cutouts: ${cutouts.length}, ${NO_CUTOUT.size} left out (NO_CUTOUT)`);
if (unaligned.length > 0) {
    console.error(`No alignment for ${unaligned.join(', ')}: run npm run fetch and commit it`);
}
if (uncut.length > 0) {
    console.warn(
        `No cutout for ${uncut.join(', ')}, with no mask or one cut for other framing: run npm run fetch and commit it`
    );
}
if (unaligned.length > 0) process.exit(1);
