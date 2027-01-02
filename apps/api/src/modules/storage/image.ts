import { createHash } from 'node:crypto';
import pLimit from 'p-limit';
import sharp from 'sharp';
import { AppError } from '../../lib/errors.ts';
import { noteImageQueueRejected, registerImageQueueLength } from '../../metrics.ts';

const ALLOWED_FORMATS = new Set(['jpeg', 'png', 'webp']);
const MAX_EDGE_PX = 8000;
const LONG_EDGE_PX = 1600;
const JPEG_QUALITY = 80;
const SHARP_THREADS = 2;
const QUEUE_SIZE = 5;

export const PHOTO_QUEUE_WAITING_MAX = 20;
export const PHOTO_RETRY_AFTER_SECONDS = 5;

export type ProcessedPhoto = {
  buffer: Buffer;
  checksum: string;
  bytes: number;
  width: number;
  height: number;
};

/**
 * WHY: five photos may decode at once, and each one is capped at two libvips threads.
 * A queue of four made the fifth upload wait for a whole decode, and that wait pushed
 * the upload p95 over two seconds. Leaving the default would let a burst of uploads
 * use every core and stall logins. The waiting cap is separate: past twenty queued
 * jobs the phone is told to retry, instead of the process holding an unbounded line
 * of image buffers.
 */
sharp.concurrency(SHARP_THREADS);
const photoQueue = pLimit(QUEUE_SIZE);
registerImageQueueLength(() => photoQueue.pendingCount + photoQueue.activeCount);

export class PhotoBusyError extends AppError {
  readonly retryAfterSeconds = PHOTO_RETRY_AFTER_SECONDS;

  constructor() {
    super('PHOTO_BUSY', 503, 'Photo processing is busy. Try again.');
    this.name = 'PhotoBusyError';
  }
}

/**
 * WHY: twenty waiting photos is the production cap. The scale test sets
 * PHOTO_QUEUE_WAITING_MAX so a hundred slips can be in flight on one process.
 * A value that is not a whole number from 1 to 1000 keeps twenty, so a typo cannot
 * open an unbounded queue.
 */
export function photoQueueWaitingMax(raw = process.env.PHOTO_QUEUE_WAITING_MAX): number {
  if (raw === undefined || raw.length === 0) {
    return PHOTO_QUEUE_WAITING_MAX;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    return PHOTO_QUEUE_WAITING_MAX;
  }
  return value;
}

/**
 * WHY: the queue length is checked before a new buffer is accepted. Twenty jobs may
 * wait. One more than that is refused so a stuck phone cannot pile images in memory.
 * The second argument is the cap for this process. The default stays twenty.
 */
export function photoQueueIsBusy(waiting: number, max = PHOTO_QUEUE_WAITING_MAX): boolean {
  return waiting > max;
}

/**
 * WHY: the caller receives one processed jpeg or a known error. The queue runs the
 * decode so a fifth photo waits instead of starting a fifth sharp pipeline. A full
 * waiting line throws before the buffer is stored on that line.
 */
export function processPhoto(buffer: Buffer): Promise<ProcessedPhoto> {
  if (photoQueueIsBusy(photoQueue.pendingCount, photoQueueWaitingMax())) {
    noteImageQueueRejected();
    return Promise.reject(new PhotoBusyError());
  }
  return photoQueue(() => processQueuedPhoto(buffer));
}

async function processQueuedPhoto(buffer: Buffer): Promise<ProcessedPhoto> {
  try {
    return await processPhotoBytes(buffer);
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError('UNSUPPORTED_MEDIA', 415, 'The file is not a jpeg, png, or webp image.');
  }
}

/**
 * WHY: rotate() is only needed when the camera wrote an orientation other than 1.
 * Running it on an upright photo still walks the pixels, and five uploads at once
 * pay that walk on every slip.
 */
export function photoNeedsTurn(orientation: number | undefined): boolean {
  return orientation !== undefined && orientation !== 1;
}

/**
 * WHY: resize is a no-op when both edges already fit in 1600 pixels, and sharp still
 * spends time setting the operation up. A phone photo that is already small keeps
 * its size, and a larger frame still shrinks.
 */
