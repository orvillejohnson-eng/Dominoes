// SQLite storage (Node's built-in node:sqlite — no native modules to compile).
// One file on disk: DATA_DIR/dominoes.db. Back it up by copying that file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Silence the one-time "SQLite is experimental" warning; the API we use is stable in Node 22+.
const emit = process.emitWarning;
process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : emit.call(process, w, ...a));
const { DatabaseSync } = await import('node:sqlite');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(process.env.DB_FILE || path.join(DATA_DIR, 'dominoes.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass TEXT NOT NULL,
    created INTEGER NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',        -- 'user' | 'admin'
    banned INTEGER NOT NULL DEFAULT 0,
    muted INTEGER NOT NULL DEFAULT 0,
    avatar_emoji TEXT,
    avatar_img BLOB,
    avatar_mime TEXT,
    avatar_ver TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ratings (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL,
    rating REAL NOT NULL DEFAULT 1500,
    games INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, mode)
  );
  CREATE TABLE IF NOT EXISTS games (
    id TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    rated INTEGER NOT NULL,
    tournament_id TEXT,
    started INTEGER NOT NULL,
    finished INTEGER NOT NULL,
    winner_team INTEGER,
    six_love INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL                         -- JSON: players, teams, scores, rules, hands, chat
  );
  CREATE TABLE IF NOT EXISTS game_players (
    game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    seat INTEGER NOT NULL,
    won INTEGER NOT NULL,
    rating_before REAL,
    rating_after REAL,
    PRIMARY KEY (game_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS gp_user ON game_players(user_id);
  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY,
    created INTEGER NOT NULL,
    reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reported_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    game_id TEXT,
    message TEXT,
    resolved INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS tournaments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mode TEXT NOT NULL,
    starts INTEGER NOT NULL,
    minutes INTEGER NOT NULL,
    turn_seconds INTEGER NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'scheduled'  -- scheduled | running | finished
  );
  CREATE TABLE IF NOT EXISTS tournament_players (
    tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    points INTEGER NOT NULL DEFAULT 0,
    games INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,       -- 0 = withdrew/paused
    PRIMARY KEY (tournament_id, user_id)
  );
`);

// Additive migrations for databases created by earlier versions.
const hasCol = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
const addCol = (table, col, def) => { if (!hasCol(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
addCol('users', 'supporter_until', 'INTEGER NOT NULL DEFAULT 0');   // ms timestamp; supporter while > now
addCol('tournaments', 'supporters_only', 'INTEGER NOT NULL DEFAULT 0');
addCol('tournaments', 'prize', 'TEXT');
addCol('tournaments', 'sponsor', 'TEXT');
addCol('users', 'email', 'TEXT');                    // optional, only for password resets (a parent's, for juniors)
addCol('users', 'birth_year', 'INTEGER');
addCol('users', 'birth_month', 'INTEGER');
addCol('users', 'status', "TEXT NOT NULL DEFAULT 'active'"); // 'active' | 'pending' (junior waiting for parent consent)
addCol('users', 'approved_at', 'INTEGER');
db.exec(`CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
)`);
addCol('users', 'last_login', 'INTEGER');
addCol('users', 'last_seen', 'INTEGER');
addCol('users', 'timeout_until', 'INTEGER NOT NULL DEFAULT 0');
addCol('users', 'timeout_reason', 'TEXT');
addCol('users', 'ban_reason', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,          -- signup, login, login_failed, logout, reset_requested, password_reset, ...
  user_id INTEGER,             -- who it's about (null for guests / unknown usernames)
  actor_id INTEGER,            -- who did it, when different (an admin)
  detail TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS activity_ts ON activity(ts)');
db.exec('CREATE INDEX IF NOT EXISTS activity_user ON activity(user_id)');
db.exec(`CREATE TABLE IF NOT EXISTS sponsors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT,
  note TEXT,
  created INTEGER NOT NULL
)`);

// Custom badges admins create and hand out (the ⭐ supporter badge is separate and time-limited).
db.exec(`CREATE TABLE IF NOT EXISTS badges (
  id INTEGER PRIMARY KEY,
  emoji TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#3d3a36',
  created INTEGER NOT NULL
)`);
db.exec(`CREATE TABLE IF NOT EXISTS user_badges (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  badge_id INTEGER NOT NULL REFERENCES badges(id) ON DELETE CASCADE,
  given_at INTEGER NOT NULL,
  given_by INTEGER,
  PRIMARY KEY (user_id, badge_id)
)`);
if (!db.prepare('SELECT 1 FROM badges LIMIT 1').get()) {
  const ins = db.prepare('INSERT INTO badges (emoji, name, color, created) VALUES (?, ?, ?, ?)');
  for (const [e, n, c] of [['🏆', 'Champion', '#8a6d00'], ['🌟', 'Founding member', '#6a4bc4'], ['🎓', 'Teacher', '#1565c0'], ['🛡', 'Moderator', '#2e7d32'], ['🎯', 'Club captain', '#ad1457']]) ins.run(e, n, c, Date.now());
}

// Friends: one row per pair (a < b). status 'pending' (requested_by asked) or 'accepted'.
db.exec(`CREATE TABLE IF NOT EXISTS friends (
  a INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  b INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  requested_by INTEGER NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (a, b)
)`);

// Tiny helper so call sites read like: q.get('SELECT ...', a, b)
const cache = new Map();
const prep = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
export const q = {
  get: (sql, ...a) => prep(sql).get(...a),
  all: (sql, ...a) => prep(sql).all(...a),
  run: (sql, ...a) => prep(sql).run(...a),
};
export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// Activity log (kept 180 days, then pruned automatically).
const KEEP_ACTIVITY_DAYS = 180;
export function logActivity(type, { userId = null, actorId = null, detail = '' } = {}) {
  try { q.run('INSERT INTO activity (ts, type, user_id, actor_id, detail) VALUES (?,?,?,?,?)', Date.now(), type, userId, actorId, String(detail).slice(0, 300)); }
  catch (e) { console.error('activity log failed', e.message); }
}
const prune = () => q.run('DELETE FROM activity WHERE ts < ?', Date.now() - KEEP_ACTIVITY_DAYS * 864e5);
prune(); setInterval(prune, 864e5).unref();
