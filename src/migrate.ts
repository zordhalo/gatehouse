import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sql } from './db.ts';

/**
 * Apply migrations/NNN_name.sql in order, once each, in one transaction under an advisory lock so two
 * app instances booting together cannot race. Migration files are immutable once pushed.
 */
export async function runMigrations(sql: Sql, dir: string): Promise<string[]> {
  const files = readdirSync(dir).filter((f) => /^\d{3,4}_[\w-]+\.sql$/.test(f)).sort();
  return (await sql.begin(async (t) => {
    await t`select pg_advisory_xact_lock(727001)`;
    await t`create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())`;
    const done = new Set((await t`select version from schema_migrations`).map((r) => r.version as string));
    const applied: string[] = [];
    for (const f of files) {
      if (done.has(f)) continue;
      // The one permitted unsafe(): trusted file text from the image, no parameters, multi-statement.
      await t.unsafe(readFileSync(join(dir, f), 'utf8'));
      await t`insert into schema_migrations (version) values (${f})`;
      applied.push(f);
    }
    return applied;
  })) as string[];
}
