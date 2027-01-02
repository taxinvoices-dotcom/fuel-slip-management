import { describe, expect, it } from 'vitest';
import { apiWorkerCount } from '../src/cluster-workers.ts';

describe('api worker count', () => {
  it('keeps one process when the setting is missing or unusable', () => {
    // WHY: a typo must not fork eight processes and open eight database pools.
    expect(apiWorkerCount(undefined)).toBe(1);
    expect(apiWorkerCount('')).toBe(1);
    expect(apiWorkerCount('0')).toBe(1);
    expect(apiWorkerCount('9')).toBe(1);
    expect(apiWorkerCount('two')).toBe(1);
    expect(apiWorkerCount('2.5')).toBe(1);
  });

  it('accepts a whole number of workers from 1 to 8', () => {
    expect(apiWorkerCount('1')).toBe(1);
    expect(apiWorkerCount('2')).toBe(2);
    expect(apiWorkerCount('8')).toBe(8);
  });
});
