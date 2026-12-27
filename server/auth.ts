import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const LOCK_CONFIG_PATH = path.resolve(DATA_DIR, 'lock-config.json');
const SESSION_COOKIE_NAME = 'ldbd_lock_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours max in-tab lifetime
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_FAILED_ATTEMPTS = 8;

const SCRYPT_KEYLEN = 64;
const MIN_PASSCODE_LENGTH = 6;
const MAX_PASSCODE_LENGTH = 160;
const LOCK_CONFIG_VERSION = 2;

export type AppRole = 'admin' | 'creator';

interface StoredHashEntry {
  algorithm: 'scrypt';
  salt: string;
  hash: string;
  updatedAt: number;
  version?: number;
}

interface SessionRecord {
  createdAt: number;
  expiresAt: number;
  role: AppRole;
}

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

// Only active scrypt hash for the primary lock password (plaintext is never stored or displayed).
// Previous admin & creator passcodes have been completely removed.
const PRIMARY_LOCK_HASH: StoredHashEntry = {
  algorithm: 'scrypt',
  salt: 'eba8f47b4a08e120d384de7e32fa6022',
  hash: '3d817908d63aa0841dca2fe8d272109848870fd092d9ead4361b1c62ade599241506a167f1577977b2095ad9894646a898a1348b60f0aa406a77fb2ac1980673',
  updatedAt: 0,
  version: LOCK_CONFIG_VERSION,
};

declare module 'express-serve-static-core' {
  interface Request {
    appRole?: AppRole;
  }
}

const activeSessions = new Map<string, SessionRecord>();
const failedLoginAttempts = new Map<string, RateLimitBucket>();

function ensureSafeDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function getEnvPasscode(): string {
  return (process.env.APP_LOCK_PASSCODE || '').trim();
}

