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
