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

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  for (const file of files) {
    const already = await pool.query(
      'SELECT 1 FROM schema_migrations WHERE filename = $1',
      [file]
    );
    if (already.rowCount > 0) continue;

    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (filename) VALUES ($1)',
        [file]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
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
