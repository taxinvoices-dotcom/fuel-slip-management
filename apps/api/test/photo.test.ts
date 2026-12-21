import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { config as loadDotenv } from 'dotenv';
import exifr from 'exifr';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { AppError } from '../src/lib/errors.ts';
import {
  PHOTO_QUEUE_WAITING_MAX,
  PHOTO_RETRY_AFTER_SECONDS,
  PhotoBusyError,
  photoQueueIsBusy,
  photoQueueWaitingMax,
  processPhoto,
} from '../src/modules/storage/image.ts';
import { photoObjectKey } from '../src/modules/storage/key.ts';
import { createPhotoStorage, usesPathStyle } from '../src/modules/storage/s3.ts';

loadDotenv({ path: resolve(import.meta.dirname, '../../../.env') });

const MINIO = {
  endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
  region: process.env.S3_REGION ?? 'af-south-1',
  bucket: process.env.S3_BUCKET ?? 'fuel-slips',
  accessKey: process.env.S3_ACCESS_KEY ?? 'fsms',
  secretKey: process.env.S3_SECRET_KEY ?? 'fsms_dev_secret',
};

async function pngBytes(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png()
    .toBuffer();
}

async function landscapeWithLeftRed(): Promise<Buffer> {
  const blue = await sharp({
    create: { width: 40, height: 20, channels: 3, background: { r: 0, g: 0, b: 255 } },
  })
    .png()
    .toBuffer();
  const red = await sharp({
    create: { width: 20, height: 20, channels: 3, background: { r: 255, g: 0, b: 0 } },
  })
    .png()
    .toBuffer();
  return sharp(blue)
    .composite([{ input: red, left: 0, top: 0 }])
    .jpeg()
    .toBuffer();
}

function isJpeg(buffer: Buffer): boolean {
  return buffer[0] === 0xff && buffer[1] === 0xd8;
}

describe('photo keys', () => {
  it('uses the Johannesburg month and a random id, not a name or a filename', () => {
    const justBeforeMidnight = new Date('2025-12-31T21:30:00Z');
    const justAfterMidnight = new Date('2025-12-31T22:30:00Z');
    const id = '11111111-1111-4111-8111-111111111111';
    assert.equal(photoObjectKey(justBeforeMidnight, id), `slips/2025/12/${id}.jpg`);
    assert.equal(photoObjectKey(justAfterMidnight, id), `slips/2026/01/${id}.jpg`);
    const key = photoObjectKey(justAfterMidnight, id);
    assert.equal(key.includes('driver'), false);
    assert.equal(key.includes('.png'), false);
  });
});