function readStoredConfig(): StoredHashEntry | null {
  try {
    const resolved = path.resolve(LOCK_CONFIG_PATH);
    if (!resolved.startsWith(DATA_DIR + path.sep)) return null;
    if (!fs.existsSync(resolved)) return null;
    const raw = fs.readFileSync(resolved, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredHashEntry>;
    // Ignore any legacy v1 config so old passcodes can never unlock the app again
    if (parsed.version !== LOCK_CONFIG_VERSION) {
      return null;
    }
    if (
      parsed.algorithm === 'scrypt' &&
      typeof parsed.salt === 'string' &&
      typeof parsed.hash === 'string' &&
      parsed.salt.length >= 16 &&
      parsed.hash.length >= 32
    ) {
      return {
        algorithm: 'scrypt',
        salt: parsed.salt,
        hash: parsed.hash,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
        version: LOCK_CONFIG_VERSION,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function hashPasscode(passcode: string): { salt: string; hash: string } {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(passcode, salt, SCRYPT_KEYLEN);
  return { salt: salt.toString('hex'), hash: derived.toString('hex') };
}

function writeStoredConfigAtomic(passcode: string): StoredHashEntry {
  ensureSafeDataDir();
  const { salt, hash } = hashPasscode(passcode);
  const record: StoredHashEntry = {
    algorithm: 'scrypt',
    salt,
    hash,
    updatedAt: Date.now(),
    version: LOCK_CONFIG_VERSION,
  };
  const tmpPath = path.resolve(DATA_DIR, `.lock-config.${crypto.randomBytes(6).toString('hex')}.tmp`);
  if (!tmpPath.startsWith(DATA_DIR + path.sep) || !LOCK_CONFIG_PATH.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid lock storage path.');
  }
  fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, LOCK_CONFIG_PATH);
  return record;
}

function verifyPasscodeAgainstEnv(candidate: string, envPasscode: string): boolean {
  const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const b = crypto.createHash('sha256').update(envPasscode, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function verifyPasscodeAgainstHash(candidate: string, entry: StoredHashEntry): boolean {
  try {
    const derived = crypto.scryptSync(candidate, Buffer.from(entry.salt, 'hex'), SCRYPT_KEYLEN);
    const expected = Buffer.from(entry.hash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function getLockMode(): 'env' | 'claimed' | 'setup' {
  if (getEnvPasscode().length > 0) return 'env';
  return 'claimed';
}

function verifySubmittedPasscode(candidate: string): boolean {
  const envPass = getEnvPasscode();
  if (envPass.length > 0) {
    return verifyPasscodeAgainstEnv(candidate, envPass);
  }
  const storedV2 = readStoredConfig();
  if (storedV2) {
    return verifyPasscodeAgainstHash(candidate, storedV2);
  }
  return verifyPasscodeAgainstHash(candidate, PRIMARY_LOCK_HASH);
}

function validatePasscodeFormat(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Password must be a text string.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length < MIN_PASSCODE_LENGTH) {
    return { ok: false, error: `Password must be at least ${MIN_PASSCODE_LENGTH} characters.` };
  }
  if (trimmed.length > MAX_PASSCODE_LENGTH) {
    return { ok: false, error: `Password cannot exceed ${MAX_PASSCODE_LENGTH} characters.` };
  }
  return { ok: true, value: trimmed };
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

// Session-only cookie (no Max-Age/Expires) used solely for in-tab media/proxy/download tags.
// Page loads ALWAYS require re-entering the password because /api/auth/status checks Bearer header only.
function setSessionCookie(req: Request, res: Response, token: string): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: Request, res: Response): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function pruneExpiredSessions(): void {
  const now = Date.now();
  for (const [tok, rec] of activeSessions.entries()) {
    if (rec.expiresAt <= now) {
      activeSessions.delete(tok);
    }
  }
}

function issueSession(): { token: string; expiresAt: number; role: AppRole } {
  pruneExpiredSessions();
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  activeSessions.set(token, { createdAt: now, expiresAt, role: 'admin' });
  return { token, expiresAt, role: 'admin' };
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+([a-f0-9]{32,128})$/i.exec(header.trim());
  return match?.[1] || null;
}

function hasValidOriginOrCustomHeader(req: Request): boolean {
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;
  const originHeader = req.headers.origin;
  if (!originHeader || typeof originHeader !== 'string') return false;
  try {
    const originHost = new URL(originHeader).host.toLowerCase();
    const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    return Boolean(expectedHost && originHost === expectedHost);
  } catch {
    return false;
  }
}

function resolveSessionToken(
  req: Request,
  bearerOnly = false
): { token: string; source: 'bearer' | 'cookie'; role: AppRole } | null {
  pruneExpiredSessions();
  const bearer = extractBearerToken(req);
  if (bearer && activeSessions.has(bearer)) {
    return { token: bearer, source: 'bearer', role: activeSessions.get(bearer)!.role };
  }
  if (bearerOnly) return null;
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken && activeSessions.has(cookieToken)) {
    return { token: cookieToken, source: 'cookie', role: activeSessions.get(cookieToken)!.role };
  }
  return null;
}

function getClientKey(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.ip || 'unknown';
}

function checkRateLimit(clientKey: string): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const now = Date.now();
  const bucket = failedLoginAttempts.get(clientKey);
  if (!bucket || bucket.resetAt <= now) {
    return { allowed: true };
  }
  if (bucket.count >= MAX_FAILED_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }
  return { allowed: true };
}

function recordFailedAttempt(clientKey: string): void {
  const now = Date.now();
  const existing = failedLoginAttempts.get(clientKey);
  if (!existing || existing.resetAt <= now) {
    failedLoginAttempts.set(clientKey, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    existing.count += 1;
  }
}

function clearFailedAttempts(clientKey: string): void {
  failedLoginAttempts.delete(clientKey);
}

const PUBLIC_API_PREFIXES = ['/api/health', '/api/auth/', '/api/sample/'];

export function requireAppAuth(req: Request, res: Response, next: NextFunction): void {
  const reqPath = req.path || '';
  if (!reqPath.startsWith('/api/')) {
    next();
    return;
  }
  if (PUBLIC_API_PREFIXES.some((prefix) => reqPath === prefix || reqPath.startsWith(prefix))) {
    next();
    return;
  }

  const resolved = resolveSessionToken(req, false);
  if (!resolved) {
    res.status(401).json({ error: 'App is locked. Please unlock with your password.', locked: true });
    return;
  }

  const method = req.method.toUpperCase();
  const isMutation = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  if (resolved.source === 'cookie' && isMutation && !hasValidOriginOrCustomHeader(req)) {
    res.status(403).json({ error: 'Cross-site request blocked.' });
    return;
  }

  req.appRole = 'admin';
  next();
}

export function registerAuthRoutes(app: Express): void {
  // Always remove legacy v1 lock file on startup so old passcodes cannot linger
  try {
    if (fs.existsSync(LOCK_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(LOCK_CONFIG_PATH, 'utf8')) as { version?: number };
      if (parsed.version !== LOCK_CONFIG_VERSION) {
        fs.rmSync(LOCK_CONFIG_PATH, { force: true });
      }
    }
  } catch {
    // Ignore cleanup errors
  }

  // Always check Bearer header ONLY so every new visit / page refresh requires entering the password again
  app.get('/api/auth/status', (req, res) => {
    const mode = getLockMode();
    const resolved = resolveSessionToken(req, true);
    const unlocked = Boolean(resolved);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      locked: !unlocked,
      unlocked,
      mode,
      role: resolved?.role || null,
      needsSetup: false,
      managedByEnv: mode === 'env',
    });
  });

  // Unlock with the sole active password
  app.post('/api/auth/login', (req, res) => {
    const mode = getLockMode();
    const clientKey = getClientKey(req);
    const limit = checkRateLimit(clientKey);
    if (!limit.allowed) {
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${limit.retryAfterSec}s.`,
      });
    }

    const rawPasscode = (req.body as { passcode?: unknown })?.passcode;
    if (typeof rawPasscode !== 'string' || rawPasscode.trim().length === 0) {
      return res.status(400).json({ error: 'Please enter your password.' });
    }

    const candidate = rawPasscode.trim();
    const ok = verifySubmittedPasscode(candidate);
    if (!ok) {
      recordFailedAttempt(clientKey);
      return res.status(401).json({ error: 'Incorrect password. Please try again.' });
    }

    clearFailedAttempts(clientKey);
    const { token, expiresAt, role } = issueSession();
    setSessionCookie(req, res, token);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      unlocked: true,
      locked: false,
      mode,
      role,
      token,
      expiresAt,
    });
  });

  // Setup disabled because primary lock is active
  app.post('/api/auth/setup', (_req, res) => {
    return res.status(409).json({
      error: 'Lock password is already active. Please unlock with your password.',
    });
  });

  // Lock immediately (revoke session token & clear cookie)
  app.post('/api/auth/logout', (req, res) => {
    const resolved = resolveSessionToken(req, false);
    if (resolved) activeSessions.delete(resolved.token);
    const bearer = extractBearerToken(req);
    if (bearer) activeSessions.delete(bearer);
    clearSessionCookie(req, res);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ locked: true, unlocked: false });
  });

  // Change password (requires current password)
  app.post('/api/auth/change-passcode', (req, res) => {
    const resolved = resolveSessionToken(req, false);
    if (!resolved) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (resolved.source === 'cookie' && !hasValidOriginOrCustomHeader(req)) {
      return res.status(403).json({ error: 'Cross-site request blocked.' });
    }
    if (getLockMode() === 'env') {
      return res.status(409).json({
        error: 'Password is controlled by APP_LOCK_PASSCODE in Settings -> Secrets.',
      });
    }

    const body = req.body as { currentPasscode?: unknown; newPasscode?: unknown };
    const current = typeof body?.currentPasscode === 'string' ? body.currentPasscode.trim() : '';
    if (!current || !verifySubmittedPasscode(current)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    const validated = validatePasscodeFormat(body?.newPasscode);
    if (!validated.ok) {
      return res.status(400).json({ error: validated.error });
    }

    try {
      writeStoredConfigAtomic(validated.value);
      activeSessions.clear();
      const { token, expiresAt, role } = issueSession();
      setSessionCookie(req, res, token);
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ ok: true, token, expiresAt, role });
    } catch (err) {
      console.error('[auth/change-passcode] failed:', err instanceof Error ? err.message : err);
      return res.status(500).json({ error: 'Failed to update password.' });
    }
  });

  // Legacy creator passcode endpoint removed
  app.post('/api/auth/change-creator-passcode', (_req, res) => {
    return res.status(410).json({ error: 'Secondary creator passcode has been removed.' });
  });
}
