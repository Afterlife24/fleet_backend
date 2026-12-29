// Departments: the company's org-scoped roles, managed by the owner or anyone with users.manage.
// A department is a name plus the apps it may use; its permissions are derived from those apps (appActions.ts).
// The hidden owner role created by sign-up (roles.is_owner_role) is never listed or changed here.
// Archiving (DELETE) is refused while any member belongs to the department.
import { randomBytes } from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { isActionCode } from '../../auth/principal.js';
import { withTransaction, type TxClient } from '../../db/tx.js';
import { AppError } from '../../errors.js';
import { recordAudit } from '../shared/audit.js';
import { mapUniqueViolation, parseQuery, principalWith, requireAction, setVersionHeader, uuidParam } from '../shared/http.js';
import { getIdempotency, idempotencyMiddleware, runIdempotent } from '../shared/idempotency.js';
import { parseIfMatch, versionedUpdate } from '../shared/rowVersion.js';
import { actionsForApps, DEPARTMENT_APP_CODES, isDepartmentAppCode } from './appActions.js';

interface DepartmentRow {
  id: string;
  name: string;
  permissions: string[];
  app_codes: string[];
  active: boolean;
  member_count: string;
  created_at: Date;
  updated_at: Date;
  row_version: string;
}

export interface DepartmentDto {
  id: string;
  name: string;
  appCodes: string[];
  permissions: string[];
  memberCount: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

const toDto = (r: DepartmentRow): DepartmentDto => ({
  id: r.id,
  name: r.name,
  appCodes: [...new Set(r.app_codes.filter(isDepartmentAppCode))],
  permissions: [...new Set(r.permissions.filter(isActionCode))],
  memberCount: Number(r.member_count),
  active: r.active,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
  rowVersion: Number(r.row_version),
});

/**
 * Members = users whose primary role is the department or who are linked to it in user_departments.
 * Deleted members do not count (their row keeps role_id for history).
 */
const SELECT = `SELECT r.id, r.name, r.permissions, r.app_codes, r.active, r.created_at, r.updated_at, r.row_version,
       (SELECT count(*) FROM users u
         WHERE u.org_id = r.org_id AND u.deleted_at IS NULL
           AND (u.role_id = r.id OR EXISTS (SELECT 1 FROM user_departments d WHERE d.org_id = u.org_id AND d.user_id = u.id AND d.role_id = r.id))
       ) AS member_count
  FROM roles r`;

const nameSchema = z.string().trim().min(1).max(100);
const appCodesSchema = z.array(z.string().trim().min(1).max(64)).max(DEPARTMENT_APP_CODES.length + 10);
const createSchema = z.object({ name: nameSchema, appCodes: appCodesSchema }).strict();
const updateSchema = z.object({ name: nameSchema, appCodes: appCodesSchema }).partial().strict();
const listSchema = z.object({ includeArchived: z.enum(['true', 'false']).optional() }).strict();
const DUPLICATE_NAME = { uq_roles_department_name: 'name' };
const DUPLICATE_MESSAGE = 'A department with this name already exists';

function validateAppCodes(codes: readonly string[]): string[] {
  const errors: Record<string, string> = {};
  for (const c of codes) if (!isDepartmentAppCode(c)) errors[`appCodes.${c}`] = 'unknown_code';
  if (Object.keys(errors).length > 0) throw new AppError('VALIDATION_ERROR', 'Unknown app codes', errors);
  return [...new Set(codes)];
}

async function loadDepartment(tx: TxClient, id: string, lock = false): Promise<DepartmentRow> {
  if (lock) await tx.query('SELECT 1 FROM roles WHERE id = $1 AND NOT is_owner_role FOR UPDATE', [id]);
  const res = await tx.query<DepartmentRow>(`${SELECT} WHERE r.id = $1 AND NOT r.is_owner_role`, [id]);
  if (!res.rows[0]) throw new AppError('NOT_FOUND', 'Department not found');
  return res.rows[0];
}

/**
 * Checks that every id is an active department of the company (not the owner role). Returns the ids de-duplicated,
 * in input order. Unknown ids -> 422 with field error departmentIds.
 */
export async function assertDepartments(tx: TxClient, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  const res = await tx.query<{ id: string }>('SELECT id FROM roles WHERE id = ANY($1::uuid[]) AND active AND NOT is_owner_role', [unique]);
  const found = new Set(res.rows.map((r) => r.id));
  if (unique.some((id) => !found.has(id))) {
    throw new AppError('VALIDATION_ERROR', 'Department not found', { departmentIds: 'not_found' });
  }
  return unique;
}

export function departmentsRouter(): Router {
  const router = Router();

  router.get('/departments', async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const query = parseQuery(req, listSchema);
    const rows = await withTransaction(principal.orgId, async (tx) =>
      (await tx.query<DepartmentRow>(
        `${SELECT} WHERE NOT r.is_owner_role${query.includeArchived === 'true' ? '' : ' AND r.active'} ORDER BY lower(r.name), r.id`,
      )).rows,
    );
    res.json({ items: rows.map(toDto), appCodes: DEPARTMENT_APP_CODES });
  });

