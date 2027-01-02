import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompressImageError, compressImage, scaledSize } from './compressImage.ts';

const FIXTURE_JPEG = Uint8Array.from(
  atob(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  ),
  (char) => char.charCodeAt(0),
);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fixtureFile(size = FIXTURE_JPEG.byteLength): File {
  const bytes = size <= FIXTURE_JPEG.byteLength ? FIXTURE_JPEG : new Uint8Array(size);
  if (size > FIXTURE_JPEG.byteLength) {
    bytes.set(FIXTURE_JPEG);
  }
  return new File([bytes], 'slip.jpg', { type: 'image/jpeg' });
}

function installBitmap(width: number, height: number) {
  const close = vi.fn();
  const createImageBitmap = vi.fn(async () => ({ width, height, close }));
  vi.stubGlobal('createImageBitmap', createImageBitmap);
  return { createImageBitmap, close };
}

function installCanvas(blobs: Array<Blob | null>) {
  const qualities: number[] = [];
  const sizes: Array<{ width: number; height: number }> = [];
  const original = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
    if (tagName !== 'canvas') {
      return original(tagName);
    }
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: vi.fn() }),
      toBlob: (callback: (blob: Blob | null) => void, _type?: string, quality?: number) => {
        qualities.push(quality ?? 0);
        sizes.push({ width: canvas.width, height: canvas.height });
        callback(blobs.shift() ?? null);
      },
    };
    return canvas as unknown as HTMLCanvasElement;
  });
  return { qualities, sizes };
}

describe('compressImage', () => {
  it('asks for the photo orientation and scales the long side to 1600 px', async () => {
    const { createImageBitmap, close } = installBitmap(3200, 1600);
    const jpeg = new Blob([new Uint8Array(1200)], { type: 'image/jpeg' });
    const canvas = installCanvas([jpeg]);

    const result = await compressImage(fixtureFile());

    expect(createImageBitmap).toHaveBeenCalledWith(expect.any(File), {
      imageOrientation: 'from-image',
    });
    expect(canvas.sizes[0]).toEqual({ width: 1600, height: 800 });
    expect(result).toBe(jpeg);
    expect(result.size).toBeLessThanOrEqual(1_000_000);
    expect(close).toHaveBeenCalledOnce();
  });

  it('retries at a lower quality when the first JPEG is still over 180 KB', async () => {
    installBitmap(800, 600);
    const large = new Blob([new Uint8Array(1_200_000)], { type: 'image/jpeg' });
    const medium = new Blob([new Uint8Array(500_000)], { type: 'image/jpeg' });
    const small = new Blob([new Uint8Array(120_000)], { type: 'image/jpeg' });
    const canvas = installCanvas([large, medium, small]);

    const result = await compressImage(fixtureFile());

    expect(canvas.qualities).toEqual([0.8, 0.6, 0.45]);
    expect(result).toBe(small);
  });

  it('keeps lowering quality while the JPEG stays over 180 KB', async () => {
    installBitmap(800, 600);
    const blobs = [400_000, 320_000, 260_000, 210_000, 150_000].map(
      (size) => new Blob([new Uint8Array(size)], { type: 'image/jpeg' }),
    );
    const canvas = installCanvas(blobs);

    const result = await compressImage(fixtureFile());

    expect(canvas.qualities).toEqual([0.8, 0.6, 0.45, 0.32, 0.22]);
    expect(result.size).toBe(150_000);
  });

  it('uses the original photo when compression fails and the file is under 3 MB', async () => {
    installBitmap(800, 600);
    installCanvas([null]);
    const file = fixtureFile();

    await expect(compressImage(file)).resolves.toBe(file);
  });

  it('asks the driver to retake when compression fails and the file is 3 MB or larger', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new Error('decode');
      }),
    );
    const file = fixtureFile(3_000_000);

    await expect(compressImage(file)).rejects.toBeInstanceOf(CompressImageError);
  });

  it('does not enlarge a photo that is already within 1600 px', () => {
    expect(scaledSize(1200, 800)).toEqual({ width: 1200, height: 800 });
  });
});
