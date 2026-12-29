import { Router, type RequestHandler } from 'express';
import type { JWTVerifyGetKey } from 'jose';
import type pg from 'pg';
import { z } from 'zod';
import type { ServerConfig } from '../config.js';
import { withTransaction } from '../db/tx.js';
import { AppError } from '../errors.js';
import { recordAudit } from '../modules/shared/audit.js';
import { DEFAULT_DEV_CREDENTIALS_FILE, loadOrCreateDevSecret } from './devCredentials.js';
import { createDevFixture } from './devFixtureAuth.js';
import { createCognitoLoginAdmin, createDevLoginAdmin, type LoginAdmin } from './loginAdmin.js';
import { authMiddleware, requirePrincipal } from './middleware.js';
import { createOidcVerifier, type TokenVerifier } from './oidcAdapter.js';
import { passwordSchema } from './passwordPolicy.js';
import type { AuthMode } from './types.js';

export interface AuthRuntime {
  authMode: AuthMode;
  /** Public routes (only `POST /dev/session` in development-fixture mode). */
  publicRouter: Router;
  /** Verifies the credential and attaches `req.principal`. */
  middleware: RequestHandler;
  /**
   * Verifies a token without requiring a user record. Only for self sign-up, where the user does not exist yet.
   */
  tokenVerifier: TokenVerifier;
  /**
   * Creates member logins and sets passwords: the dev credentials file in development-fixture mode, Amazon Cognito in
   * oidc mode (undefined when no user pool id is configured: adding members and password changes answer 503).
   */
  loginAdmin?: LoginAdmin;
}

export interface AuthRuntimeOptions {
  /** Test hook: replaces the remote JWKS in oidc mode. */
  oidcKeyResolver?: JWTVerifyGetKey;
  /** Test hook: fixed dev-fixture signing secret. */
  devSecret?: Uint8Array;
  /** Test hook: replaces the login admin (e.g. the dev credentials file in an oidc-mode test). */
  loginAdmin?: LoginAdmin;
}

/** Builds the auth pieces for the configured AUTH_MODE. Throws ConfigError when dev-fixture's gate fails. */
export function createAuthRuntime(
  config: Pick<ServerConfig, 'nodeEnv' | 'host' | 'auth'>,
  pool: pg.Pool,
  options: AuthRuntimeOptions = {},
): AuthRuntime {
  if (config.auth.mode === 'development-fixture') {
    const fixture = createDevFixture(config, pool, options.devSecret ?? loadOrCreateDevSecret());
    return {
      authMode: 'development-fixture',
      publicRouter: fixture.router,
      tokenVerifier: fixture.verifier,
      loginAdmin: options.loginAdmin ?? createDevLoginAdmin(config.auth.devCredentialsFile ?? DEFAULT_DEV_CREDENTIALS_FILE),
      middleware: authMiddleware({
        verifier: fixture.verifier,
        pool,
        authMode: 'development-fixture',
        allowUserId: fixture.allowUserId,
      }),
    };
  }
  const oidc = config.auth.oidc;
  if (!oidc) throw new Error('OIDC settings are required when AUTH_MODE is oidc');
  const verifier = createOidcVerifier(oidc, options.oidcKeyResolver);
  return {
    authMode: 'oidc',
    publicRouter: Router(),
    tokenVerifier: verifier,
    loginAdmin: options.loginAdmin ?? (config.auth.cognitoUserPoolId ? createCognitoLoginAdmin(config.auth.cognitoUserPoolId) : undefined),
    middleware: authMiddleware({ verifier, pool, authMode: 'oidc' }),
  };
}

const companyCheckSchema = z.object({ companyCode: z.string().trim().min(1).max(40) }).strict();
const passwordChangeSchema = z.object({ newPassword: passwordSchema }).strict();

/** Same comparison everywhere: trimmed, case-insensitive. */
export function sameCompanyCode(a: string, b: string): boolean {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

/**
 * Signed-in user's own routes (mounted after the auth middleware, before the temporary-password gate):
 * - `GET /session`: identity, company (with its code), role, permissions, apps, branch scope, mustChangePassword.
 * - `POST /session/company-check`: the browser checks the company code the user typed at sign-in.
 * - `POST /me/password`: sets the user's own permanent password and clears must_change_password.
 */
export function sessionRouter(deps: { loginAdmin?: LoginAdmin } = {}): Router {
  const router = Router();
  router.get('/session', (req, res) => {
    const p = requirePrincipal(req);
    res.status(200).json({
      user: { id: p.userId, displayName: p.displayName, email: p.email ?? null, isOwner: p.isOwner ?? false },
      role: { code: p.roleCode },
      permissions: p.permissions,
      apps: p.appCodes ?? [],
      departmentIds: p.departmentIds ?? [],
      organization: { id: p.orgId, name: p.orgName, code: p.orgCode ?? null },
      branchScope: { allBranches: p.allBranches, branchId: p.allBranches ? null : p.branchId },
      mustChangePassword: p.mustChangePassword ?? false,
      authMode: p.authMode,
    });
  });
  router.post('/session/company-check', (req, res) => {
    const p = requirePrincipal(req);
    const { companyCode } = companyCheckSchema.parse(req.body ?? {});
    if (!p.orgCode || !sameCompanyCode(companyCode, p.orgCode)) {
      throw new AppError('FORBIDDEN', `This account does not belong to company ${companyCode.trim().toUpperCase()}`, {
        companyCode: 'mismatch',
      });
    }
    res.status(200).json({ ok: true, orgCode: p.orgCode, orgName: p.orgName });
  });
  router.post('/me/password', async (req, res) => {
    const p = requirePrincipal(req);
    const { newPassword } = passwordChangeSchema.parse(req.body ?? {});
    if (!deps.loginAdmin) throw new AppError('SERVICE_UNAVAILABLE', 'Password changes are not configured on this server');
    const admin = deps.loginAdmin;
    await withTransaction(p.orgId, async (tx) => {
      const user = (await tx.query<{ normalized_email: string; auth_subject: string; must_change_password: boolean }>(
        'SELECT normalized_email, auth_subject, must_change_password FROM users WHERE id = $1 FOR UPDATE', [p.userId],
      )).rows[0];
      if (!user) throw new AppError('UNAUTHENTICATED', 'Authentication required');
      await admin.setPassword({ userId: p.userId, email: user.normalized_email, subject: user.auth_subject }, newPassword);
      await tx.query(
        `UPDATE users SET must_change_password = false, updated_at = now(), updated_by = $1, row_version = row_version + 1
          WHERE id = $1`,
        [p.userId],
      );
      await recordAudit(tx, p.orgId, {
        actorUserId: p.userId,
        action: 'user.password_changed',
        entityType: 'user',
        entityId: p.userId,
        correlationId: req.correlationId,
        after: { wasTemporary: user.must_change_password },
      });
    });
    res.status(200).json({ ok: true, mustChangePassword: false });
  });
  return router;
}
