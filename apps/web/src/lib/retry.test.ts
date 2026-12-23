import { describe, expect, it } from 'vitest';
import { retryDelayMs, shouldRetryUpload } from './retry.ts';

describe('retry rules', () => {
  it('retries a network error, 429, and gateway failures', () => {
    expect(shouldRetryUpload(undefined)).toBe(true);
    expect(shouldRetryUpload(0)).toBe(true);
    expect(shouldRetryUpload(429)).toBe(true);
    expect(shouldRetryUpload(502)).toBe(true);
    expect(shouldRetryUpload(503)).toBe(true);
    expect(shouldRetryUpload(504)).toBe(true);
  });

  it('does not retry a finished 4xx answer', () => {
    expect(shouldRetryUpload(400)).toBe(false);
    expect(shouldRetryUpload(401)).toBe(false);
    expect(shouldRetryUpload(409)).toBe(false);
    expect(shouldRetryUpload(413)).toBe(false);
  });

  it('doubles the wait from 2 seconds up to 60 and honours Retry-After', () => {
    const noJitter = () => 0;
    expect(retryDelayMs(1, undefined, noJitter)).toBe(2000);
    expect(retryDelayMs(2, undefined, noJitter)).toBe(4000);
    expect(retryDelayMs(3, undefined, noJitter)).toBe(8000);
    expect(retryDelayMs(8, undefined, noJitter)).toBe(60_000);
    expect(retryDelayMs(1, 12, noJitter)).toBe(12_000);
  });
});
