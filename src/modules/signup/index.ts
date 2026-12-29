// Self sign-up (SaaS): `POST /signup/complete` creates a new company and its owner for a freshly signed-up login.
//
// Production: the browser signs the user up in Cognito (email + password), Cognito emails a code, the user confirms
// it and signs in, then calls this endpoint with the Cognito id token. Local development uses `POST /dev/signup`
// for the login part. In both cases this endpoint only trusts the verified token: the login (subject) and, in
// production, the email come from the token, never from the request body.
//
// One transaction creates the company (through fleet_create_organization, which also assigns the next sequential
// company code such as XYZ-0001), the owner's hidden role, the apps, the main branch and the owner user. A new company
// has no departments: the owner adds them (POST /departments). If anything fails nothing is left behind and the sign-up
// can be retried.
import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AuthRuntime } from '../../auth/index.js';
import { ACTION_CODES } from '../../auth/principal.js';
import { withTransaction, type TxClient } from '../../db/tx.js';
import { AppError } from '../../errors.js';
import { recordAudit } from '../shared/audit.js';
import { pgError } from '../shared/http.js';
import { isTimeZone } from '../shared/companyDate.js';
import {
  COMPANY_ACTIVE_APPS, COMPANY_DEFAULTS, COMPANY_GATING_RULES, OWNER_ROLE_CODE, OWNER_ROLE_NAME,
} from './defaults.js';

const required = (max: number) => z.string().trim().min(1, 'required').max(max);

/** Every company profile field is mandatory at sign-up (they are printed on quotations and hire agreements). */
export const signupSchema = z
  .object({
    displayName: required(200),
    /** Only used in local development (the dev token carries no email); production uses the token's email. */
    email: z.email().max(254).optional(),
    company: z
      .object({
        name: required(200),
        tradeLicense: required(100),
        taxRegistrationNo: required(100),
        address: required(500),
        city: required(100),
        countryCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'invalid'),
        phone: required(50),
        email: z.email().max(254),
        /** IANA zone such as Asia/Dubai; the company's business dates follow it. Defaults to Asia/Dubai. */
        timezone: z.string().trim().min(1).max(64).refine(isTimeZone, 'invalid timezone').optional(),
      })
      .strict(),
  })
  .strict();

export type SignupInput = z.infer<typeof signupSchema>;

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  return /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
}

interface CreatedCompany {
  organization: { id: string; code: string; name: string };
  user: { id: string; displayName: string; email: string };
}

async function createCompany(
  tx: TxClient, orgId: string, input: SignupInput,
  owner: { subject: string; email: string; provider: string; userId: string }, correlationId: string,
): Promise<CreatedCompany> {
  const c = input.company;
  const created = await tx.query<{ code: string }>(
    'SELECT fleet_create_organization($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb) AS code',
    [
      orgId, c.name, c.tradeLicense, c.taxRegistrationNo, c.address, c.city, c.countryCode, c.phone, c.email.toLowerCase(),
      c.timezone ?? COMPANY_DEFAULTS.timezone, COMPANY_DEFAULTS.currencyCode, COMPANY_DEFAULTS.vatRate, JSON.stringify(COMPANY_GATING_RULES),
    ],
  );
  const code = created.rows[0].code;
  // The owner's own role: every action, hidden from the departments list (roles.is_owner_role).
  const ownerRole = await tx.query<{ id: string }>(
    'INSERT INTO roles (org_id, code, name, permissions, app_codes, is_owner_role) VALUES ($1, $2, $3, $4, $5, true) RETURNING id',
    [orgId, OWNER_ROLE_CODE, OWNER_ROLE_NAME, [...ACTION_CODES], COMPANY_ACTIVE_APPS],
  );
  const ownerRoleId = ownerRole.rows[0].id;
  const branch = await tx.query<{ id: string }>(
    `INSERT INTO branches (org_id, code, name, country_code, city, address, phone, timezone)
     VALUES ($1, 'MAIN', $2, $3, $4, $5, $6, $7) RETURNING id`,
    [orgId, `${c.city} (main)`, c.countryCode, c.city, c.address, c.phone, c.timezone ?? COMPANY_DEFAULTS.timezone],
  );
  const user = await tx.query<{ id: string }>(
    `INSERT INTO users (id, org_id, role_id, branch_id, normalized_email, display_name, auth_provider, auth_subject, is_owner,
                        all_branches, avatar_color)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true, '#2563eb') RETURNING id`,
    [owner.userId, orgId, ownerRoleId, branch.rows[0].id, owner.email, input.displayName, owner.provider, owner.subject],
  );
  const userId = user.rows[0].id;
  await tx.query('INSERT INTO user_departments (org_id, user_id, role_id, created_by) VALUES ($1, $2, $3, $2)', [orgId, userId, ownerRoleId]);
  for (const app of COMPANY_ACTIVE_APPS) {
    await tx.query(
      'INSERT INTO organization_apps (org_id, app_code, active, onboarded, created_by, updated_by) VALUES ($1, $2, true, true, $3, $3)',
      [orgId, app, userId],
    );
  }
  await recordAudit(tx, orgId, {
    actorUserId: userId,
    action: 'company.signed_up',
    entityType: 'organization',
    entityId: orgId,
    correlationId,
    after: { code, name: c.name, ownerEmail: owner.email, branchId: branch.rows[0].id },
  });
  return { organization: { id: orgId, code, name: c.name }, user: { id: userId, displayName: input.displayName, email: owner.email } };
}

