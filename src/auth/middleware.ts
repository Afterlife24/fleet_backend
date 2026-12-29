import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type pg from 'pg';
import { withTransactionOn } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { TokenVerifier } from './oidcAdapter.js';
import { APP_CODES } from '../constants/appCatalog.js';
import { unionActions, type Principal } from './principal.js';
import type { AuthMode } from './types.js';

declare module 'express-serve-static-core' {
  interface Request {
    principal?: Principal;
  }
}

interface IdentityRow {
  user_id: string;
  org_id: string;
  role_code: string;
  branch_id: string | null;
  all_branches: boolean;
}

interface ProfileRow {
  display_name: string;
  status: string;
  org_name: string;
  org_code: string;
  email: string;
  is_owner: boolean;
  must_change_password: boolean;
}

interface DepartmentRow {
  id: string;
  code: string;
  permissions: string[];
  app_codes: string[];
  is_primary: boolean;
}

/**
 * Resolves a provider subject to a Principal. The identity resolver runs without Tenant_Context and returns
 * only the one matching ACTIVE user; company, departments and branch scope all come from the database.
 * Permissions and apps are the union over the user's departments (user_departments plus the primary users.role_id);
 * the company owner has every action and app. Resolves to undefined when no active user matches.
 */
export async function resolvePrincipal(
  pool: pg.Pool,
  subject: string,
  authMode: AuthMode,
): Promise<Principal | undefined> {
  const identity = (
    await pool.query<IdentityRow>(
      'SELECT user_id, org_id, role_code, branch_id, all_branches FROM identity_resolver($1)',
      [subject],
    )
  ).rows[0];
  if (!identity) return undefined;
  const loaded = await withTransactionOn(pool, identity.org_id, async (tx) => {
    const profile = await tx.query<ProfileRow>(
      `SELECT u.display_name, u.status, o.name AS org_name, u.org_code, u.normalized_email AS email, u.is_owner,
              u.must_change_password
         FROM users u
         JOIN organizations o ON o.id = u.org_id
        WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [identity.user_id],
    );
    const departments = await tx.query<DepartmentRow>(
      `SELECT r.id, r.code, r.permissions, r.app_codes, r.id = u.role_id AS is_primary
         FROM users u
         JOIN roles r ON r.org_id = u.org_id
                     AND (r.id = u.role_id OR r.id IN (SELECT d.role_id FROM user_departments d WHERE d.user_id = u.id))
        WHERE u.id = $1
        ORDER BY (r.id = u.role_id) DESC, r.name, r.id`,
      [identity.user_id],
    );
    return { profile: profile.rows[0], departments: departments.rows };
  });
  const profile = loaded.profile;
  if (!profile || profile.status !== 'ACTIVE') return undefined;
  const departments = loaded.departments;
  const appCodes = profile.is_owner
    ? [...APP_CODES]
    : APP_CODES.filter((code) => departments.some((d) => d.app_codes.includes(code)));
  return {
    userId: identity.user_id,
    displayName: profile.display_name,
    orgId: identity.org_id,
    orgName: profile.org_name,
    orgCode: profile.org_code,
    email: profile.email,
    isOwner: profile.is_owner,
    mustChangePassword: profile.must_change_password,
    appCodes,
    departmentIds: departments.map((d) => d.id),
    roleCode: identity.role_code,
    branchId: identity.branch_id,
    allBranches: identity.all_branches,
    permissions: unionActions(departments, profile.is_owner),
    authMode,
  };
}

export interface AuthMiddlewareDeps {
  verifier: TokenVerifier;
  pool: pg.Pool;
  authMode: AuthMode;
  /** Dev fixture only: which user ids may authenticate (the fixture user and the credentialed demo users). */
  allowUserId?: (userId: string) => boolean;
}

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

/**
 * Attaches `req.principal`. The Tenant_Context comes from the Principal only; organization
 * values in headers, query or body are never consulted.
 */
export function authMiddleware(deps: AuthMiddlewareDeps): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const token = bearerToken(req);
    if (!token) throw new AppError('UNAUTHENTICATED', 'Authentication required');
    const { subject } = await deps.verifier.verify(token);
    const principal = await resolvePrincipal(deps.pool, subject, deps.authMode);
    if (!principal || (deps.allowUserId !== undefined && !deps.allowUserId(principal.userId))) {
      throw new AppError('UNAUTHENTICATED', 'Authentication required');
    }
    req.principal = principal;
    next();
  };
}

/** Fail-closed stand-in used when no authentication is configured. */
export const rejectAllMiddleware: RequestHandler = () => {
  throw new AppError('UNAUTHENTICATED', 'Authentication required');
};

export function requirePrincipal(req: Request): Principal {
  if (!req.principal) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  return req.principal;
}

/** Requests allowed while the user still has a temporary password (see `passwordChangeGate`). */
const ALLOWED_WITH_TEMPORARY_PASSWORD: ReadonlyArray<readonly [string, string]> = [
  ['GET', '/session'],
  ['POST', '/session/company-check'],
  ['POST', '/me/password'],
];

/**
 * After the auth middleware: a user whose password is temporary (must_change_password) may only read the session,
 * check the company code and set a new password; every other request is 403 PASSWORD_CHANGE_REQUIRED.
 */
export const passwordChangeGate: RequestHandler = (req, _res, next) => {
  const p = requirePrincipal(req);
  if (p.mustChangePassword) {
    const path = req.path.replace(/\/+$/, '') || '/';
    if (!ALLOWED_WITH_TEMPORARY_PASSWORD.some(([m, pth]) => m === req.method && pth === path)) {
      throw new AppError('PASSWORD_CHANGE_REQUIRED', 'Set a new password before you continue', { password: 'change_required' });
    }
  }
  next();
};
