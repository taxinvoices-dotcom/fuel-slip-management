import type { SecurityOptions } from '../src/middleware/hardening.ts';

export const TEST_APP_ORIGIN = 'http://localhost:5173';
export const TEST_PHOTO_ORIGIN = 'http://127.0.0.1:9000';

export const testSecurity: SecurityOptions = {
  appOrigin: TEST_APP_ORIGIN,
  photoStorageOrigin: TEST_PHOTO_ORIGIN,
};
