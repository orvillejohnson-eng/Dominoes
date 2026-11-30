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

export function signup({ username, password, code }) {
  username = String(username || '').trim();
  password = String(password || '');
  if (!USERNAME.test(username)) throw new Error('Username: 3–20 letters, numbers, _ or -');
  if (password.length < 6) throw new Error('Password must be at least 6 characters');
  if (SIGNUP_CODE && String(code || '').trim() !== SIGNUP_CODE) throw new Error('Wrong community code');
  if (q.get('SELECT 1 FROM users WHERE username = ?', username)) throw new Error('That username is taken');
  const role = ADMINS.has(username.toLowerCase()) || !q.get('SELECT 1 FROM users LIMIT 1') ? 'admin' : 'user'; // first account is admin
  const r = q.run('INSERT INTO users (username, pass, created, role) VALUES (?, ?, ?, ?)', username, hashPassword(password), Date.now(), role);
  return createSession(Number(r.lastInsertRowid));
}

export function login({ username, password }) {
  const u = q.get('SELECT * FROM users WHERE username = ?', String(username || '').trim());
  if (!u || !checkPassword(String(password || ''), u.pass)) throw new Error('Wrong username or password');
  if (u.banned) throw new Error('This account is banned');
  if (ADMINS.has(u.username.toLowerCase()) && u.role !== 'admin') q.run("UPDATE users SET role = 'admin' WHERE id = ?", u.id);
  return createSession(u.id);
}

function createSession(userId) {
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
