// Postgres pool + migration runner.
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import config from './config.js';
import { log } from './lib/logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 8 });

export async function query(text, params) {
  return pool.query(text, params);
}

export async function runMigrations() {
  const candidates = [
    join(__dirname, '..', '..', 'supabase', 'schema.sql'),
    join(__dirname, '..', 'schema.sql'),
  ];
  let sql;
  for (const p of candidates) {
    try { sql = readFileSync(p, 'utf8'); break; } catch { /* next */ }
  }
  if (!sql) { log.warn('schema.sql not found — skipping migrations'); return; }
  await pool.query(sql);
  log.info('migrations applied');
}

// CLI: node src/db.js --migrate
if (process.argv.includes('--migrate')) {
  runMigrations().then(() => process.exit(0)).catch((e) => { log.error('migrate failed', { err: e.message }); process.exit(1); });
}

export default { pool, query, runMigrations };
