import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { LoginAdmin } from '../../auth/loginAdmin.js';
import { generateTemporaryPassword } from '../../auth/passwordPolicy.js';
import { ACTION_CODES, isActionCode, type Principal } from '../../auth/principal.js';
import { APP_CODES, isAppCode } from '../../constants/appCatalog.js';
import { withTransaction, type TxClient } from '../../db/tx.js';
import { AppError } from '../../errors.js';
import { assertDepartments } from '../departments/index.js';
import { recordAudit } from '../shared/audit.js';
import {
  likePattern, mapUniqueViolation, parseQuery, principalWith, requireAction, setVersionHeader, uuidParam,
  type Page,
} from '../shared/http.js';
import { getIdempotency, idempotencyMiddleware, peekIdempotent, runIdempotent } from '../shared/idempotency.js';
import { inviteEmail } from '../shared/emailTemplates.js';
import { sendMail, type MailResult } from '../shared/mailer.js';
import { parsePagination, parseSort } from '../shared/pagination.js';
import { parseIfMatch, versionedUpdate } from '../shared/rowVersion.js';
// ---------------------------------------------------------------- roles

/** Permission codes the server allows on a role (Requirement 9.5). */
export const PERMISSION_CODES: readonly string[] = ACTION_CODES;

/** Keeps only codes in the allowlist, de-duplicated, in input order. */
export function allowlisted(codes: readonly string[], isAllowed: (code: string) => boolean): string[] {
  return [...new Set(codes.filter(isAllowed))];
}

/**
 * Validates role permission and app codes against the server allowlists.
 * Unknown codes -> 422 with a field error per offending code.
 */
export function validateRoleCodes(input: { permissions: readonly string[]; appCodes: readonly string[] }): void {
  const errors: Record<string, string> = {};
  for (const c of input.permissions) if (!isActionCode(c)) errors[`permissions.${c}`] = 'unknown_code';
  for (const c of input.appCodes) if (!isAppCode(c)) errors[`appCodes.${c}`] = 'unknown_code';
  if (Object.keys(errors).length > 0) {
    throw new AppError('VALIDATION_ERROR', 'Unknown permission or app codes', errors);
  }
}

export { APP_CODES };

interface RoleRow {
  id: string;
  code: string;
  name: string;
  permissions: string[];
  app_codes: string[];
  active: boolean;
  row_version: string;
}

export interface RoleDto {
  id: string;
  code: string;
  name: string;
  permissions: string[];
  appCodes: string[];
  active: boolean;
  rowVersion: number;
}

function roleToDto(r: RoleRow): RoleDto {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    // Stored values outside the allowlists are never exposed.
    permissions: allowlisted(r.permissions, isActionCode),
    appCodes: allowlisted(r.app_codes, isAppCode),
    active: r.active,
    rowVersion: Number(r.row_version),
  };
}

// ---------------------------------------------------------------- users
export const USER_STATUSES = ['ACTIVE', 'INACTIVE', 'SUSPENDED'] as const;
type UserStatus = (typeof USER_STATUSES)[number];
interface UserRow {
  id: string;
  role_id: string;
  role_code: string;
  branch_id: string | null;
  normalized_email: string;
  display_name: string;
  phone: string | null;
  is_owner: boolean;
  all_branches: boolean;
  status: UserStatus;
  avatar_color: string | null;
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
  row_version: string;
  org_code: string;
  must_change_password: boolean;
  auth_subject: string;
  departments: { id: string; name: string }[];
}
export interface UserDto {
  id: string;
  email: string;
  displayName: string;
  phone: string | null;
  /** Primary department (users.role_id); for the owner, the hidden owner role. */
  roleId: string;
  roleCode: string;
  /** Departments the user belongs to, primary first (never the hidden owner role). */
  departmentIds: string[];
  departments: { id: string; name: string }[];
  branchId: string | null;
  allBranches: boolean;
  isOwner: boolean;
  /** Company code, e.g. XYZ-0001. */
  orgCode: string;
  /** True while the user has a temporary password (invited / invite resent, not yet changed). */
  mustChangePassword: boolean;
  status: UserStatus;
  avatarColor: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}
