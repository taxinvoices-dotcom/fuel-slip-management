import type { Pool, PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  insertCredit,
  markCreditVoided,
  readCreditSummary,
} from '../src/modules/credit/queries.ts';

/**
 * WHY: the credit queries always get a row back from PostgreSQL. A mutant can delete the
 * guard that throws when the row is missing, and the HTTP tests never take that path.
 */
function emptyPool(): Pool {
  return {
    query: async () => ({ rows: [] }),
  } as unknown as Pool;
}

function emptyClient(): PoolClient {
  return {
    query: async () => ({ rows: [] }),
  } as unknown as PoolClient;
}

describe('credit query guards', () => {
  it('throws when the summary query returns no row', async () => {
    await expect(readCreditSummary(emptyPool())).rejects.toThrow('Credit summary returned no row.');
  });

  it('throws when the insert returns no row', async () => {
    await expect(
      insertCredit(emptyClient(), {
        enteredBy: '11111111-1111-4111-8111-111111111111',
        type: 'top_up',
        amount: '10.00',
        effectiveFrom: '2026-12-01',
        note: null,
      }),
    ).rejects.toThrow('Credit insert returned no row.');
  });

  it('throws when the void update returns no row', async () => {
    await expect(
      markCreditVoided(emptyClient(), '11111111-1111-4111-8111-111111111111'),
    ).rejects.toThrow('Credit void returned no row.');
  });
});