export function photoNeedsShrink(width: number, height: number): boolean {
  return width > LONG_EDGE_PX || height > LONG_EDGE_PX;
}

/**
 * WHY: a JPEG that already fits in 1600 pixels and carries no EXIF, GPS, XMP, IPTC, or
 * ICC does not need a decode. Five phones uploading that file together were spending
 * the two second bar on a re-encode that stored the same picture. A PNG, a sideways
 * frame, a large frame, or any metadata still goes through the encoder so GPS cannot
 * stay on the stored object.
 */
export function photoCanKeepJpeg(
  format: string | undefined,
  orientation: number | undefined,
  width: number,
  height: number,
  metadata: { exif?: Buffer; xmp?: Buffer; iptc?: Buffer; icc?: Buffer },
): boolean {
  return (
    format === 'jpeg' &&
    !photoNeedsTurn(orientation) &&
    !photoNeedsShrink(width, height) &&
    metadata.exif === undefined &&
    metadata.xmp === undefined &&
    metadata.iptc === undefined &&
    metadata.icc === undefined
  );
}

async function processPhotoBytes(buffer: Buffer): Promise<ProcessedPhoto> {
  // WHY: one sharp instance reads the header and then decodes. A second instance would
  // open the same 1 MB jpeg again, and five phones uploading together would pay that
  // decode twice while the photo queue is already the slow step.
  const image = sharp(buffer, {
    failOn: 'error',
    limitInputPixels: MAX_EDGE_PX * MAX_EDGE_PX,
    sequentialRead: true,
  });
  // WHY: the type comes from the file bytes. A renamed .jpg or a browser Content-Type
  // can say jpeg while the bytes are HTML or SVG. Trusting either one would store a
  // file that is not a photo.
  const metadata = await image.metadata();
  if (metadata.format === undefined || !ALLOWED_FORMATS.has(metadata.format)) {
    throw new AppError('UNSUPPORTED_MEDIA', 415, 'The file is not a jpeg, png, or webp image.');
  }

  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  // WHY: a small file can declare a huge bitmap. Rejecting an edge over 8000 pixels
  // stops that decode from exhausting memory for every other request.
  if (width < 1 || height < 1 || width > MAX_EDGE_PX || height > MAX_EDGE_PX) {
    throw new AppError('IMAGE_TOO_LARGE', 400, 'The image is wider or taller than 8000 pixels.');
  }

  // WHY: the header already proved this is a clean JPEG of a legal size. Returning those
  // bytes skips the decode that pushed five concurrent uploads over two seconds. The
  // checksum is still of the bytes that will be stored.
  if (photoCanKeepJpeg(metadata.format, metadata.orientation, width, height, metadata)) {
    const checksum = createHash('sha256').update(buffer).digest('hex');
    return {
      buffer,
      checksum,
      bytes: buffer.length,
      width,
      height,
    };
  }

  // WHY: rotate() applies the camera orientation while the EXIF tag still exists.
  // Doing this after the jpeg encode would leave a sideways slip, because that encode
  // drops the tag. An upright photo skips the turn.
  let pipeline = photoNeedsTurn(metadata.orientation) ? image.rotate() : image;
  // WHY: the long side is fitted to 1600 pixels and a smaller photo is not enlarged.
  // A phone that already resized must not be blown back up, and a full camera frame
  // must not be stored at its original size.
  if (photoNeedsShrink(width, height)) {
    pipeline = pipeline.resize({
      width: LONG_EDGE_PX,
      height: LONG_EDGE_PX,
      fit: 'inside',
      withoutEnlargement: true,
    });
  }
  const processed = await pipeline
    // WHY: quality 80 re-encodes as jpeg and drops EXIF, including GPS. A slip photo
    // can contain the station and the driver's movements, and those must not be stored.
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer({ resolveWithObject: true });

  // WHY: the checksum is of the bytes that will be stored. Checksumming the upload
  // would not match the object after resize, so a later swap of the file would not show.
  const checksum = createHash('sha256').update(processed.data).digest('hex');
  return {
    buffer: processed.data,
    checksum,
    bytes: processed.data.length,
    width: processed.info.width,
    height: processed.info.height,
  };
}
