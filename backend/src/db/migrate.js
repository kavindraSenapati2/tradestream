const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../config/env');
const { createPool } = require('./pool');

function resolveMigrationsDir() {
  const repoPath = path.resolve(__dirname, '../../../db/migrations');
  if (fs.existsSync(repoPath)) return repoPath;
  const containerPath = path.resolve(__dirname, '../../db/migrations');
  if (fs.existsSync(containerPath)) return containerPath;
  throw new Error('Could not locate db/migrations directory');
}

async function runMigrations(pool) {
  const dir = resolveMigrationsDir();
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const lockClient = await pool.connect();
  try {
    await lockClient.query('SELECT pg_advisory_lock(424242)');
    await lockClient.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    for (const file of files) {
      const already = await lockClient.query(
        'SELECT 1 FROM schema_migrations WHERE filename = $1',
        [file]
      );
      if (already.rowCount > 0) continue;

      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      await lockClient.query('BEGIN');
      try {
        await lockClient.query(sql);
        await lockClient.query(
          'INSERT INTO schema_migrations (filename) VALUES ($1)',
          [file]
        );
        await lockClient.query('COMMIT');
      } catch (err) {
        await lockClient.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock(424242)').catch(() => {});
    lockClient.release();
  }
}

if (require.main === module) {
  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl);
  runMigrations(pool)
    .then(() => {
      console.log('Migrations applied successfully');
      return pool.end();
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}

module.exports = {
  runMigrations
};
