import crypto from 'node:crypto';
import { data, touch } from './store.js';

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days
const COOKIE_NAME = 'sid';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, hex] = stored.split(':');
  const expected = Buffer.from(hex, 'hex');
  if (expected.length === 0) return false;
  const actual = crypto.scryptSync(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(expected, actual);
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  data().sessions[token] = { userId, exp: Date.now() + SESSION_TTL_MS };
  touch();
  return token;
}

export function sessionToken(req) {
  return parseCookies(req.headers.cookie)[COOKIE_NAME] || null;
}

export function sessionUser(req) {
  const token = sessionToken(req);
  if (!token) return null;
  const session = data().sessions[token];
  if (!session) return null;
  if (session.exp < Date.now()) {
    delete data().sessions[token];
    touch();
    return null;
  }
  return data().users.find((u) => u.id === session.userId) || null;
}

export function destroySession(req) {
  const token = sessionToken(req);
  if (token && data().sessions[token]) {
    delete data().sessions[token];
    touch();
  }
}

export function sessionCookie(token, req) {
  const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`;
}

export function clearSessionCookie(req) {
  const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}
