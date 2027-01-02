import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';

export const FIXTURE_NAME = 'slip-4mb.jpg';

/**
 * WHY: journey 1 starts from a 4 MB photo that still holds GPS. A tiny JPEG would skip
 * compression, and a photo with no location could not prove the stored file dropped it.
 * Quality 95 wrote an 8 MB file, and WebKit was still preparing that photo when the
 * Next button wait ended. The loop stops at the first quality that reaches 4 MB.
 */
export async function writeSlipFixture(directory: string): Promise<string> {
  mkdirSync(directory, { recursive: true });
  const path = resolve(directory, FIXTURE_NAME);
  const width = 2400;
  const height = 1800;
  const pixels = Buffer.alloc(width * height * 3);
  // WHY: a flat colour compresses far below 4 MB. A cheap hash of each pixel keeps the
  // JPEG large enough that the phone path has real work to do.
  for (let index = 0; index < pixels.length; index += 1) {
    pixels[index] = crc32(Buffer.from([index & 255, (index >> 8) & 255])) & 255;
  }
  let quality = 60;
  let jpeg = await encode(pixels, width, height, quality);
  while (jpeg.length < 4_000_000 && quality < 100) {
    quality += 1;
    jpeg = await encode(pixels, width, height, quality);
  }
  if (jpeg.length < 4_000_000) {
    throw new Error('The slip fixture is smaller than 4 MB.');
  }
  // WHY: a file much larger than 4 MB makes the phone spend the journey preparing the
  // photo. The journeys name a 4 MB fixture, so a larger file is a setup failure.
  if (jpeg.length > 5_000_000) {
    throw new Error('The slip fixture is larger than 5 MB.');
  }
  writeFileSync(path, jpeg);
  return path;
}

async function encode(
  pixels: Buffer,
  width: number,
  height: number,
  quality: number,
): Promise<Buffer> {
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .withExif({
      IFD0: { Make: 'FSMS', Model: 'PumpCam' },
      IFD3: {
        GPSLatitudeRef: 'S',
        GPSLatitude: '26/1 9/1 0/1',
        GPSLongitudeRef: 'E',
        GPSLongitude: '28/1 2/1 0/1',
      },
    })
    .jpeg({ quality, chromaSubsampling: '4:4:4' })
    .toBuffer();
}
