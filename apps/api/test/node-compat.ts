import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// WHY: these files used Node's runner. Vitest coverage only sees Vitest tests, so the
// same assertions run here and the API coverage gate can include the modules they cover.
export { beforeEach, describe, it };
export const before = beforeAll;
export const after = afterAll;

function fail(message?: string): never {
  throw new Error(message ?? 'Assertion failed.');
}

type ErrorCheck = (error: unknown) => boolean | void;

type Assert = {
  ok(value: unknown, message?: string): asserts value;
  equal(actual: unknown, expected: unknown, message?: string): void;
  notEqual(actual: unknown, expected: unknown, message?: string): void;
  deepEqual(actual: unknown, expected: unknown, message?: string): void;
  match(actual: string, pattern: RegExp, message?: string): void;
  throws(fn: () => unknown, expected?: unknown): void;
  rejects(promise: Promise<unknown> | (() => Promise<unknown>), check?: unknown): Promise<void>;
};

function matchesThrown(error: unknown, expected: unknown): boolean {
  if (typeof expected === 'function') {
    return (expected as ErrorCheck)(error) !== false;
  }
  if (expected instanceof RegExp) {
    return error instanceof Error && expected.test(error.message);
  }
  return true;
}

async function rejects(
  promise: Promise<unknown> | (() => Promise<unknown>),
  check?: unknown,
): Promise<void> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    if (check !== undefined && !matchesThrown(error, check)) {
      fail('The rejection did not match.');
    }
    return;
  }
  fail('Expected the promise to reject.');
}

function throws(fn: () => unknown, expected?: unknown): void {
  try {
    fn();
  } catch (error) {
    if (expected !== undefined && !matchesThrown(error, expected)) {
      fail('The thrown error did not match.');
    }
    return;
  }
  fail('Expected the function to throw.');
}

/**
 * WHY: the old tests call node:assert. Keeping that shape avoids rewriting every
 * assertion while the files move onto Vitest. The explicit Assert type lets `ok`
 * narrow a value, which TypeScript refuses on an untyped object method.
 */
export const assert: Assert = {
  ok(value: unknown, message?: string): asserts value {
    if (!value) {
      fail(message);
    }
  },
  equal(actual: unknown, expected: unknown, message?: string): void {
    expect(actual, message).toBe(expected);
  },
  notEqual(actual: unknown, expected: unknown, message?: string): void {
    expect(actual, message).not.toBe(expected);
  },
  deepEqual(actual: unknown, expected: unknown, message?: string): void {
    expect(actual, message).toEqual(expected);
  },
  match(actual: string, pattern: RegExp, message?: string): void {
    expect(actual, message).toMatch(pattern);
  },
  throws,
  rejects,
};