const USER_SELECT = `SELECT u.id, u.role_id, r.code AS role_code, u.branch_id, u.normalized_email, u.display_name, u.phone,
       u.is_owner, u.all_branches, u.status, u.avatar_color, u.last_login_at, u.created_at, u.updated_at, u.row_version,
       u.org_code, u.must_change_password, u.auth_subject,
       (SELECT coalesce(json_agg(json_build_object('id', d.id, 'name', d.name) ORDER BY (d.id = u.role_id) DESC, lower(d.name), d.id), '[]'::json)
          FROM roles d
         WHERE d.org_id = u.org_id AND NOT d.is_owner_role
           AND (d.id = u.role_id OR d.id IN (SELECT ud.role_id FROM user_departments ud WHERE ud.org_id = u.org_id AND ud.user_id = u.id))
       ) AS departments
  FROM users u JOIN roles r ON r.org_id = u.org_id AND r.id = u.role_id`;
function userToDto(r: UserRow): UserDto {
  return {
    id: r.id,
    email: r.normalized_email,
    displayName: r.display_name,
    phone: r.phone,
    roleId: r.role_id,
    roleCode: r.role_code,
    departmentIds: r.departments.map((d) => d.id),
    departments: r.departments,
    branchId: r.branch_id,
    allBranches: r.all_branches,
    isOwner: r.is_owner,
    orgCode: r.org_code,
    mustChangePassword: r.must_change_password,
    status: r.status,
    avatarColor: r.avatar_color,
    lastLoginAt: r.last_login_at ? r.last_login_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    rowVersion: Number(r.row_version),
  };
}
const text = (max: number) => z.string().trim().min(1).max(max);
const nullableText = (max: number) =>
  z.union([z.string().trim().max(max).transform((v) => (v === '' ? null : v)), z.null()]);
const departmentIdsSchema = z.array(z.uuid()).min(1).max(20);
const createSchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    displayName: text(200),
    phone: nullableText(50).optional(),
    /** One or more departments; the first is the primary one (users.role_id). */
    departmentIds: departmentIdsSchema,
    branchId: z.union([z.uuid(), z.null()]).optional(),
    allBranches: z.boolean().optional(),
  })
  .strict();
const updateSchema = z
  .object({
    displayName: text(200),
    phone: nullableText(50),
    departmentIds: departmentIdsSchema,
    branchId: z.union([z.uuid(), z.null()]),
    allBranches: z.boolean(),
  })
  .partial()
  .strict();
const statusSchema = z.object({ status: z.enum(USER_STATUSES), reason: z.string().trim().max(500).optional() }).strict();
const listSchema = z.object({
  status: z.enum(USER_STATUSES).optional(),
  branchId: z.uuid().optional(),
  roleId: z.uuid().optional(),
  departmentId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  page: z.unknown().optional(),
  pageSize: z.unknown().optional(),
  sort: z.unknown().optional(),
});
const SORTS = { name: 'u.display_name', email: 'u.normalized_email', status: 'u.status', createdAt: 'u.created_at' };
const DUPLICATES = { uq_users_normalized_email: 'email', uq_users_auth_subject: 'authSubject' };
async function assertBranch(tx: TxClient, branchId: string | null | undefined): Promise<void> {
  if (!branchId) return;
  const res = await tx.query<{ active: boolean }>('SELECT active FROM branches WHERE id = $1', [branchId]);
  if (!res.rows[0] || !res.rows[0].active) {
    throw new AppError('VALIDATION_ERROR', 'Branch not found', { branchId: 'not_found' });
  }
}
async function loadUser(tx: TxClient, id: string, lock: boolean): Promise<UserRow> {
  if (lock) await tx.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [id]);
  // Deleted members are gone as far as the API is concerned (the row stays for history).
  const res = await tx.query<UserRow>(`${USER_SELECT} WHERE u.id = $1 AND u.deleted_at IS NULL`, [id]);
  if (!res.rows[0]) throw new AppError('NOT_FOUND', 'User not found');
  return res.rows[0];
}
/** Makes the user's department links exactly `ids` (the primary role is users.role_id = ids[0]). */
async function setDepartments(tx: TxClient, orgId: string, userId: string, ids: readonly string[], actorId: string): Promise<void> {
  await tx.query('DELETE FROM user_departments WHERE user_id = $1 AND NOT (role_id = ANY($2::uuid[]))', [userId, ids]);
  await tx.query(
    `INSERT INTO user_departments (org_id, user_id, role_id, created_by)
     SELECT $1, $2, x, $4 FROM unnest($3::uuid[]) AS x
     ON CONFLICT DO NOTHING`,
    [orgId, userId, ids, actorId],
  );
}
const accessOf = (u: UserDto) => ({
  roleId: u.roleId, roleCode: u.roleCode, departmentIds: u.departmentIds, branchId: u.branchId, allBranches: u.allBranches,
});
const sameAccess = (a: ReturnType<typeof accessOf>, b: ReturnType<typeof accessOf>): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export interface UsersDeps {
  /** Creates member logins and sets passwords (Cognito or the dev credentials file); members cannot be added without it. */
  loginAdmin?: LoginAdmin;
  /** Base URL of the web app, for the sign-in link in invitation emails. */
  appPublicUrl?: string;
}

