import { describe, expect, it } from 'vitest';
import {
  containsNullByte,
  isPlainText,
  optionalNoteSchema,
  personNameSchema,
  slipNumberSchema,
} from './text.ts';

describe('plain text', () => {
  it('accepts an ordinary name and rejects tricks and null bytes', () => {
    expect(isPlainText('Dev Driver 01')).toBe(true);
    expect(isPlainText('Cafe')).toBe(true);
    expect(isPlainText('Name\u202Eevil')).toBe(false);
    expect(isPlainText('Name\u200F')).toBe(false);
    expect(isPlainText('e\u0301')).toBe(false);
    expect(isPlainText('Name\u{1F600}')).toBe(false);
    expect(isPlainText('bad\u0000')).toBe(false);
    expect(personNameSchema.safeParse('Dev Driver 01').success).toBe(true);
    expect(personNameSchema.safeParse('Name\u202Eevil').success).toBe(false);
    expect(personNameSchema.safeParse('').success).toBe(false);
    expect(optionalNoteSchema.safeParse('').success).toBe(true);
    expect(optionalNoteSchema.safeParse('Depot').success).toBe(true);
    expect(optionalNoteSchema.safeParse('Note\u{1F600}').success).toBe(false);
    expect(slipNumberSchema.safeParse('S-100').success).toBe(true);
    expect(slipNumberSchema.safeParse('S\u0000').success).toBe(false);
    expect(slipNumberSchema.safeParse('x'.repeat(41)).success).toBe(false);
  });

  it('finds a null byte nested in a body and ignores other values', () => {
    expect(containsNullByte({ name: 'ok', nested: ['fine', { note: 'bad\u0000' }] })).toBe(true);
    expect(containsNullByte({ name: 'ok', count: 1, flag: true, empty: null })).toBe(false);
    expect(containsNullByte(undefined)).toBe(false);
  });
});
