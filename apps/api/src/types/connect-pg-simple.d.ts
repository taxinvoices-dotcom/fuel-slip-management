/**
 * WHY: connect-pg-simple 10 ships JavaScript and JSDoc, and the published type package lags
 * that version. This declaration covers the options the session table migration depends on.
 * A guessed import would hide a missing close(), and the prune timer would keep the process up.
 */
declare module 'connect-pg-simple' {
  import type session from 'express-session';
  import type { Pool } from 'pg';

  interface PGStoreOptions {
    pool?: Pool;
    tableName?: string;
    createTableIfMissing?: boolean;
    pruneSessionInterval?: number | false;
  }

  interface PGStore extends session.Store {
    close(): Promise<void>;
  }

  interface PGStoreConstructor {
    new (options?: PGStoreOptions): PGStore;
  }

  function connectPgSimple(expressSession: typeof session): PGStoreConstructor;

  export = connectPgSimple;
}
