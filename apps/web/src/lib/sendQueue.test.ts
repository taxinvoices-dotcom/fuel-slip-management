import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  confirmDuplicateSend,
  enqueueAndSend,
  getQueueItem,
  listQueue,
  resetSendQueueForTests,
  setSlipUploaderForTests,
  startSendQueue,
  uploadWithXhr,
  type QueueItem,
  type UploadOutcome,
} from './sendQueue.ts';

const photo = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });

function draft(id = '11111111-1111-4111-8111-111111111111') {
  return {
    id,
    photoBlob: photo,
    fields: { amount: '850.50', fuelType: 'diesel' as const },
  };
}

beforeEach(async () => {
  await resetSendQueueForTests();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await resetSendQueueForTests();
});

describe('send queue', () => {
  it('keeps the item until the upload succeeds, then deletes the photo', async () => {
    let release: ((outcome: UploadOutcome) => void) | undefined;
    setSlipUploaderForTests(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    const sending = enqueueAndSend(draft());
    await vi.waitFor(async () => {
      expect(await getQueueItem(draft().id)).toBeTruthy();
    });
    expect((await getQueueItem(draft().id))?.photoBlob).toBeTruthy();

    release?.({ kind: 'sent' });
    await sending;
    expect(await getQueueItem(draft().id)).toBeUndefined();
    expect(await listQueue()).toEqual([]);
  });

  it('waits 2s, then 4s, then 8s after retryable failures', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const calls: number[] = [];
    setSlipUploaderForTests(async () => {
      calls.push(Date.now());
      return { kind: 'retry', status: 503, message: 'Busy' };
    });

    await enqueueAndSend(draft());
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });

    await vi.advanceTimersByTimeAsync(3999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(3);
    });

    await vi.advanceTimersByTimeAsync(8000);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(4);
    });
  });

  it('does not retry a 400 and keeps the server message', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    let calls = 0;
    setSlipUploaderForTests(async () => {
      calls += 1;
      return { kind: 'failed', message: 'Enter an amount from 0.01 to 100000.00.' };
    });

    await enqueueAndSend(draft());
    await vi.advanceTimersByTimeAsync(60_000);

    expect(calls).toBe(1);
    expect(await getQueueItem(draft().id)).toMatchObject({
      state: 'failed',
      lastError: 'Enter an amount from 0.01 to 100000.00.',
    });
  });

  it('asks before sending a likely duplicate and resends with confirmDuplicate', async () => {
    const bodies: QueueItem[] = [];
    setSlipUploaderForTests(async (item) => {
      bodies.push(item);
      if (!item.fields.confirmDuplicate) {
        return {
          kind: 'duplicate',
          message: 'Is this a new slip?',
          duplicate: { uploadedAt: '2026-12-23T12:05:00.000Z', amount: '850.50' },
        };
      }
      return { kind: 'sent' };
    });

    await enqueueAndSend(draft());
    expect(await getQueueItem(draft().id)).toMatchObject({ state: 'needs_confirm' });
    expect(bodies).toHaveLength(1);

    await confirmDuplicateSend(draft().id);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.fields.confirmDuplicate).toBe(true);
    expect(bodies[1]?.id).toBe(draft().id);
    expect(await getQueueItem(draft().id)).toBeUndefined();
  });

  it('resumes a pending item after the page is opened again', async () => {
    setSlipUploaderForTests(async () => ({ kind: 'retry', status: 503, message: 'Busy' }));
    await enqueueAndSend(draft());
    expect(await getQueueItem(draft().id)).toMatchObject({ state: 'pending' });

    await resetSendQueueForTests();
    // reset clears the database, so write the leftover the way a reload would find it.
    const { openDB } = await import('idb');
    const db = await openDB('fsms-slip-queue', 1, {
      upgrade(database) {
        database.createObjectStore('items', { keyPath: 'id' });
      },
    });
    await db.put('items', {
      id: draft().id,
      photoBlob: photo,
      fields: { amount: '850.50', fuelType: 'diesel' },
      createdAt: '2026-12-23T10:00:00.000Z',
      attempts: 1,
      state: 'pending',
    });
    db.close();

    let calls = 0;
    setSlipUploaderForTests(async () => {
      calls += 1;
      return { kind: 'sent' };
    });
    startSendQueue();
    await vi.waitFor(async () => {
      expect(calls).toBe(1);
      expect(await listQueue()).toEqual([]);
    });
  });

  it('does not set a JSON Content-Type on the multipart upload', async () => {
    const headers: Record<string, string> = {};
    class FakeXhr {
      status = 201;
      responseText = '{}';
      withCredentials = false;
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      open(): void {}
      setRequestHeader(name: string, value: string): void {
        headers[name] = value;
      }
      getResponseHeader(): string | null {
        return null;
      }
      send(): void {
        this.onload?.();
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr);

    const outcome = await uploadWithXhr(
      {
        id: draft().id,
        photoBlob: photo,
        fields: { amount: '850.50', fuelType: 'diesel' },
        createdAt: '2026-12-23T10:00:00.000Z',
        attempts: 1,
        state: 'sending',
      },
      () => undefined,
    );

    expect(outcome).toEqual({ kind: 'sent' });
    expect(headers['Accept']).toBe('application/json');
    expect(headers['Content-Type']).toBeUndefined();
  });
});
