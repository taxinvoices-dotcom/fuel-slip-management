import { configure } from '@testing-library/react';
import 'fake-indexeddb/auto';

/**
 * WHY: the default findBy wait is one second. Under the full suite a mocked fetch can
 * finish after that, and a passing screen then fails as if the button never appeared.
 */
configure({ asyncUtilTimeout: 5000 });

/**
 * WHY: jsdom has no setImmediate, so fake-indexeddb schedules work with setTimeout(0).
 * Fake timers freeze that timeout, and a queue test cannot open the database. A
 * microtask stand-in keeps IndexedDB moving while the retry clock is faked.
 */
if (typeof globalThis.setImmediate !== 'function') {
  globalThis.setImmediate = ((handler: TimerHandler, ...args: unknown[]) => {
    queueMicrotask(() => {
      if (typeof handler === 'function') {
        handler(...args);
      }
    });
    return 0 as unknown as NodeJS.Immediate;
  }) as unknown as typeof setImmediate;
}

/**
 * WHY: Node 26 exposes an experimental localStorage that stays unavailable unless
 * --localstorage-file is set. That global hides the jsdom store, and the vehicle
 * select cannot remember the last choice during tests.
 */
function installMemoryStorage(): void {
  const memory = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return memory.size;
    },
    clear() {
      memory.clear();
    },
    getItem(key: string) {
      return memory.get(key) ?? null;
    },
    key(index: number) {
      return [...memory.keys()][index] ?? null;
    },
    removeItem(key: string) {
      memory.delete(key);
    },
    setItem(key: string, value: string) {
      memory.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: storage,
  });
}

function storageIsMissing(): boolean {
  try {
    return typeof localStorage === 'undefined' || typeof localStorage.clear !== 'function';
  } catch {
    return true;
  }
}

if (storageIsMissing()) {
  installMemoryStorage();
}
