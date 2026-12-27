import { describe, expect, it } from 'vitest';
import { snapshotPairs } from './auditDisplay.ts';

describe('audit display', () => {
  it('turns a snapshot into readable key and value pairs', () => {
    expect(snapshotPairs({ name: 'Driver One', isActive: true, phone: null })).toEqual([
      { key: 'name', value: 'Driver One' },
      { key: 'isActive', value: 'yes' },
      { key: 'phone', value: 'none' },
    ]);
    expect(snapshotPairs(null)).toEqual([]);
  });
});
