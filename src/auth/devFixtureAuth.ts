import { randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { SignJWT } from 'jose';
import { z } from 'zod';
import type pg from 'pg';
import { ConfigError, isLoopbackHost, type ServerConfig } from '../config.js';
import { AppError } from '../errors.js';
import { resolvePrincipal } from './middleware.js';
import { addDevCredential, createDevCredentialStore, normalizeEmail } from './devCredentials.js';
import { passwordSchema } from './passwordPolicy.js';

const devSignupSchema = z.object({ email: z.email().max(254), password: passwordSchema }).strict();
import { createJoseVerifier, type TokenVerifier } from './oidcAdapter.js';

export const DEV_ISSUER = 'fleet-dev-fixture';
export const DEV_AUDIENCE = 'fleet-dev-fixture';
export const DEV_TOKEN_TTL_SECONDS = 15 * 60;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The provider subject the seeded fixture user must have in `users.auth_subject`. */
export function devFixtureSubject(userId: string): string {
  return `dev-fixture:${userId}`;
}

/** Safe issue codes (no values) for a development-fixture configuration that breaks the gate; empty = allowed. */
export function devFixtureGateIssues(
  config: Pick<ServerConfig, 'nodeEnv' | 'host' | 'auth'>,
): string[] {
  const issues: string[] = [];
  if (config.nodeEnv !== 'development' && config.nodeEnv !== 'test') issues.push('NODE_ENV: dev_auth_requires_development_or_test');
  if (!config.auth.allowDevAuth) issues.push('ALLOW_DEV_AUTH: must_be_true');
  if (!isLoopbackHost(config.host)) issues.push('HOST: dev_auth_requires_loopback');
  if (!config.auth.devAuthUserId || !UUID_RE.test(config.auth.devAuthUserId)) {
    issues.push('DEV_AUTH_USER_ID: must_be_uuid');
  }
  return issues;
}

/** True only for AUTH_MODE=development-fixture under the full three-condition gate. */
export function isDevFixtureActive(config: Pick<ServerConfig, 'nodeEnv' | 'host' | 'auth'>): boolean {
  return config.auth.mode === 'development-fixture' && devFixtureGateIssues(config).length === 0;
}

export const DEV_LOGIN_COOKIE = 'fleet_dev_login';
const DEV_LOGIN_AUDIENCE = 'fleet-dev-login';
const DEV_LOGIN_TTL_SECONDS = 8 * 60 * 60;
const COOKIE_PATH = '/api/v1/dev';

export interface DevFixture {
  verifier: TokenVerifier;
  userId: string;
  /** True for the fixture user and for demo users listed in the dev credentials file. */
  allowUserId: (userId: string) => boolean;
  /** Mounted before the auth middleware: `POST /dev/session` and `POST /dev/session/logout`. */
  router: Router;
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

function setLoginCookie(res: Response, value: string, maxAgeSeconds: number): void {
  res.append('Set-Cookie', `${DEV_LOGIN_COOKIE}=${value}; Path=${COOKIE_PATH}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}`);
}

/**
 * Dev fixture authentication. Throws ConfigError when the gate fails, so the server never starts in that state.
 * Tokens are HS256, signed with a per-process random secret and verified by the same jose path as OIDC tokens.
 *
 * `POST /dev/session` picks the user in this order:
 * 1. `{ email, password }` in the body: a demo user from the dev credentials file (scrypt hashes). Sets an
 *    HttpOnly, SameSite=Strict login cookie so a page reload keeps the same user.
 * 2. The login cookie from an earlier password sign-in (invalid or expired => 401 and the cookie is cleared).
 * 3. Otherwise the DEV_AUTH_USER_ID fixture user. Role, organization and user id are never taken from the request.
 */
export function createDevFixture(
  config: Pick<ServerConfig, 'nodeEnv' | 'host' | 'auth'>,
  pool: pg.Pool,
  secret: Uint8Array = randomBytes(32),
): DevFixture {
  const issues = devFixtureGateIssues(config);
  if (issues.length > 0) throw new ConfigError(issues);
  const userId = config.auth.devAuthUserId as string;
  const fixtureSubject = devFixtureSubject(userId);
  const credentials = createDevCredentialStore(config.auth.devCredentialsFile);
  const allowUserId = (id: string): boolean => id === userId || credentials.hasUser(id);

  const verifier = createJoseVerifier({
    key: secret,
    issuer: DEV_ISSUER,
    audience: DEV_AUDIENCE,
    algorithms: ['HS256'],
  });
  const loginVerifier = createJoseVerifier({
    key: secret,
    issuer: DEV_ISSUER,
    audience: DEV_LOGIN_AUDIENCE,
    algorithms: ['HS256'],
  });

  const sign = (subject: string, audience: string, expiresAt: number): Promise<string> =>
    new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(subject)
      .setIssuer(DEV_ISSUER)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(expiresAt)
      .sign(secret);

  const router = Router();
  router.post('/dev/session', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email : undefined;
    const password = typeof body.password === 'string' ? body.password : undefined;
    const now = Math.floor(Date.now() / 1000);
    let subject = fixtureSubject;
    let fromPassword = false;
    if (email && password) {
      const id = credentials.verify(email, password);
      if (!id) throw new AppError('UNAUTHENTICATED', 'Invalid email or password');
      subject = devFixtureSubject(id);
      fromPassword = true;
    } else {
      const cookie = readCookie(req, DEV_LOGIN_COOKIE);
      if (cookie) {
        try {
          subject = (await loginVerifier.verify(cookie)).subject;
        } catch {
          setLoginCookie(res, '', 0);
          throw new AppError('UNAUTHENTICATED', 'Sign in again');
        }
      }
    }
    const principal = await resolvePrincipal(pool, subject, 'development-fixture');
    if (!principal || !allowUserId(principal.userId)) {
      if (subject !== fixtureSubject) setLoginCookie(res, '', 0);
      throw new AppError('UNAUTHENTICATED', 'Development fixture user is not available');
    }
    if (fromPassword) setLoginCookie(res, await sign(subject, DEV_LOGIN_AUDIENCE, now + DEV_LOGIN_TTL_SECONDS), DEV_LOGIN_TTL_SECONDS);
    const expiresAt = now + DEV_TOKEN_TTL_SECONDS;
    const token = await sign(subject, DEV_AUDIENCE, expiresAt);
    res.status(200).json({
      token,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      user: { id: principal.userId, displayName: principal.displayName, authMode: 'development-fixture' },
    });
  });
  // Local self sign-up (development only): creates a demo login and returns a dev token for it, which the
  // sign-up page sends to POST /signup/complete to create the company. Mirrors Cognito SignUp in production.
  router.post('/dev/signup', async (req: Request, res: Response) => {
    const input = devSignupSchema.parse(req.body ?? {});
    const file = config.auth.devCredentialsFile;
    if (!file) throw new AppError('SERVICE_UNAVAILABLE', 'Local sign-up is not configured');
    // Same email and password as an earlier, unfinished sign-up: resume it (Cognito behaves the same way).
    let newUserId = credentials.verify(input.email, input.password);
    if (!newUserId) {
      newUserId = randomUUID();
      try {
        addDevCredential(file, input.email, newUserId, input.password);
      } catch {
        throw new AppError('DUPLICATE', 'An account with this email already exists', { email: 'duplicate' });
      }
    }
    const expiresAt = Math.floor(Date.now() / 1000) + DEV_TOKEN_TTL_SECONDS;
    res.status(201).json({ token: await sign(devFixtureSubject(newUserId), DEV_AUDIENCE, expiresAt), email: normalizeEmail(input.email) });
  });

  router.post('/dev/session/logout', (_req: Request, res: Response) => {
    setLoginCookie(res, '', 0);
    res.status(204).end();
  });

  return { verifier, userId, allowUserId, router };
}
