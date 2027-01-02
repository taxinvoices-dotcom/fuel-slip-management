import { afterEach, describe, expect, it } from 'vitest';
import { recoverFromPreloadError } from './preloadRecovery.ts';

let stop: (() => void) | undefined;

afterEach(() => {
  stop?.();
  stop = undefined;
  sessionStorage.clear();
});

describe('preload recovery', () => {
  it('reloads once when a lazy file fails to load', () => {
    let reloads = 0;
    stop = recoverFromPreloadError(() => {
      reloads += 1;
    });
    const first = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    expect(reloads).toBe(1);
    const second = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
    expect(reloads).toBe(1);
  });
});
