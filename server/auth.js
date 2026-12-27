import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import db, { DIALECT, getSetting, setSettingIfMissing } from './db.js';

// Vercel without a shared database: every instance has its own throwaway SQLite
// file, so nothing generated or stored there matches between instances.
const PER_INSTANCE_DB = Boolean(process.env.VERCEL) && DIALECT !== 'pg';

async function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (PER_INSTANCE_DB) {
    // A generated secret would differ per instance and log people out at random.
    // This value is public, so anyone can forge a login on such a deployment:
    // set JWT_SECRET.
    console.warn('SECURITY WARNING: JWT_SECRET is not set and there is no shared database. Logins can be forged. Set JWT_SECRET in your Vercel project settings.');
    return 'demo-only-secret-set-JWT_SECRET-env-var';
  }
  // Generate once and keep it in the database so every instance agrees.
  await setSettingIfMissing('jwt_secret', crypto.randomBytes(32).toString('hex'));
  return getSetting('jwt_secret');
}

const secret = await loadSecret();

// Changing a password changes this fingerprint, which signs out every token
// issued under the old one. Not possible with per-instance databases, where each
// instance salts the same password differently.
const passwordStamp = (hash) => (PER_INSTANCE_DB ? 'none' : crypto.createHash('sha256').update(String(hash)).digest('hex').slice(0, 16));

export function signToken(user) {
  return jwt.sign({ id: user.id, role: user.role, pv: passwordStamp(user.password_hash) }, secret, { expiresIn: '7d' });
}

// EventSource can't set headers, so the live-update stream takes its credential
// in the URL, where it can end up in server logs. It gets a ticket that only
// opens the stream and expires within a minute, never the session token.
export function signStreamTicket(user) {
  return jwt.sign({ id: user.id, pv: user.password_stamp }, secret, { expiresIn: '60s', audience: 'sse' });
}

function verifyRequest(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    const payload = jwt.verify(header.slice(7), secret);
    return payload.aud ? null : payload; // a stream ticket is not a session
  }
  if (req.path === '/events' && req.query.ticket) {
    return jwt.verify(String(req.query.ticket), secret, { audience: 'sse' });
  }
  return null;
}

export async function requireAuth(req, res, next) {
  try {
    const payload = verifyRequest(req);
    if (!payload) return res.status(401).json({ error: 'Not authenticated' });
    const row = await db.prepare('SELECT id, name, email, role, is_active, available, status, password_hash FROM users WHERE id = ?').get(payload.id);
    if (!row || !row.is_active) return res.status(401).json({ error: 'Account disabled' });
    const { password_hash: hash, ...user } = row;
    if (payload.pv !== passwordStamp(hash)) return res.status(401).json({ error: 'Invalid or expired token' });
    req.user = user;
    // Not enumerable, so it never appears in a JSON response such as GET /me.
    Object.defineProperty(req.user, 'password_stamp', { value: payload.pv });
    next();
  } catch (err) {
    if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    next(err);
  }
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}
