import { openDB } from 'idb';
import type { FuelType } from './sendQueue.ts';

const DRAFT_KEY = 'fsms.submitDraft';
const DB_NAME = 'fsms-submit-draft';
const STORE = 'photo';
const PHOTO_KEY = 'current';

export type SubmitDraftFields = {
  draftKey: string;
  step: 'photo' | 'details';
  amount: string;
  fuelType: FuelType | '';
  vehicleId: string;
  litres: string;
  slipNumber: string;
};

export type SubmitDraft = SubmitDraftFields & {
  photo?: Blob;
};

/**
 * WHY: a session that ends mid-slip sends the driver to sign-in. React state dies on that
 * redirect. The fields stay in session storage and the photo stays in IndexedDB, so the
 * same tab can put the half-filled slip back after the driver signs in again.
 */
export async function saveSubmitDraft(
  fields: SubmitDraftFields,
  photo: Blob | undefined,
): Promise<void> {
  sessionStorage.setItem(DRAFT_KEY, JSON.stringify(fields));
  const db = await openDraftDb();
  if (photo) {
    // WHY: the jsdom IndexedDB stand-in turns a Blob into an empty object. Bytes and the
    // type survive that clone, and the browser rebuilds the same photo on the way out.
    await db.put(
      STORE,
      { base64: await blobToBase64(photo), type: photo.type || 'image/jpeg' },
      PHOTO_KEY,
    );
    return;
  }
  await db.delete(STORE, PHOTO_KEY);
}

/**
 * WHY: a missing or broken draft must not block a new slip. A parse failure clears the
 * stored text and returns nothing, and the send screen opens empty.
 */
export async function loadSubmitDraft(): Promise<SubmitDraft | undefined> {
  const raw = sessionStorage.getItem(DRAFT_KEY);
  if (!raw) {
    return undefined;
  }
  const fields = readFields(raw);
  if (!fields) {
    sessionStorage.removeItem(DRAFT_KEY);
    return undefined;
  }
  const db = await openDraftDb();
  const stored = (await db.get(STORE, PHOTO_KEY)) as
    { base64?: unknown; type?: unknown } | undefined;
  if (typeof stored?.base64 !== 'string' || typeof stored.type !== 'string') {
    return fields;
  }
  return { ...fields, photo: base64ToBlob(stored.base64, stored.type) };
}

function readBlob(photo: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
        return;
      }
      reject(new Error('The photo could not be read.'));
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('The photo could not be read.'));
    };
    reader.readAsArrayBuffer(photo);
  });
}

async function blobToBase64(photo: Blob): Promise<string> {
  const bytes = new Uint8Array(await readBlob(photo));
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function base64ToBlob(base64: string, type: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type });
}

/**
 * WHY: a sent or discarded slip must not come back on the next visit. Clearing both
 * stores keeps a later session from uploading a photo the driver already finished.
 */
export async function clearSubmitDraft(): Promise<void> {
  sessionStorage.removeItem(DRAFT_KEY);
  const db = await openDraftDb();
  await db.delete(STORE, PHOTO_KEY);
}

function readFields(raw: string): SubmitDraftFields | undefined {
  try {
    const value = JSON.parse(raw) as Partial<SubmitDraftFields>;
    if (
      typeof value.draftKey !== 'string' ||
      (value.step !== 'photo' && value.step !== 'details') ||
      typeof value.amount !== 'string' ||
      (value.fuelType !== '' && value.fuelType !== 'petrol' && value.fuelType !== 'diesel') ||
      typeof value.vehicleId !== 'string' ||
      typeof value.litres !== 'string' ||
      typeof value.slipNumber !== 'string'
    ) {
      return undefined;
    }
    return {
      draftKey: value.draftKey,
      step: value.step,
      amount: value.amount,
      fuelType: value.fuelType,
      vehicleId: value.vehicleId,
      litres: value.litres,
      slipNumber: value.slipNumber,
    };
  } catch {
    return undefined;
  }
}

function openDraftDb() {
  return openDB(DB_NAME, 1, {
    upgrade(db) {
      db.createObjectStore(STORE);
    },
  });
}
