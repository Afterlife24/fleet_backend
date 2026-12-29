// Development-only email/password store for the seeded demo users (development-fixture auth only).
// The file is written by `npm run db:seed:demo`, is gitignored, and holds scrypt hashes, never plain passwords.
// It is read lazily and re-read when it changes, so a reseed needs no server restart.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';

export const DEFAULT_DEV_CREDENTIALS_FILE = '.dev-credentials.json';

export interface DevCredential {
  email: string;
  userId: string;
  salt: string;
  hash: string;
}

export interface DevCredentialFile {
  users: DevCredential[];
}

const KEY_LEN = 32;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]+$/i;

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** scrypt hash of a password with a random (or given) hex salt. */
export function hashDevPassword(password: string, salt: string = randomBytes(16).toString('hex')): { salt: string; hash: string } {
  return { salt, hash: scryptSync(password, salt, KEY_LEN).toString('hex') };
}

function isCredential(v: unknown): v is DevCredential {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.email === 'string' && c.email.length > 0 &&
    typeof c.userId === 'string' && UUID_RE.test(c.userId) &&
    typeof c.salt === 'string' && HEX_RE.test(c.salt) &&
    typeof c.hash === 'string' && HEX_RE.test(c.hash) && c.hash.length === KEY_LEN * 2
  );
}

export interface DevCredentialStore {
  /** The user id for a matching email and password; undefined otherwise. */
  verify(email: string, password: string): string | undefined;
  /** True when the user id has a credential (a demo user that may hold a dev token). */
  hasUser(userId: string): boolean;
}

/** A missing, unreadable or malformed file behaves as an empty store (nobody can sign in with a password). */
export function createDevCredentialStore(file: string | undefined): DevCredentialStore {
  let cache: { mtimeMs: number; size: number; ino: number; list: DevCredential[] } | null = null;
  const load = (): DevCredential[] => {
    if (!file) return [];
    try {
      const st = statSync(file);
      // Every write renames a new file into place, so the inode changes even when size and mtime do not.
      if (cache && cache.mtimeMs === st.mtimeMs && cache.size === st.size && cache.ino === st.ino) return cache.list;
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<DevCredentialFile>;
      const list = Array.isArray(raw.users) ? raw.users.filter(isCredential) : [];
      cache = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, list };
      return list;
    } catch {
      cache = null;
      return [];
    }
  };
  return {
    verify(email, password) {
      const wanted = normalizeEmail(email);
      const entry = load().find((c) => normalizeEmail(c.email) === wanted);
      // Hash even when the email is unknown so the response time does not reveal which emails exist.
      const { hash } = hashDevPassword(password, entry?.salt ?? '00');
      if (!entry) return undefined;
      const a = Buffer.from(hash, 'hex');
      const b = Buffer.from(entry.hash, 'hex');
      return a.length === b.length && timingSafeEqual(a, b) ? entry.userId.toLowerCase() : undefined;
    },
    hasUser(userId) {
      const id = userId.toLowerCase();
      return load().some((c) => c.userId.toLowerCase() === id);
    },
  };
}

export const DEFAULT_DEV_SECRET_FILE = '.dev-auth-secret';

/**
 * Development only: the dev-fixture signing key, kept in a gitignored local file so tokens and the login cookie
 * survive a server restart (tsx watch restarts on every code change). Created with 32 random bytes on first use.
 */
export function loadOrCreateDevSecret(file: string = DEFAULT_DEV_SECRET_FILE): Uint8Array {
  try {
    const hex = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) return Uint8Array.from(Buffer.from(hex, 'hex'));
  } catch {
    // missing or unreadable: create a new one below
  }
  const secret = randomBytes(32);
  writeFileSync(file, `${secret.toString('hex')}\n`, { mode: 0o600 });
  return Uint8Array.from(secret);
}

/**
 * Development only: adds a demo login to the credentials file (scrypt hash, never the password). Used by
 * `POST /dev/signup` so self sign-up can be tried locally without Cognito. Throws when the email is taken.
 * Written to a temp file and renamed so a reader never sees half a file.
 */
export function addDevCredential(file: string, email: string, userId: string, password: string): void {
  const current = readCredentials(file);
  const wanted = normalizeEmail(email);
  if (current.some((c) => normalizeEmail(c.email) === wanted)) throw new Error('email_taken');
  writeCredentials(file, [...current, { email: wanted, userId, ...hashDevPassword(password) }]);
}

function readCredentials(file: string): DevCredential[] {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<DevCredentialFile>;
    return Array.isArray(raw.users) ? raw.users.filter(isCredential) : [];
  } catch {
    return [];
  }
}

/** Written to a temp file and renamed so a reader never sees half a file. */
function writeCredentials(file: string, users: DevCredential[]): void {
  const next: DevCredentialFile = { users };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Development only: sets the password of the login with this user id (the old password stops working). When the user
 * has no login yet (for example the DEV_AUTH_USER_ID fixture user) one is added with `email`. Throws `email_taken`
 * when another login already uses the email.
 */
export function setDevCredentialPassword(file: string, userId: string, email: string, password: string): void {
  const current = readCredentials(file);
  const id = userId.toLowerCase();
  const wanted = normalizeEmail(email);
  if (current.some((c) => c.userId.toLowerCase() !== id && normalizeEmail(c.email) === wanted)) throw new Error('email_taken');
  const entry: DevCredential = { email: wanted, userId: id, ...hashDevPassword(password) };
  const exists = current.some((c) => c.userId.toLowerCase() === id);
  writeCredentials(file, exists ? current.map((c) => (c.userId.toLowerCase() === id ? entry : c)) : [...current, entry]);
}

/** Development only: removes the login with this user id (undoes `addDevCredential` when the user row was not created). */
export function removeDevCredential(file: string, userId: string): void {
  const current = readCredentials(file);
  const id = userId.toLowerCase();
  const next = current.filter((c) => c.userId.toLowerCase() !== id);
  if (next.length !== current.length) writeCredentials(file, next);
}
