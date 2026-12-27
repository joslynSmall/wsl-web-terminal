import crypto from 'node:crypto';

export const SESSION_COOKIE = 'wt_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
const LOCKOUT_MS = 60 * 1000;
const MAX_FAILURES = 8;

export function parseCookies(header) {
  const cookies = {};
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function sameDigest(a, b) {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function clientKey(req) {
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'unknown';
}

function isHttps(req) {
  if (req?.secure) return true;
  const proto = req?.headers?.['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
}

function cookieHeader(req, maxAge) {
  const parts = [`Max-Age=${maxAge}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

export function createAuth({ password = '', sessionMaxAgeMs = SESSION_MAX_AGE_MS, now = () => Date.now() } = {}) {
  const enabled = typeof password === 'string' && password.length > 0;
  const expected = enabled ? digest(password) : null;
  const sessions = new Map();
  const failures = new Map();

  const prune = () => {
    const t = now();
    for (const [token, expiresAt] of sessions) {
      if (expiresAt <= t) sessions.delete(token);
    }
    for (const [key, entry] of failures) {
      const stale = entry.lockedUntil ? entry.lockedUntil <= t : t - entry.firstAt > FAILURE_WINDOW_MS;
      if (stale) failures.delete(key);
    }
  };

  const tokenFrom = (headers) => parseCookies(headers?.cookie)[SESSION_COOKIE] || '';

  const isAuthenticated = (req) => {
    if (!enabled) return true;
    const token = tokenFrom(req?.headers);
    if (!token) return false;
    const expiresAt = sessions.get(token);
    if (!expiresAt) return false;
    if (expiresAt <= now()) {
      sessions.delete(token);
      return false;
    }
    return true;
  };

  const attemptLogin = (req, candidate) => {
    if (!enabled) return { ok: true, token: null };
    prune();
    const key = clientKey(req);
    const t = now();
    const failure = failures.get(key);
    if (failure?.lockedUntil && failure.lockedUntil > t) {
      return {
        ok: false,
        status: 429,
        error: `尝试次数过多，请 ${Math.ceil((failure.lockedUntil - t) / 1000)} 秒后再试`
      };
    }
    if (typeof candidate !== 'string' || !sameDigest(digest(candidate), expected)) {
      const active = failure && (failure.lockedUntil ? failure.lockedUntil <= t : t - failure.firstAt <= FAILURE_WINDOW_MS);
      const entry = active ? failure : { count: 0, firstAt: t };
      if (entry.lockedUntil) {
        entry.count = 0;
        entry.lockedUntil = 0;
        entry.firstAt = t;
      }
      entry.count += 1;
      if (entry.count >= MAX_FAILURES) {
        entry.lockedUntil = t + LOCKOUT_MS;
        entry.count = 0;
      }
      failures.set(key, entry);
      return { ok: false, status: 401, error: '密码错误' };
    }
    failures.delete(key);
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, t + sessionMaxAgeMs);
    return { ok: true, token };
  };

  const logout = (req) => {
    const token = tokenFrom(req?.headers);
    if (token) sessions.delete(token);
  };

  const sessionCookie = (token, req) => `${SESSION_COOKIE}=${encodeURIComponent(token)}; ${cookieHeader(req, Math.max(0, Math.floor(sessionMaxAgeMs / 1000)))}`;
  const clearCookie = (req) => `${SESSION_COOKIE}=; ${cookieHeader(req, 0)}`;

  return { enabled, isAuthenticated, attemptLogin, logout, sessionCookie, clearCookie };
}
