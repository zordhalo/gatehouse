import postgres from 'postgres';
import type { Config } from './config.ts';

export type Sql = postgres.Sql<any>;
export type Tx = postgres.TransactionSql<any>;
/** Either the pool or an open transaction: services take this so they compose inside a caller's tx. */
export type Db = Sql | Tx;

export function createSql(cfg: Config): Sql {
  return postgres(cfg.databaseUrl, {
    max: cfg.dbPoolMax,
    connect_timeout: 10,
    idle_timeout: 0,
    prepare: true,
    onnotice: () => {},
    connection: {
      application_name: 'gatehouse',
      TimeZone: 'UTC',
      lock_timeout: 8000,
      statement_timeout: 20000,
      idle_in_transaction_session_timeout: 20000,
    },
  });
}

export async function connectWithRetry(sql: Sql, tries = 40, delayMs = 1000): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await sql`select 1`;
      return;
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/** Run fn in a READ COMMITTED transaction; retry only on deadlock (40P01). Inside fn use the tx handle only. */
export async function tx<T>(sql: Sql, fn: (t: Tx) => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return (await sql.begin(fn)) as T;
    } catch (e: any) {
      if (e?.code === '40P01' && i < tries) continue;
      throw e;
    }
  }
}
