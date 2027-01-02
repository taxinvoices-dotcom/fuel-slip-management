import { openDB, type IDBPDatabase } from 'idb';
import { notifyApiError, toApiError } from './api.ts';
import { parseRetryAfterSeconds, retryDelayMs, shouldRetryUpload } from './retry.ts';

const DB_NAME = 'fsms-slip-queue';
const STORE = 'items';
const POLL_MS = 30_000;

export type FuelType = 'petrol' | 'diesel';

export type SlipFields = {
  amount: string;
  fuelType: FuelType;
  vehicleId?: string;
  litres?: string;
  slipNumber?: string;
  confirmDuplicate?: boolean;
};

export type QueueState = 'pending' | 'sending' | 'needs_confirm' | 'failed';

export type DuplicateHint = {
  uploadedAt: string;
  amount: string;
};

export type QueueItem = {
  id: string;
  photoBlob: Blob;
  fields: SlipFields;
  createdAt: string;
  attempts: number;
  state: QueueState;
  lastError?: string;
  duplicate?: DuplicateHint;
  nextAttemptAt?: number;
};

export type UploadOutcome =
  | { kind: 'sent' }
  | {
      kind: 'retry';
      status?: number;
      message: string;
      retryAfterSeconds?: number;
    }
  | { kind: 'duplicate'; duplicate: DuplicateHint; message: string }
  | { kind: 'failed'; message: string };

export type QueueEvent =
  | { type: 'changed' }
  | { type: 'sent'; id: string }
  | { type: 'queued'; id: string }
  | { type: 'duplicate'; id: string; duplicate: DuplicateHint }
  | { type: 'failed'; id: string; message: string };

type StoredQueueItem = Omit<QueueItem, 'photoBlob'> & {
  photoBlob?: Blob;
  photoBytes?: ArrayBuffer;
  photoType?: string;
};

type SlipDb = {
  items: {
    key: string;
    value: StoredQueueItem;
  };
};

type Listener = (event: QueueEvent) => void;
type Uploader = (item: QueueItem, onProgress: (ratio: number) => void) => Promise<UploadOutcome>;

let dbPromise: Promise<IDBPDatabase<SlipDb>> | undefined;
let started = false;
let processing = false;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let progress = 0;
const listeners = new Set<Listener>();
let uploader: Uploader = uploadWithXhr;

/**
 * WHY: the photo is written to IndexedDB before the first network call. If the tab
 * dies after Send, the slip is still on the phone and the queue can finish it later.
 * The id is the idempotency key, so a retry of this row cannot create a second slip.
 */
export async function enqueueAndSend(input: {
  id: string;
  photoBlob: Blob;
  fields: SlipFields;
}): Promise<void> {
  const db = await openQueue();
  const existing = await db.get(STORE, input.id);
  if (existing) {
    await processQueue();
    return;
  }
  const item: QueueItem = {
    id: input.id,
    photoBlob: input.photoBlob,
    fields: input.fields,
    createdAt: new Date().toISOString(),
    attempts: 0,
    state: 'pending',
  };
  await putItem(db, item);
  emit({ type: 'changed' });
  await processQueue();
}