/** Public routes for self sign-up. Mounted before the auth middleware: the user does not exist yet. */
export function signupRouter(auth: AuthRuntime): Router {
  const router = Router();

  router.post('/signup/complete', async (req: Request, res: Response) => {
    const token = bearerToken(req);
    if (!token) throw new AppError('UNAUTHENTICATED', 'Authentication required');
    const verified = await auth.tokenVerifier.verify(token);
    const input = signupSchema.parse(req.body ?? {});

    let email: string;
    if (auth.authMode === 'oidc') {
      // Only a login whose email the identity provider confirmed can create a company.
      if (!verified.email || !verified.emailVerified) {
        throw new AppError('FORBIDDEN', 'Verify your email address before creating the company', { email: 'not_verified' });
      }
      email = verified.email;
      if (input.email && input.email.trim().toLowerCase() !== email) {
        throw new AppError('VALIDATION_ERROR', 'The email does not match the signed-in account', { email: 'mismatch' });
      }
    } else {
      if (!input.email) throw new AppError('VALIDATION_ERROR', 'Request validation failed', { email: 'required' });
      email = input.email.trim().toLowerCase();
    }

    // Development logins are `dev-fixture:<userId>`: the user row must use that id (as the demo seed does).
    const devId = auth.authMode === 'development-fixture' ? /^dev-fixture:([0-9a-f-]{36})$/i.exec(verified.subject)?.[1] : undefined;
    if (auth.authMode === 'development-fixture' && !devId) throw new AppError('UNAUTHENTICATED', 'Authentication required');
    const owner = { subject: verified.subject, email, provider: auth.authMode, userId: devId?.toLowerCase() ?? randomUUID() };
    const attempt = async (): Promise<CreatedCompany> => {
      const orgId = randomUUID();
      return withTransaction(orgId, async (tx) => {
        const existing = await tx.query('SELECT 1 FROM identity_resolver($1)', [verified.subject]);
        if ((existing.rowCount ?? 0) > 0) {
          throw new AppError('DUPLICATE', 'This account already belongs to a company. Sign in instead.', { account: 'already_registered' });
        }
        return createCompany(tx, orgId, input, owner, req.correlationId);
      });
    };

    let created: CreatedCompany;
    try {
      created = await attempt();
    } catch (err) {
      const { code, constraint } = pgError(err);
      if (code !== '23505') throw err;
      if (constraint === 'uq_users_normalized_email') {
        throw new AppError('DUPLICATE', 'An account with this email already exists. Sign in instead.', { email: 'duplicate' });
      }
      if (constraint === 'uq_users_auth_subject') {
        throw new AppError('DUPLICATE', 'This account already belongs to a company. Sign in instead.', { account: 'already_registered' });
      }
      throw err;
    }
    res.status(201).json(created);
  });

  return router;
}
