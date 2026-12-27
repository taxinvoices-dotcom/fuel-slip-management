import { describe, expect, it } from 'vitest';
import { auditApiQuery, emptyAuditSearch } from './auditSearch.ts';

describe('audit search', () => {
  it('sends person, action, record, and Johannesburg day bounds', () => {
    expect(
      auditApiQuery({
        actor: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        action: 'user_created',
        entity: 'user',
        from: '2026-12-23',
        to: '2026-12-23',
      }),
    ).toBe(
      '?actor=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa&action=user_created&entity=user&from=2026-12-23T00%3A00%3A00.000%2B02%3A00&to=2026-12-23T23%3A59%3A59.999%2B02%3A00',
    );
    expect(auditApiQuery(emptyAuditSearch)).toBe('');
  });
});
