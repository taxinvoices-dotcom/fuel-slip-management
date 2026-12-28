import { z } from 'zod';

const BIDI = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const COMBINING = /\p{M}/u;
const EMOJI = /\p{Extended_Pictographic}/u;

/**
 * WHY: a null byte is legal JSON and illegal in a Postgres text column. Letting it through
 * turns one bad field into a 500 and a stack in the log. Walking the value catches the byte
 * in a nested field without rejecting an ordinary string.
 */
export function containsNullByte(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.includes('\0');
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsNullByte(item));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some((item) => containsNullByte(item));
  }
  return false;
}

/**
 * WHY: a name, a note, or a slip number is shown to finance. A right-to-left mark, a
 * combining character, or an emoji can hide the real text or break the layout. Letters,
 * digits, and ordinary punctuation stay allowed. An empty string is not decided here.
 */
export function isPlainText(value: string): boolean {
  if (value.includes('\0')) {
    return false;
  }
  return !BIDI.test(value) && !COMBINING.test(value) && !EMOJI.test(value);
}

export const personNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(isPlainText, { message: 'plain text' });

/**
 * WHY: a blank note means "no note" and is stored as null. A trick character in a note that
 * does have text is rejected, so the blank case the credit screen already sends still works.
 */
export const optionalNoteSchema = z
  .string()
  .trim()
  .max(500)
  .refine((value) => value.length === 0 || isPlainText(value), { message: 'plain text' })
  .optional();

export const slipNumberSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine(isPlainText, { message: 'plain text' });