/** Result of the invitation email, returned with the user by POST /users and POST /users/:id/resend-invite. */
export interface InviteStatus {
  /** null on an idempotent replay of POST /users (no email was sent by this request). */
  emailSent: boolean | null;
  message: string;
}

export function signInUrl(appPublicUrl: string | undefined): string {
  const base = (appPublicUrl ?? process.env.APP_PUBLIC_URL ?? 'http://localhost:5173').replace(/\/+$/, '');
  return `${base}/login`;
}

/** The invitation / temporary password email. */
export function inviteMail(input: {
  companyName: string; companyCode: string; displayName: string; email: string; password: string; signInUrl: string;
  invitedBy?: string;
}): { subject: string; text: string; html: string } {
  return inviteEmail({
    companyName: input.companyName, companyCode: input.companyCode, memberName: input.displayName, email: input.email,
    temporaryPassword: input.password, signInUrl: input.signInUrl, invitedBy: input.invitedBy,
  });
}
function inviteStatus(email: string, result: MailResult): InviteStatus {
  return result.sent
    ? { emailSent: true, message: `Invitation sent to ${email}` }
    : {
        emailSent: false,
        message: `The account is ready but the invitation email to ${email} could not be sent. Use "Resend invite" to try again.`,
      };
}

/** Roles (users.manage) and users (users.manage). */
export function usersRouter(deps: UsersDeps = {}): Router {
  const router = Router();
  const loginAdmin = (): LoginAdmin => {
    if (!deps.loginAdmin) {
      throw new AppError('SERVICE_UNAVAILABLE', 'Adding members is not configured on this server (sign-in admin access is missing)');
    }
    return deps.loginAdmin;
  };
  const sendInvite = async (principal: Principal, user: { displayName: string; email: string }, password: string) => {
    const mail = inviteMail({
      companyName: principal.orgName, companyCode: principal.orgCode ?? '', displayName: user.displayName, email: user.email,
      password, signInUrl: signInUrl(deps.appPublicUrl), invitedBy: principal.displayName,
    });
    return inviteStatus(user.email, await sendMail({ to: user.email, ...mail, devSecret: `temporary password ${password}` }));
  };
  const assertMayManage = (principal: Principal, target: UserRow): void => {
    if (target.is_owner && !principal.isOwner) {
      throw new AppError('FORBIDDEN', 'Only the owner can change the owner account');
    }
  };

  router.get('/roles', async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const rows = await withTransaction(principal.orgId, async (tx) => {
      const r = await tx.query<RoleRow>(
        'SELECT id, code, name, permissions, app_codes, active, row_version FROM roles ORDER BY name, id',
      );
      return r.rows;
    });
    res.json({ items: rows.map(roleToDto), permissionCodes: PERMISSION_CODES, appCodes: APP_CODES });
  });
  router.get('/users', async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const query = parseQuery(req, listSchema);
    const { page, pageSize, limit, offset } = parsePagination(query as { page?: unknown; pageSize?: unknown });
    const sort = parseSort(query.sort, SORTS, { column: 'u.display_name', direction: 'ASC' });
    const where: string[] = ['u.deleted_at IS NULL'];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown): void => {
      params.push(value);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (query.status) add('u.status = ?', query.status);
    if (query.branchId) add('u.branch_id = ?', query.branchId);
    const department = query.departmentId ?? query.roleId;
    if (department) {
      add('(u.role_id = ? OR EXISTS (SELECT 1 FROM user_departments ud WHERE ud.org_id = u.org_id AND ud.user_id = u.id AND ud.role_id = ?))', department);
    }
    if (query.q) add(`(u.display_name ILIKE ? ESCAPE '\\' OR u.normalized_email ILIKE ? ESCAPE '\\')`, likePattern(query.q));
    const clause = `WHERE ${where.join(' AND ')}`;
    const body = await withTransaction(principal.orgId, async (tx) => {
      const total = await tx.query<{ n: string }>(`SELECT count(*) AS n FROM users u ${clause}`, params);
      const rows = await tx.query<UserRow>(
        `${USER_SELECT} ${clause} ORDER BY ${sort.column} ${sort.direction}, u.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      );
      return { items: rows.rows.map(userToDto), page, pageSize, total: Number(total.rows[0].n) } satisfies Page<UserDto>;
    });
    res.json(body);
  });
  router.get('/users/:id', async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const id = uuidParam(req);
    const dto = userToDto(await withTransaction(principal.orgId, (tx) => loadUser(tx, id, false)));
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  // Adds a member: a real login with a temporary password (Cognito, or the dev credentials file locally), the user row
  // with must_change_password, and the invitation email (sent after the commit; a failed send is reported, not fatal).
  router.post('/users', requireAction('users.manage'), idempotencyMiddleware({ required: true }), async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const input = createSchema.parse(req.body ?? {});
    const ctx = getIdempotency(res);
    // A retry of a completed request must not create a second login.
    const replay = await withTransaction(principal.orgId, (tx) => peekIdempotent(tx, principal.orgId, 'users.create', ctx));
    if (replay) {
      const invite: InviteStatus = { emailSent: null, message: 'This member was already added; use "Resend invite" to send the email again.' };
      res.status(replay.status).json({ ...(replay.body as object), invite });
      return;
    }
    const admin = loginAdmin();
    const departmentIds = await withTransaction(principal.orgId, async (tx) => {
      const ids = await assertDepartments(tx, input.departmentIds);
      await assertBranch(tx, input.branchId);
      return ids;
    });
    const userId = randomUUID();
    const password = generateTemporaryPassword();
    const login = await admin.createLogin({ userId, email: input.email, password });
    let result;
    try {
      result = await withTransaction(principal.orgId, (tx) =>
        runIdempotent(tx, principal.orgId, 'users.create', ctx, async () => {
          await assertDepartments(tx, departmentIds);
          await assertBranch(tx, input.branchId);
          await tx.query(
            `INSERT INTO users (id, org_id, role_id, branch_id, normalized_email, display_name, phone, auth_provider, auth_subject,
                                all_branches, must_change_password, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11, $11)`,
            [
              userId, principal.orgId, departmentIds[0], input.branchId ?? null, input.email, input.displayName, input.phone ?? null,
              login.provider, login.subject, input.allBranches ?? false, principal.userId,
            ],
          );
          await setDepartments(tx, principal.orgId, userId, departmentIds, principal.userId);
          const dto = userToDto(await loadUser(tx, userId, false));
          await recordAudit(tx, principal.orgId, {
            actorUserId: principal.userId,
            action: 'user.created',
            entityType: 'user',
            entityId: dto.id,
            correlationId: req.correlationId,
            after: { email: dto.email, status: dto.status, ...accessOf(dto), invited: true },
          });
          return { status: 201, body: dto };
        }),
      );
    } catch (err) {
      await admin.deleteLogin({ userId, email: input.email, subject: login.subject });
      mapUniqueViolation(err, DUPLICATES, 'A user with this email already exists');
    }
    const invite = await sendInvite(principal, input, password);
    res.status(result.status).json({ ...result.body, invite });
  });

  // New temporary password + must_change_password, emailed again. For members who lost or never got the invitation.
  router.post('/users/:id/resend-invite', async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const id = uuidParam(req);
    if (id === principal.userId) {
      throw new AppError('VALIDATION_ERROR', 'You cannot resend an invitation to yourself', { id: 'self' });
    }
    const admin = loginAdmin();
    const password = generateTemporaryPassword();
    const dto = await withTransaction(principal.orgId, async (tx) => {
      const before = await loadUser(tx, id, true);
      assertMayManage(principal, before);
      if (before.is_owner) {
        throw new AppError('BUSINESS_RULE', 'The owner sets their own password; use "Forgot password" on the sign-in page', { id: 'owner' });
      }
      if (before.status !== 'ACTIVE') {
        throw new AppError('BUSINESS_RULE', 'Activate the user before resending the invitation', { status: 'not_active' });
      }
      let subject = before.auth_subject;
      let provider: string | undefined;
      if (subject.startsWith('invite:')) {
        // A placeholder created before members had logins: create the login now.
        const created = await admin.createLogin({ userId: id, email: before.normalized_email, password });
        subject = created.subject;
        provider = created.provider;
      } else {
        await admin.setPassword({ userId: id, email: before.normalized_email, subject }, password);
      }
      await tx.query(
        `UPDATE users SET must_change_password = true, auth_subject = $2, auth_provider = coalesce($3, auth_provider),
                          updated_at = now(), updated_by = $4, row_version = row_version + 1
          WHERE id = $1`,
        [id, subject, provider ?? null, principal.userId],
      );
      const after = userToDto(await loadUser(tx, id, false));
      await recordAudit(tx, principal.orgId, {
        actorUserId: principal.userId,
        action: 'user.invite_resent',
        entityType: 'user',
        entityId: id,
        correlationId: req.correlationId,
        after: { email: after.email, mustChangePassword: true },
      });
      return after;
    });
    const invite = await sendInvite(principal, dto, password);
    setVersionHeader(res, dto.rowVersion);
    res.json({ ...dto, invite });
  });

  const changeUser = async (
    principal: Principal,
    id: string,
    expected: number,
    change: (tx: TxClient, before: UserRow) => Promise<Record<string, unknown>>,
    audit: (before: UserDto, after: UserDto, tx: TxClient) => Promise<void>,
  ): Promise<UserDto> =>
    withTransaction(principal.orgId, async (tx) => {
      const row = await loadUser(tx, id, true);
      assertMayManage(principal, row);
      const before = userToDto(row);
      if (before.rowVersion !== expected) {
        throw new AppError('STALE_VERSION', 'The record was changed by someone else; reload and retry');
      }
      const set = await change(tx, row);
      await versionedUpdate(tx, {
        table: 'users', orgId: principal.orgId, id, expectedVersion: expected,
        set: { ...set, updated_at: new Date(), updated_by: principal.userId },
      });
      const after = userToDto(await loadUser(tx, id, false));
      await audit(before, after, tx);
      return after;
    });
  router.patch('/users/:id', async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const id = uuidParam(req);
    const expected = parseIfMatch(req.headers['if-match']);
    const patch = updateSchema.parse(req.body ?? {});
    if (Object.keys(patch).length === 0) {
      throw new AppError('VALIDATION_ERROR', 'No fields to update', { body: 'empty' });
    }
    const dto = await changeUser(
      principal, id, expected,
      async (tx, row) => {
        const set: Record<string, unknown> = {};
        if (patch.departmentIds !== undefined) {
          if (row.is_owner) {
            throw new AppError('VALIDATION_ERROR', 'The owner has full access and is not in departments', { departmentIds: 'owner' });
          }
          const ids = await assertDepartments(tx, patch.departmentIds);
          await setDepartments(tx, principal.orgId, id, ids, principal.userId);
          set.role_id = ids[0];
        }
        if (patch.branchId !== undefined) await assertBranch(tx, patch.branchId);
        if (patch.displayName !== undefined) set.display_name = patch.displayName;
        if (patch.phone !== undefined) set.phone = patch.phone;
        if (patch.branchId !== undefined) set.branch_id = patch.branchId;
        if (patch.allBranches !== undefined) set.all_branches = patch.allBranches;
        return set;
      },
      async (before, after, tx) => {
        const a = accessOf(before);
        const b = accessOf(after);
        if (!sameAccess(a, b)) {
          await recordAudit(tx, principal.orgId, {
            actorUserId: principal.userId,
            action: 'user.access_changed',
            entityType: 'user',
            entityId: id,
            correlationId: req.correlationId,
            before: a,
            after: b,
          });
        }
        if (before.displayName !== after.displayName || before.phone !== after.phone) {
          await recordAudit(tx, principal.orgId, {
            actorUserId: principal.userId,
            action: 'user.updated',
            entityType: 'user',
            entityId: id,
            correlationId: req.correlationId,
            before: { displayName: before.displayName, phone: before.phone },
            after: { displayName: after.displayName, phone: after.phone },
          });
        }
      },
    );
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });
  router.patch('/users/:id/status', async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const id = uuidParam(req);
    const expected = parseIfMatch(req.headers['if-match']);
    const input = statusSchema.parse(req.body ?? {});
    if (id === principal.userId && input.status !== 'ACTIVE') {
      throw new AppError('VALIDATION_ERROR', 'You cannot deactivate or suspend your own account', { status: 'self_change' });
    }
    const dto = await changeUser(
      principal, id, expected,
      async () => ({ status: input.status }),
      async (before, after, tx) => {
        await recordAudit(tx, principal.orgId, {
          actorUserId: principal.userId,
          action: 'user.status_changed',
          entityType: 'user',
          entityId: id,
          correlationId: req.correlationId,
          reason: input.reason,
          before: { status: before.status },
          after: { status: after.status },
        });
      },
    );
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  // Deletes a member. Users are referenced by actor foreign keys everywhere, so the row stays (display_name keeps
  // showing on their records) with deleted_at / deleted_by, INACTIVE, no departments, and a placeholder email and
  // sign-in subject (migration 0027) so the same person can be invited again. Their login is removed after the commit:
  // the database is the source of truth, and a deleted user can no longer be resolved to a principal either way.
  router.delete('/users/:id', async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const id = uuidParam(req);
    const expected = parseIfMatch(req.headers['if-match']);
    if (id === principal.userId) {
      throw new AppError('VALIDATION_ERROR', 'You cannot delete your own account', { id: 'self' });
    }
    const admin = loginAdmin();
    const before = await withTransaction(principal.orgId, async (tx) => {
      const row = await loadUser(tx, id, true);
      if (row.is_owner) {
        throw new AppError('BUSINESS_RULE', 'The company owner cannot be deleted', { id: 'owner' });
      }
      const dto = userToDto(row);
      if (dto.rowVersion !== expected) {
        throw new AppError('STALE_VERSION', 'The record was changed by someone else; reload and retry');
      }
      const now = new Date();
      await versionedUpdate(tx, {
        table: 'users', orgId: principal.orgId, id: row.id, expectedVersion: expected,
        set: {
          deleted_at: now,
          deleted_by: principal.userId,
          status: 'INACTIVE',
          normalized_email: `deleted+${row.id}@deleted.invalid`,
          auth_subject: `deleted:${row.id}`,
          must_change_password: false,
          updated_at: now,
          updated_by: principal.userId,
        },
      });
      await tx.query('DELETE FROM user_departments WHERE user_id = $1', [row.id]);
      await tx.query('UPDATE password_reset_codes SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [row.id]);
      await recordAudit(tx, principal.orgId, {
        actorUserId: principal.userId,
        action: 'user.deleted',
        entityType: 'user',
        entityId: row.id,
        correlationId: req.correlationId,
        before: { email: dto.email, displayName: dto.displayName, status: dto.status, ...accessOf(dto) },
        after: { deleted: true },
      });
      return row;
    });
    await admin.deleteLogin({ userId: before.id, email: before.normalized_email, subject: before.auth_subject });
    res.status(204).end();
  });
  return router;
}
