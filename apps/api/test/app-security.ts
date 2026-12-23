import type { SecurityOptions } from '../src/middleware/hardening.ts';
import type { PhotoStorage } from '../src/modules/storage/s3.ts';

export const TEST_APP_ORIGIN = 'http://localhost:5173';
export const TEST_PHOTO_ORIGIN = 'http://127.0.0.1:9000';

export const testSecurity: SecurityOptions = {
  appOrigin: TEST_APP_ORIGIN,
  photoStorageOrigin: TEST_PHOTO_ORIGIN,
};

/**
 * WHY: the authorisation tests never upload a photo. This stub lets those apps mount the
 * slip router. Starting a bucket for a 401 would only slow the matrix.
 */
export const unusedPhotoStorage: PhotoStorage = {
  async putPhoto() {
    return undefined;
  },
  async getSignedPhotoUrl() {
    return 'http://127.0.0.1:9000/unused';
  },
  async deletePhoto() {
    return undefined;
  },
  async listPhotos() {
    return [];
  },
};
