'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { VoiceError } = require('./voice_config');

// Voice is optional. Loading the ordinary web host on an older Node version
// never loads SQLite; the enabled feature requires Node 22.13 or later.
class VoiceStore {
  constructor(directory, { repoRoot = path.join(__dirname, '..'), now = Date.now } = {}) {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 13)) throw new VoiceError('voice_node22_13_required', 503);
    this.now = now;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    const real = fs.realpathSync(directory);
    const relative = path.relative(fs.realpathSync(repoRoot), real);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)
        || (process.getuid && stat.uid !== process.getuid())
        || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
      throw new VoiceError('voice_state_directory_unsafe', 503);
    }
    this.lock = path.join(real, 'owner.lock');
    try { this.lockFd = fs.openSync(this.lock, 'wx', 0o600); }
    catch { throw new VoiceError('voice_state_already_owned', 503); }
    fs.writeFileSync(this.lockFd, String(process.pid));
    try {
      const filename = path.join(real, 'voice.sqlite');
      // Reject symlinks/foreign files before SQLite can follow them.
      try {
        const existing = fs.lstatSync(filename);
        if (!existing.isFile() || existing.isSymbolicLink() || (existing.mode & 0o077)
            || (process.getuid && existing.uid !== process.getuid())) throw new VoiceError('voice_state_file_unsafe', 503);
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const fd = fs.openSync(filename, 'a', 0o600); fs.closeSync(fd);
      const { DatabaseSync } = require('node:sqlite');
      this.db = new DatabaseSync(filename);
      this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,
          data TEXT NOT NULL,updated INTEGER NOT NULL,PRIMARY KEY(kind,id));
        CREATE INDEX IF NOT EXISTS records_owner ON records(kind,owner,updated);`);
      // Provider connections cannot survive process restart. Accepted dispatches
      // remain in the journal and are reconciled, never automatically resent.
      for (const row of this.list('session')) {
        if (!['closed', 'error'].includes(row.state)) this.put('session', row.id, row.owner, { ...row, state: 'interrupted', reason: 'host_restarted' });
      }
      this.prune();
    } catch (error) { this.close(); throw error; }
  }
  get(kind, id, owner) {
    const row = this.db.prepare('SELECT owner,data FROM records WHERE kind=? AND id=?').get(kind, id);
    if (!row || (owner !== undefined && row.owner !== owner)) return null;
    return JSON.parse(row.data);
  }
  put(kind, id, owner, data) {
    const value = { ...data, id, owner, updated: this.now() };
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > 256 * 1024) throw new VoiceError('voice_record_limit', 413);
    this.db.prepare('INSERT INTO records VALUES(?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,updated=excluded.updated')
      .run(kind, id, owner, json, value.updated);
    return value;
  }
  list(kind, owner) {
    const rows = owner === undefined
      ? this.db.prepare('SELECT data FROM records WHERE kind=? ORDER BY updated DESC LIMIT 2000').all(kind)
      : this.db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY updated DESC LIMIT 2000').all(kind, owner);
    return rows.map(row => JSON.parse(row.data));
  }
  prune() {
    // A bounded rolling private journal. No audio is stored. Recent uncertain
    // dispatches retain their IDs for receipt reconciliation within this window.
    this.db.prepare('DELETE FROM records WHERE updated<?').run(this.now() - 30 * 86400000);
    const count = this.db.prepare('SELECT count(*) AS n FROM records').get().n;
    if (count > 10000) throw new VoiceError('voice_history_limit', 503);
  }
  close() {
    this.db?.close(); this.db = null;
    if (this.lockFd !== undefined) {
      fs.closeSync(this.lockFd); this.lockFd = undefined;
      fs.unlinkSync(this.lock);
    }
  }
}
module.exports = { VoiceStore };
