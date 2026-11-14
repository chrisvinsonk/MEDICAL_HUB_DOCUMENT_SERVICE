const fs = require('fs');
const path = require('path');
const db = require('../src/config/database');

async function run() {
  const dir = path.join(__dirname, '..', 'database', 'migrations');
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id SERIAL PRIMARY KEY, filename TEXT UNIQUE NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  for (const file of files) {
    const { rows } = await db.query('SELECT 1 FROM schema_migrations WHERE filename=$1', [file]);
    if (rows.length) { console.log(`Skipping ${file} (already applied)`); continue; }
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    console.log(`Applying ${file}...`);
    await db.query(sql);
    await db.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
  }
  console.log('Migrations complete');
  await db.pool.end();
}
run().catch(e => { console.error('Migration failed:', e.message); process.exit(1); });