describe('photo processing', () => {
  it('processes a png renamed as a jpeg and keeps the same checksum', async () => {
    const renamedJpg = await pngBytes(32, 24);
    const first = await processPhoto(renamedJpg);
    const second = await processPhoto(renamedJpg);
    assert.equal(isJpeg(first.buffer), true);
    assert.equal(first.width, 32);
    assert.equal(first.height, 24);
    assert.equal(first.bytes, first.buffer.length);
    assert.match(first.checksum, /^[a-f0-9]{64}$/);
    assert.equal(first.checksum, second.checksum);
  });

  it('rejects a text file and an svg', async () => {
    const text = Buffer.from('this is a text file renamed to look like a photo');
    await assert.rejects(processPhoto(text), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'UNSUPPORTED_MEDIA');
      assert.equal(error.httpStatus, 415);
      return true;
    });
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    );
    await assert.rejects(processPhoto(svg), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'UNSUPPORTED_MEDIA');
      return true;
    });
  });

  it('rejects an image wider than 8000 pixels', async () => {
    const huge = await pngBytes(9000, 10);
    await assert.rejects(processPhoto(huge), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'IMAGE_TOO_LARGE');
      assert.equal(error.httpStatus, 400);
      return true;
    });
  });

  it('drops GPS and turns a rotated phone photo upright', async () => {
    const plain = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 40, b: 60 } },
    })
      .jpeg()
      .toBuffer();
    const withGps = await sharp(plain)
      .withExif({
        IFD3: {
          GPSLatitudeRef: 'N',
          GPSLatitude: '51/1 30/1 3230/100',
          GPSLongitudeRef: 'W',
          GPSLongitude: '0/1 7/1 4366/100',
        },
      })
      .toBuffer();
    assert.ok(await exifr.gps(withGps));
    const stripped = await processPhoto(withGps);
    assert.equal(await exifr.gps(stripped.buffer), undefined);

    const sideways = await sharp(await landscapeWithLeftRed())
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const upright = await processPhoto(sideways);
    assert.equal(upright.width, 20);
    assert.equal(upright.height, 40);
    const raw = await sharp(upright.buffer).raw().toBuffer({ resolveWithObject: true });
    const channels = raw.info.channels;
    const top = raw.data.subarray(0, channels);
    const bottomIndex = (raw.info.height - 1) * raw.info.width * channels;
    const bottom = raw.data.subarray(bottomIndex, bottomIndex + channels);
    assert.ok(top[0] !== undefined && top[0] > 200);
    assert.ok(bottom[2] !== undefined && bottom[2] > 200);
  });

  it('fits the long side to 1600 and does not enlarge a small photo', async () => {
    const wide = await processPhoto(await pngBytes(3200, 800));
    assert.equal(wide.width, 1600);
    assert.equal(wide.height, 400);
    const small = await processPhoto(await pngBytes(30, 20));
    assert.equal(small.width, 30);
    assert.equal(small.height, 20);
  });

  it('refuses a new photo when more than 20 jobs are already waiting', () => {
    assert.equal(photoQueueIsBusy(PHOTO_QUEUE_WAITING_MAX), false);
    assert.equal(photoQueueIsBusy(PHOTO_QUEUE_WAITING_MAX + 1), true);
    assert.equal(photoQueueIsBusy(100, 250), false);
    assert.equal(photoQueueWaitingMax(undefined), PHOTO_QUEUE_WAITING_MAX);
    assert.equal(photoQueueWaitingMax('250'), 250);
    assert.equal(photoQueueWaitingMax('nope'), PHOTO_QUEUE_WAITING_MAX);
    const busy = new PhotoBusyError();
    assert.equal(busy.httpStatus, 503);
    assert.equal(busy.retryAfterSeconds, PHOTO_RETRY_AFTER_SECONDS);
  });
});

describe('private photo bucket', () => {
  it('uses path style for MinIO and virtual hosts for AWS', () => {
    assert.equal(usesPathStyle('http://localhost:9000'), true);
    assert.equal(usesPathStyle('https://s3.af-south-1.amazonaws.com'), false);
  });

  it('stores a private object and expires a one-second signed URL', async () => {
    let reachable = false;
    try {
      const health = await fetch('http://localhost:9000/minio/health/live');
      reachable = health.ok;
    } catch {
      reachable = false;
    }
    assert.equal(reachable, true);

    const storage = createPhotoStorage(MINIO);
    const key = photoObjectKey(
      new Date('2026-06-15T12:00:00Z'),
      '22222222-2222-4222-8222-222222222222',
    );
    const photo = await processPhoto(await pngBytes(8, 8));
    await storage.putPhoto(key, photo.buffer, 'image/jpeg');

    const signed = await storage.getSignedPhotoUrl(key, 1);
    assert.match(signed, /X-Amz-Signature=/);
    assert.match(signed, /X-Amz-Expires=1/);
    const open = await fetch(`${MINIO.endpoint}/${MINIO.bucket}/${key}`);
    assert.notEqual(open.status, 200);
    const fresh = await fetch(signed);
    assert.equal(fresh.status, 200);

    await new Promise((resolve) => {
      setTimeout(resolve, 2500);
    });
    const expired = await fetch(signed);
    assert.notEqual(expired.status, 200);

    await storage.deletePhoto(key);
    const afterDelete = await fetch(await storage.getSignedPhotoUrl(key, 60));
    assert.notEqual(afterDelete.status, 200);
  });
});
