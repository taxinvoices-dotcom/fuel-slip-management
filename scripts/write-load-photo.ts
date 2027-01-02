import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const photoFile = resolve(root, 'tests/load/.generated/slip-1mb.jpg');

/**
 * WHY: load-setup imports this file. Writing the photo on import would surprise a test
 * that only wanted the helper.
 */
function isDirectRun(fileName: string): boolean {
  return process.argv.some((argument) => basename(argument) === fileName);
}

/**
 * WHY: a staging k6 job has no database setup step, and the upload script still needs a
 * real 1 MB JPEG. A flat colour would compress too far, and the API would reject a file
 * that is not an image. The pixel hash keeps the encoded size near 1 MB.
 */
export async function writeLoadPhoto(path: string = photoFile): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const width = 1600;
  const height = 1200;
  const pixels = Buffer.alloc(width * height * 3);
  for (let index = 0; index < pixels.length; index += 1) {
    pixels[index] = crc32(Buffer.from([index & 255, (index >> 8) & 255])) & 255;
  }
  let quality = 50;
  let jpeg = await sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality, chromaSubsampling: '4:4:4' })
    .toBuffer();
  while (jpeg.length < 1_000_000 && quality < 95) {
    quality += 1;
    jpeg = await sharp(pixels, { raw: { width, height, channels: 3 } })
      .jpeg({ quality, chromaSubsampling: '4:4:4' })
      .toBuffer();
  }
  if (jpeg.length < 900_000) {
    throw new Error('The load-test photo is smaller than 900 KB.');
  }
  if (jpeg.length > 3_000_000) {
    throw new Error('The load-test photo is larger than 3 MB.');
  }
  writeFileSync(path, jpeg);
}

if (isDirectRun('write-load-photo.ts')) {
  writeLoadPhoto().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Photo write failed.';
    console.error(message);
    process.exit(1);
  });
}
