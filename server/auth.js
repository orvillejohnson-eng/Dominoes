// Accounts and sessions: scrypt-hashed passwords, random session tokens in an HttpOnly cookie.
import crypto from 'node:crypto';
import { q } from './db.js';

const SESSION_DAYS = 60;
export const SIGNUP_CODE = process.env.SIGNUP_CODE || '';           // optional community access code
const ADMINS = new Set((process.env.ADMIN_USERS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
export function checkPassword(pw, stored) {
  const [, salt, hash] = stored.split('$');
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 32);
  return crypto.timingSafeEqual(got, Buffer.from(hash, 'hex'));
}

const USERNAME = /^[A-Za-z0-9_-]{3,20}$/;

// ---------- ages ----------
// We only store birth month + year (enough to work out the age, nothing more).
export const MIN_AGE = 12;   // youngest who may create an account (younger children can play as guests)
export const ADULT_AGE = 18; // under this = minor (Jamaica Data Protection Act): parent consent + safer defaults
export function ageOf(row, now = new Date()) {
  if (!row?.birth_year || !row?.birth_month) return null;
  let age = now.getFullYear() - row.birth_year;
  if (now.getMonth() + 1 < row.birth_month) age -= 1; // birthday month not reached yet (counts the month itself as reached)
  return age;
}
// 'adult' | 'junior' (approved minor) | 'pending' (minor waiting for parent consent) | 'unknown' (old account, no birth date yet)
export function ageGroup(row) {
  const age = ageOf(row);
  if (age == null) return 'unknown';
  if (age >= ADULT_AGE) return 'adult';
  return row.status === 'pending' ? 'pending' : 'junior';
}
function parseBirth(year, month) {
  year = Number(year); month = Number(month);
  const now = new Date();
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12 || year < 1900 || year > now.getFullYear()) {
    throw new Error('Please choose your birth month and year');
  }
  const age = ageOf({ birth_year: year, birth_month: month }, now);
  if (age < MIN_AGE) throw new Error(`You need to be ${MIN_AGE} or older to create an account. You can still play as a guest!`);
  return { year, month, age };
}
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
export function cleanEmail(e) {
  e = String(e || '').trim().toLowerCase();
  if (!e) return null;
  if (!EMAIL.test(e) || e.length > 254) throw new Error('That email address doesn’t look right');
  return e;
}

export function signup({ username, password, code, birthYear, birthMonth, email }) {
  username = String(username || '').trim();
  password = String(password || '');
  if (!USERNAME.test(username)) throw new Error('Username: 3–20 letters, numbers, _ or -');
  if (password.length < 6) throw new Error('Password must be at least 6 characters');
  if (SIGNUP_CODE && String(code || '').trim() !== SIGNUP_CODE) throw new Error('Wrong community code');
  const birth = parseBirth(birthYear, birthMonth);
  const mail = cleanEmail(email);
  if (q.get('SELECT 1 FROM users WHERE username = ?', username)) throw new Error('That username is taken');
  const first = !q.get('SELECT 1 FROM users LIMIT 1');
  if (first && birth.age < ADULT_AGE) throw new Error('The first account is the site admin and must belong to an adult');
  const role = ADMINS.has(username.toLowerCase()) || first ? 'admin' : 'user'; // first account is admin
  const status = birth.age < ADULT_AGE ? 'pending' : 'active';                   // minors wait for an admin to confirm parent consent
  const now = Date.now();
  const r = q.run('INSERT INTO users (username, pass, created, role, birth_year, birth_month, email, status, last_login, last_seen) VALUES (?,?,?,?,?,?,?,?,?,?)',
    username, hashPassword(password), now, role, birth.year, birth.month, mail, status, now, now);
  return createSession(Number(r.lastInsertRowid));
}

// For accounts made before birth dates were asked for.
export function setBirth(userId, year, month) {
  const u = q.get('SELECT * FROM users WHERE id = ?', userId);
  if (u.birth_year) throw new Error('Birth date is already set — ask an admin to change it');
  const birth = parseBirth(year, month);
  const status = birth.age < ADULT_AGE && u.role !== 'admin' ? 'pending' : 'active';
  q.run('UPDATE users SET birth_year = ?, birth_month = ?, status = ? WHERE id = ?', birth.year, birth.month, status, userId);
  if (birth.age < ADULT_AGE) q.run('UPDATE users SET avatar_img = NULL, avatar_mime = NULL, avatar_ver = NULL WHERE id = ?', userId); // no photos of minors
}

// ---------- passwords ----------
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
export function createResetToken(userId, minutes) {
  const token = crypto.randomBytes(24).toString('base64url');
  q.run('DELETE FROM password_resets WHERE user_id = ? OR expires < ?', userId, Date.now());
  q.run('INSERT INTO password_resets (token_hash, user_id, expires) VALUES (?, ?, ?)', sha(token), userId, Date.now() + minutes * 60_000);
  return token;
}
export function resetPassword(token, password) {
  password = String(password || '');
  if (password.length < 6) throw new Error('Password must be at least 6 characters');
  const r = q.get('SELECT * FROM password_resets WHERE token_hash = ? AND expires > ?', sha(String(token || '')), Date.now());
  if (!r) throw new Error('This reset link has expired or was already used. Ask for a new one.');
  const u = q.get('SELECT * FROM users WHERE id = ?', r.user_id);
  if (!u || u.banned) throw new Error('This account can’t be used');
  q.run('UPDATE users SET pass = ? WHERE id = ?', hashPassword(password), u.id);
  q.run('DELETE FROM password_resets WHERE user_id = ?', u.id);
  q.run('DELETE FROM sessions WHERE user_id = ?', u.id); // sign out everywhere else
  return createSession(u.id);
}
export function changePassword(userId, current, next) {
  const u = q.get('SELECT * FROM users WHERE id = ?', userId);
  if (!checkPassword(String(current || ''), u.pass)) throw new Error('Your current password is wrong');
  if (String(next || '').length < 6) throw new Error('New password must be at least 6 characters');
  q.run('UPDATE users SET pass = ? WHERE id = ?', hashPassword(String(next)), userId);
}

export function login({ username, password }) {
  const u = q.get('SELECT * FROM users WHERE username = ?', String(username || '').trim());
  if (!u || !checkPassword(String(password || ''), u.pass)) throw new Error('Wrong username or password');
  if (u.banned) throw new Error(`This account has been removed from the platform${u.ban_reason ? `: ${u.ban_reason}` : ''}`);
  q.run('UPDATE users SET last_login = ?, last_seen = ? WHERE id = ?', Date.now(), Date.now(), u.id);
  if (ADMINS.has(u.username.toLowerCase()) && u.role !== 'admin') q.run("UPDATE users SET role = 'admin' WHERE id = ?", u.id);
  return createSession(u.id);
}

export function createSession(userId) {
  const token = crypto.randomBytes(24).toString('base64url');
  q.run('INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)', token, userId, Date.now() + SESSION_DAYS * 864e5);
  return token;
}
export const logout = (token) => token && q.run('DELETE FROM sessions WHERE token = ?', token);

export function userFromToken(token) {
  if (!token) return null;
  const u = q.get(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires > ?`, token, Date.now());
  return u && !u.banned ? u : null;
}

export function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
export const sessionCookie = (token, secure) =>
  `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${token ? SESSION_DAYS * 86400 : 0}${secure ? '; Secure' : ''}`;