  router.get('/departments/:id', async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const id = uuidParam(req);
    const dto = toDto(await withTransaction(principal.orgId, (tx) => loadDepartment(tx, id)));
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  router.post('/departments', requireAction('users.manage'), idempotencyMiddleware({ required: true }), async (req, res) => {
    const principal = principalWith(req, 'users.manage');
    const input = createSchema.parse(req.body ?? {});
    const appCodes = validateAppCodes(input.appCodes);
    const ctx = getIdempotency(res);
    let result;
    try {
      result = await withTransaction(principal.orgId, (tx) =>
        runIdempotent(tx, principal.orgId, 'departments.create', ctx, async () => {
          const ins = await tx.query<{ id: string }>(
            `INSERT INTO roles (org_id, code, name, permissions, app_codes, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
            [principal.orgId, `dept-${randomBytes(6).toString('hex')}`, input.name, actionsForApps(appCodes), appCodes, principal.userId],
          );
          const dto = toDto(await loadDepartment(tx, ins.rows[0].id));
          await recordAudit(tx, principal.orgId, {
            actorUserId: principal.userId,
            action: 'department.created',
            entityType: 'role',
            entityId: dto.id,
            correlationId: req.correlationId,
            after: { name: dto.name, appCodes: dto.appCodes, permissions: dto.permissions },
          });
          return { status: 201, body: dto };
        }),
      );
    } catch (err) {
      mapUniqueViolation(err, DUPLICATE_NAME, DUPLICATE_MESSAGE);
    }
    res.status(result.status).json(result.body);
  });

  const change = async (
    req: Request,
    patch: { name?: string; appCodes?: string[]; active?: boolean },
    action: string,
  ): Promise<DepartmentDto> => {
    const principal = principalWith(req, 'users.manage');
    const id = uuidParam(req);
    const expected = parseIfMatch(req.headers['if-match']);
    try {
      return await withTransaction(principal.orgId, async (tx) => {
        const before = toDto(await loadDepartment(tx, id, true));
        if (before.rowVersion !== expected) {
          throw new AppError('STALE_VERSION', 'The record was changed by someone else; reload and retry');
        }
        if (patch.active === false && before.memberCount > 0) {
          throw new AppError(
            'BUSINESS_RULE',
            `This department still has ${before.memberCount} member${before.memberCount === 1 ? '' : 's'}; move them to another department first`,
            { members: 'in_use' },
          );
        }
        const set: Record<string, unknown> = { updated_at: new Date(), updated_by: principal.userId };
        if (patch.name !== undefined) set.name = patch.name;
        if (patch.appCodes !== undefined) {
          set.app_codes = patch.appCodes;
          set.permissions = actionsForApps(patch.appCodes);
        }
        if (patch.active !== undefined) set.active = patch.active;
        await versionedUpdate(tx, { table: 'roles', orgId: principal.orgId, id, expectedVersion: expected, set });
        const after = toDto(await loadDepartment(tx, id));
        const view = (d: DepartmentDto) => ({ name: d.name, appCodes: d.appCodes, permissions: d.permissions, active: d.active });
        await recordAudit(tx, principal.orgId, {
          actorUserId: principal.userId,
          action,
          entityType: 'role',
          entityId: id,
          correlationId: req.correlationId,
          before: view(before),
          after: view(after),
        });
        return after;
      });
    } catch (err) {
      return mapUniqueViolation(err, DUPLICATE_NAME, DUPLICATE_MESSAGE);
    }
  };

  router.patch('/departments/:id', async (req, res) => {
    principalWith(req, 'users.manage');
    const patch = updateSchema.parse(req.body ?? {});
    if (Object.keys(patch).length === 0) throw new AppError('VALIDATION_ERROR', 'No fields to update', { body: 'empty' });
    const appCodes = patch.appCodes !== undefined ? validateAppCodes(patch.appCodes) : undefined;
    const dto = await change(req, { name: patch.name, appCodes }, 'department.updated');
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  // Archived, never deleted: audit events and old records keep pointing at the role.
  router.delete('/departments/:id', async (req, res) => {
    const dto = await change(req, { active: false }, 'department.archived');
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  return router;
}