export async function listQueue(): Promise<QueueItem[]> {
  const db = await openQueue();
  const items = await readAll(db);
  return items.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export async function getQueueItem(id: string): Promise<QueueItem | undefined> {
  const db = await openQueue();
  return readItem(db, id);
}

export function queueProgress(): number {
  return progress;
}

export function subscribeQueue(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * WHY: iOS does not run background sync for this app. The queue therefore runs when
 * the app opens, when the browser says the phone is online, and every 30 seconds
 * while a slip is still waiting.
 */
export function startSendQueue(): void {
  if (started) {
    void processQueue();
    return;
  }
  started = true;
  window.addEventListener('online', onOnline);
  void recoverInterrupted().then(() => processQueue());
}

export function stopSendQueue(): void {
  started = false;
  window.removeEventListener('online', onOnline);
  clearPoll();
  clearRetryTimer();
}

export async function retryQueueItem(id: string): Promise<void> {
  const db = await openQueue();
  const item = await readItem(db, id);
  if (!item || item.state === 'needs_confirm') {
    return;
  }
  item.state = 'pending';
  item.nextAttemptAt = Date.now();
  item.lastError = undefined;
  await putItem(db, item);
  emit({ type: 'changed' });
  await processQueue();
}

export async function discardQueueItem(id: string): Promise<void> {
  const db = await openQueue();
  await db.delete(STORE, id);
  emit({ type: 'changed' });
  syncPoll(await db.count(STORE));
}

/**
 * WHY: Yes, send it is a new decision, not a retry of the refused upload. The same
 * idempotency key is kept, and confirmDuplicate tells the API this purchase is new.
 */
export async function confirmDuplicateSend(id: string): Promise<void> {
  const db = await openQueue();
  const item = await readItem(db, id);
  if (!item) {
    return;
  }
  item.fields = { ...item.fields, confirmDuplicate: true };
  item.state = 'pending';
  item.duplicate = undefined;
  item.nextAttemptAt = Date.now();
  await putItem(db, item);
  emit({ type: 'changed' });
  await processQueue();
}

export async function resetSendQueueForTests(): Promise<void> {
  stopSendQueue();
  processing = false;
  progress = 0;
  uploader = uploadWithXhr;
  listeners.clear();
  if (dbPromise) {
    try {
      const db = await dbPromise;
      db.close();
    } catch {
      // The next open will create a fresh database.
    }
    dbPromise = undefined;
  }
  await deleteQueueDatabase();
}

export function setSlipUploaderForTests(next: Uploader | undefined): void {
  uploader = next ?? uploadWithXhr;
}

async function recoverInterrupted(): Promise<void> {
  const db = await openQueue();
  const items = await readAll(db);
  for (const item of items) {
    if (item.state === 'sending') {
      item.state = 'pending';
      await putItem(db, item);
    }
  }
}

async function processQueue(): Promise<void> {
  if (processing) {
    return;
  }
  processing = true;
  try {
    const db = await openQueue();
    const items = await readAll(db);
    const now = Date.now();
    const next = items
      .filter((item) => item.state === 'pending' || item.state === 'sending')
      .filter((item) => item.nextAttemptAt === undefined || item.nextAttemptAt <= now)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
    if (!next) {
      scheduleSoonestRetry(items);
      syncPoll(items.length);
      return;
    }
    next.state = 'sending';
    next.attempts += 1;
    await putItem(db, next);
    emit({ type: 'changed' });
    progress = 0;
    const outcome = await uploader(next, (ratio) => {
      progress = ratio;
      emit({ type: 'changed' });
    });
    await applyOutcome(next, outcome);
  } finally {
    processing = false;
    progress = 0;
  }
  const remaining = await listQueue();
  if (remaining.some((item) => item.state === 'pending')) {
    await processQueue();
  } else {
    scheduleSoonestRetry(remaining);
    syncPoll(remaining.length);
  }
}

async function applyOutcome(item: QueueItem, outcome: UploadOutcome): Promise<void> {
  const db = await openQueue();
  if (outcome.kind === 'sent') {
    // WHY: the photo is private. Once the API has stored the slip, the phone copy is deleted at once.
    await db.delete(STORE, item.id);
    emit({ type: 'sent', id: item.id });
    emit({ type: 'changed' });
    return;
  }
  if (outcome.kind === 'duplicate') {
    item.state = 'needs_confirm';
    item.duplicate = outcome.duplicate;
    item.lastError = outcome.message;
    await putItem(db, item);
    emit({ type: 'duplicate', id: item.id, duplicate: outcome.duplicate });
    emit({ type: 'changed' });
    return;
  }
  if (outcome.kind === 'failed' || !shouldRetryUpload(outcome.status)) {
    item.state = 'failed';
    item.lastError = outcome.message;
    await putItem(db, item);
    emit({ type: 'failed', id: item.id, message: outcome.message });
    emit({ type: 'changed' });
    return;
  }
  item.state = 'pending';
  item.lastError = outcome.message;
  item.nextAttemptAt = Date.now() + retryDelayMs(item.attempts, outcome.retryAfterSeconds);
  await putItem(db, item);
  emit({ type: 'queued', id: item.id });
  emit({ type: 'changed' });
}

function scheduleSoonestRetry(items: QueueItem[]): void {
  clearRetryTimer();
  const waits = items
    .filter((item) => item.state === 'pending' && item.nextAttemptAt !== undefined)
    .map((item) => Math.max(0, (item.nextAttemptAt ?? 0) - Date.now()));
  if (waits.length === 0) {
    return;
  }
  const wait = Math.min(...waits);
  retryTimer = setTimeout(() => {
    void processQueue();
  }, wait);
}

function syncPoll(count: number): void {
  if (!started) {
    return;
  }
  if (count > 0 && pollTimer === undefined) {
    pollTimer = setInterval(() => {
      void processQueue();
    }, POLL_MS);
  }
  if (count === 0) {
    clearPoll();
  }
}

function clearPoll(): void {
  if (pollTimer !== undefined) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function clearRetryTimer(): void {
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
}

function onOnline(): void {
  void processQueue();
}

function emit(event: QueueEvent): void {
  for (const listener of listeners) {
    listener(event);
  }
}

function openQueue(): Promise<IDBPDatabase<SlipDb>> {
  dbPromise ??= openDB<SlipDb>(DB_NAME, 1, {
    upgrade(db) {
      db.createObjectStore(STORE, { keyPath: 'id' });
    },
  });
  return dbPromise;
}

/**
 * WHY: this WebKit build refuses to clone a Blob into IndexedDB, and the offline slip
 * then never reaches the phone. The jsdom Blob also has no arrayBuffer method. FileReader
 * returns bytes in both places. A row written by the earlier Blob shape is still read,
 * so a slip already waiting on Chromium can still send.
 */
async function putItem(db: IDBPDatabase<SlipDb>, item: QueueItem): Promise<void> {
  const photoBytes = await readPhotoBytes(item.photoBlob);
  const stored: StoredQueueItem = {
    id: item.id,
    fields: item.fields,
    createdAt: item.createdAt,
    attempts: item.attempts,
    state: item.state,
    photoBytes,
    photoType: item.photoBlob.type || 'image/jpeg',
  };
  if (item.lastError !== undefined) {
    stored.lastError = item.lastError;
  }
  if (item.duplicate !== undefined) {
    stored.duplicate = item.duplicate;
  }
  if (item.nextAttemptAt !== undefined) {
    stored.nextAttemptAt = item.nextAttemptAt;
  }
  await db.put(STORE, stored);
}

/**
 * WHY: callers upload a Blob. The store keeps bytes, so every read rebuilds that Blob
 * before the queue or the slip list sees the row.
 */
async function readItem(db: IDBPDatabase<SlipDb>, id: string): Promise<QueueItem | undefined> {
  const stored = await db.get(STORE, id);
  return stored ? decodeItem(stored) : undefined;
}

/**
 * WHY: the queue and the waiting list both need every saved slip. Decoding here keeps
 * the byte format in one place.
 */
async function readAll(db: IDBPDatabase<SlipDb>): Promise<QueueItem[]> {
  const stored = await db.getAll(STORE);
  return stored.map((item) => decodeItem(item));
}

/**
 * WHY: a phone that queued a slip before this change still has a Blob in the row.
 * Reading that Blob keeps the waiting slip sendable on browsers that stored it.
 */
/**
 * WHY: jsdom and some phones cannot call Blob.arrayBuffer. FileReader is the read path
 * the submit draft already uses for the same photo.
 */
function readPhotoBytes(photo: Blob): Promise<ArrayBuffer> {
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

function decodeItem(stored: StoredQueueItem): QueueItem {
  const photoBlob = stored.photoBytes
    ? new Blob([stored.photoBytes], { type: stored.photoType || 'image/jpeg' })
    : stored.photoBlob instanceof Blob
      ? stored.photoBlob
      : undefined;
  if (!photoBlob) {
    throw new Error('The saved slip has no photo.');
  }
  return {
    id: stored.id,
    photoBlob,
    fields: stored.fields,
    createdAt: stored.createdAt,
    attempts: stored.attempts,
    state: stored.state,
    lastError: stored.lastError,
    duplicate: stored.duplicate,
    nextAttemptAt: stored.nextAttemptAt,
  };
}

function deleteQueueDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => {
      resolve();
    };
    request.onerror = () => {
      reject(request.error ?? new Error('Could not clear the slip queue.'));
    };
    request.onblocked = () => {
      resolve();
    };
  });
}

/**
 * WHY: XMLHttpRequest reports upload progress, which fetch does not. Content-Type is
 * left unset so the browser can add the multipart boundary. A JSON Content-Type would
 * make the API refuse the photo.
 */
export function uploadWithXhr(
  item: QueueItem,
  onProgress: (ratio: number) => void,
): Promise<UploadOutcome> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/slips');
    xhr.withCredentials = true;
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(event.loaded / event.total);
      }
    };
    xhr.onerror = () => {
      resolve({ kind: 'retry', message: 'Could not reach the server.' });
    };
    xhr.onload = () => {
      resolve(
        outcomeFromResponse(xhr.status, xhr.responseText, xhr.getResponseHeader('Retry-After')),
      );
    };
    xhr.send(slipFormData(item));
  });
}

