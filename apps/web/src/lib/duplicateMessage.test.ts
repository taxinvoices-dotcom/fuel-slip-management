import { describe, expect, it } from 'vitest';
import { duplicateQuestion } from './duplicateMessage.ts';

describe('duplicate question', () => {
  it('names the earlier Johannesburg time and the rand amount', () => {
    expect(duplicateQuestion('2026-12-23T12:05:00.000Z', '850.50')).toBe(
      'This looks like a slip you already sent at 14:05 for R850.50. Is this a new slip?',
    );
  });
});
