import { createHash } from 'node:crypto';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { assert, after, before, describe, it } from './node-compat.ts';
import exifr from 'exifr';
import sharp from 'sharp';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { containersAreRunning } from './containers-state.ts';
import { ensurePhotoBucket, startMinio } from './containers.ts';
import { AppError } from '../src/lib/errors.ts';
import {
  PHOTO_QUEUE_WAITING_MAX,
  PHOTO_RETRY_AFTER_SECONDS,
  PhotoBusyError,
  photoCanKeepJpeg,
  photoNeedsShrink,
  photoNeedsTurn,
  photoQueueIsBusy,
  photoQueueWaitingMax,
  processPhoto,
} from '../src/modules/storage/image.ts';
import { photoObjectKey } from '../src/modules/storage/key.ts';
import {
  createPhotoStorage,
  S3_REQUEST_CHECKSUMS,
  usesPathStyle,
} from '../src/modules/storage/s3.ts';

const BUCKET = 'fuel-slips';
const MINIO_KEY = 'local:qrEicnb6csfWU2/HnWfIRCz3g0mGGXWqbrG5ONZyHig=';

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

  it('turns only a sideways photo and shrinks only an edge over 1600', () => {
    assert.equal(photoNeedsTurn(undefined), false);
    assert.equal(photoNeedsTurn(1), false);
    assert.equal(photoNeedsTurn(6), true);
    assert.equal(photoNeedsShrink(1600, 1200), false);
    assert.equal(photoNeedsShrink(1601, 800), true);
    assert.equal(photoNeedsShrink(800, 1601), true);
  });

  it('keeps a clean JPEG that already fits and still strips GPS', async () => {
    assert.equal(photoCanKeepJpeg('jpeg', 1, 1600, 1200, {}), true);
    assert.equal(photoCanKeepJpeg('png', 1, 32, 24, {}), false);
    assert.equal(photoCanKeepJpeg('jpeg', 6, 40, 20, {}), false);
    assert.equal(photoCanKeepJpeg('jpeg', 1, 1601, 800, {}), false);
    assert.equal(photoCanKeepJpeg('jpeg', 1, 16, 16, { exif: Buffer.from([1]) }), false);

    const clean = await sharp({
      create: { width: 24, height: 16, channels: 3, background: { r: 12, g: 34, b: 56 } },
    })
      .jpeg()
      .toBuffer();
    const kept = await processPhoto(clean);
    assert.equal(kept.bytes, clean.length);
    assert.equal(kept.checksum, createHash('sha256').update(clean).digest('hex'));
    assert.equal(kept.width, 24);
    assert.equal(kept.height, 16);

    const withGps = await sharp(clean)
      .withExif({
        IFD3: {
          GPSLatitudeRef: 'N',
          GPSLatitude: '51/1 30/1 3230/100',
          GPSLongitudeRef: 'W',
          GPSLongitude: '0/1 7/1 4366/100',
        },
      })
      .toBuffer();
    const stripped = await processPhoto(withGps);
    assert.equal(await exifr.gps(stripped.buffer), undefined);
    assert.notEqual(stripped.checksum, createHash('sha256').update(withGps).digest('hex'));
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
  let minio: StartedTestContainer | undefined;
  let endpoint = '';

  // WHY: CI has Postgres and Docker, and it does not start Compose MinIO. A container
  // owned by this test is the same private-bucket check on a laptop and in the workflow.
  // Skipping when localhost:9000 is down would let a public object through unnoticed.
  before(async () => {
    // WHY: the API test script already started MinIO for the run. A second container
    // would break the once-per-run rule. A lone node --test run still starts its own.
    if (containersAreRunning()) {
      const shared = await startMinio();
      endpoint = shared.endpoint;
      await ensurePhotoBucket(BUCKET);
      return;
    }
    minio = await new GenericContainer('pgsty/silo:latest')
      .withExposedPorts(9000)
      .withEnvironment({
        MINIO_ROOT_USER: 'fsms',
        MINIO_ROOT_PASSWORD: 'fsms_dev_secret',
        MINIO_KMS_SECRET_KEY: MINIO_KEY,
      })
      .withCommand(['server', '/data'])
      .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000).forStatusCode(200))
      .withStartupTimeout(120_000)
      .start();
    endpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
    const s3 = new S3Client({
      region: 'af-south-1',
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'fsms', secretAccessKey: 'fsms_dev_secret' },
    });
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
  });

  after(async () => {
    await minio?.stop();
  });

  it('uses path style for MinIO and virtual hosts for AWS', () => {
    assert.equal(usesPathStyle('http://localhost:9000'), true);
    assert.equal(usesPathStyle('https://s3.af-south-1.amazonaws.com'), false);
  });

  it('asks for an SDK checksum only when the put requires one', () => {
    assert.equal(S3_REQUEST_CHECKSUMS, 'WHEN_REQUIRED');
  });

  it('stores a private object and expires a one-second signed URL', async () => {
    const storage = createPhotoStorage({
      endpoint,
      region: 'af-south-1',
      bucket: BUCKET,
      accessKey: 'fsms',
      secretKey: 'fsms_dev_secret',
    });
    const key = photoObjectKey(
      new Date('2026-06-15T12:00:00Z'),
      '22222222-2222-4222-8222-222222222222',
    );
    const photo = await processPhoto(await pngBytes(8, 8));
    await storage.putPhoto(key, photo.buffer, 'image/jpeg');

    const open = await fetch(`${endpoint}/${BUCKET}/${key}`);
    assert.notEqual(open.status, 200);

    // WHY: a one-second signature can expire while this process is busy, and MinIO then
    // answers 403 for a URL that was valid when it was issued. The fresh read uses the
    // normal lifetime. A second URL that lasts one second still has to stop working.
    const freshUrl = await storage.getSignedPhotoUrl(key, 60);
    assert.match(freshUrl, /X-Amz-Signature=/);
    const fresh = await fetch(freshUrl);
    assert.equal(fresh.status, 200);

    const shortLived = await storage.getSignedPhotoUrl(key, 1);
    assert.match(shortLived, /X-Amz-Signature=/);
    assert.match(shortLived, /X-Amz-Expires=1/);
    await new Promise((resolve) => {
      setTimeout(resolve, 2500);
    });
    const expired = await fetch(shortLived);
    assert.notEqual(expired.status, 200);

    await storage.deletePhoto(key);
    const afterDelete = await fetch(await storage.getSignedPhotoUrl(key, 60));
    assert.notEqual(afterDelete.status, 200);
  });

  it('signs the photo URL for the public host the browser opens', async () => {
    // WHY: the upload host and the browser host can differ. The signature has to name
    // the host the browser will call, or MinIO rejects the photo as a bad signature.
    const publicHost = new URL(endpoint).hostname === '127.0.0.1' ? 'localhost' : '127.0.0.1';
    const publicEndpoint = endpoint.replace(new URL(endpoint).hostname, publicHost);
    const storage = createPhotoStorage({
      endpoint,
      publicEndpoint,
      region: 'af-south-1',
      bucket: BUCKET,
      accessKey: 'fsms',
      secretKey: 'fsms_dev_secret',
    });
    const key = photoObjectKey(
      new Date('2026-06-15T12:00:00Z'),
      '33333333-3333-4333-8333-333333333333',
    );
    const photo = await processPhoto(await pngBytes(8, 8));
    await storage.putPhoto(key, photo.buffer, 'image/jpeg');
    const url = await storage.getSignedPhotoUrl(key, 60);
    assert.equal(new URL(url).hostname, publicHost);
    const opened = await fetch(url);
    assert.equal(opened.status, 200);
    await storage.deletePhoto(key);
  });
});