export function slipFormData(item: QueueItem): FormData {
  const body = new FormData();
  body.append('photo', item.photoBlob, 'slip.jpg');
  body.append('amount', item.fields.amount);
  body.append('fuelType', item.fields.fuelType);
  body.append('idempotencyKey', item.id);
  if (item.fields.vehicleId) {
    body.append('vehicleId', item.fields.vehicleId);
  }
  if (item.fields.litres) {
    body.append('litres', item.fields.litres);
  }
  if (item.fields.slipNumber) {
    body.append('slipNumber', item.fields.slipNumber);
  }
  if (item.fields.confirmDuplicate) {
    body.append('confirmDuplicate', 'true');
  }
  return body;
}

function outcomeFromResponse(
  status: number,
  text: string,
  retryAfterHeader: string | null,
): UploadOutcome {
  if (status === 200 || status === 201) {
    return { kind: 'sent' };
  }
  let body: unknown;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  const retryAfterSeconds = parseRetryAfterSeconds(retryAfterHeader);
  const error = toApiError(status, body, retryAfterSeconds);
  if (status === 401) {
    notifyApiError(error, '/api/slips');
  }
  if (status === 409 && error.code === 'LIKELY_DUPLICATE') {
    const duplicate = readDuplicate(body);
    return {
      kind: 'duplicate',
      duplicate,
      message: error.message,
    };
  }
  if (shouldRetryUpload(status)) {
    return {
      kind: 'retry',
      status,
      message: error.message,
      retryAfterSeconds,
    };
  }
  return { kind: 'failed', message: error.message };
}

function readDuplicate(body: unknown): DuplicateHint {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = (body as { error?: { uploadedAt?: unknown; amount?: unknown } }).error;
    if (error && typeof error.uploadedAt === 'string' && typeof error.amount === 'string') {
      return { uploadedAt: error.uploadedAt, amount: error.amount };
    }
  }
  return { uploadedAt: new Date().toISOString(), amount: '' };
}
