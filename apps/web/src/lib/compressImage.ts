const LONG_SIDE_PX = 1600;
const TARGET_BYTES = 1_000_000;
const ORIGINAL_LIMIT_BYTES = 3_000_000;

export class CompressImageError extends Error {
  constructor() {
    super('Could not prepare this photo. Take the photo again.');
    this.name = 'CompressImageError';
  }
}

/**
 * WHY: a phone photo is often several megabytes and may be stored sideways. Scaling the
 * long side to 1600 px and writing JPEG keeps the slip readable and under the 3 MB cap.
 * createImageBitmap with from-image applies the camera orientation so the pump name is
 * not rotated. If the canvas path fails and the original is already under 3 MB, that
 * file is sent rather than blocking the driver. A larger original is refused so the
 * upload cannot bounce with 413 after the form is filled.
 */
export async function compressImage(file: Blob): Promise<Blob> {
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const size = scaledSize(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('canvas');
    }
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    let blob = await canvasToJpeg(canvas, 0.8);
    if (blob !== null && blob.size > TARGET_BYTES) {
      blob = await canvasToJpeg(canvas, 0.65);
    }
    if (blob !== null && blob.size > 0) {
      return blob;
    }
    throw new Error('empty');
  } catch (error) {
    if (error instanceof CompressImageError) {
      throw error;
    }
    if (file.size > 0 && file.size < ORIGINAL_LIMIT_BYTES) {
      return file;
    }
    throw new CompressImageError();
  } finally {
    bitmap?.close();
  }
}

/**
 * WHY: the long side is the only limit. A portrait slip stays portrait, and a photo
 * already under 1600 px is not enlarged, which would add bytes without adding detail.
 */
export function scaledSize(width: number, height: number): { width: number; height: number } {
  const longSide = Math.max(width, height);
  if (longSide <= LONG_SIDE_PX) {
    return { width, height };
  }
  const scale = LONG_SIDE_PX / longSide;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        resolve(blob);
      },
      'image/jpeg',
      quality,
    );
  });
}
