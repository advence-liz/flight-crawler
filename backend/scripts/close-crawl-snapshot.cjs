// Close only an isolated flight snapshot after its writer has been confirmed stopped.
const { statSync, existsSync } = require('node:fs');
const { resolve } = require('node:path');
async function closeSnapshot(file) {
  const path = resolve(file);
  for (const candidate of [path, path + '-wal']) if (existsSync(candidate)) {
    const stat = statSync(candidate);
    if (!stat.isFile() || stat.size > 512 * 1024 * 1024) throw Error('Missing/oversized flight snapshot');
  }
  if (!existsSync(path) || statSync(path).size === 0 || existsSync(path + '-journal')) throw Error('Missing snapshot or unsupported rollback-journal evidence');
  const sqlite = require('sqlite3');
  const db = await new Promise((res, rej) => { const d = new sqlite.Database(path, sqlite.OPEN_READWRITE, e => e ? rej(e) : res(d)); });
  db.configure('busyTimeout', 2000);
  const all = sql => new Promise((res, rej) => db.all(sql, (e, rows) => e ? rej(e) : res(rows)));
  try {
    const [checkpoint] = await all('PRAGMA wal_checkpoint(TRUNCATE)');
    if (checkpoint.busy !== 0) throw Error('Snapshot checkpoint is busy; writer is not stopped');
    const [mode] = await all('PRAGMA journal_mode=DELETE');
    if (mode.journal_mode !== 'delete') throw Error('Snapshot journal remains open');
  } finally { await new Promise((res, rej) => db.close(e => e ? rej(e) : res())); }
  for (const suffix of ['-wal', '-shm', '-journal']) if (existsSync(path + suffix)) throw Error('Snapshot sidecar remains after close');
}
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[1] !== '--writer-stopped') { console.error('Usage: close-crawl-snapshot.cjs <db> --writer-stopped'); process.exitCode = 1; }
  else {
    const timer = setTimeout(() => { console.error('Snapshot close exceeded 30 seconds'); process.exit(1); }, 30000);
    closeSnapshot(args[0]).then(() => console.log('PASS closed flight snapshot; WAL committed; no sidecars'))
      .catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => clearTimeout(timer));
  }
}
module.exports = { closeSnapshot };
