import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import pg from 'pg';

const urlFile = process.env.DULI_MIGRATION_URL_FILE;
if (!urlFile) throw Error('DULI_MIGRATION_URL_FILE_REQUIRED');
const connectionString = (await readFile(urlFile, 'utf8')).trim();
let parsed;
try { parsed = new URL(connectionString); }
catch { throw Error('MIGRATION_DATABASE_URL_INVALID'); }
if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw Error('MIGRATION_DATABASE_URL_INVALID');
const client = new pg.Client({ connectionString });
await client.connect();
try {
  await client.query('SELECT pg_advisory_lock(20261102)');
  try {
    await client.query('CREATE TABLE IF NOT EXISTS public.schema_migrations(version text PRIMARY KEY,sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
    const directory = fileURLToPath(new URL('../services/api/migrations/', import.meta.url));
    for (const name of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(join(directory, name), 'utf8');
      const digest = createHash('sha256').update(sql).digest('hex');
      const existing = await client.query('SELECT sha256 FROM public.schema_migrations WHERE version=$1', [name]);
      if (existing.rowCount) {
        if (existing.rows[0].sha256 !== digest) throw Error('MIGRATION_CHECKSUM_MISMATCH_' + name);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations(version,sha256) VALUES($1,$2)', [name, digest]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(20261102)');
  }
  console.log('MIGRATIONS_APPLIED_OR_VERIFIED');
} finally {
  await client.end();
}
