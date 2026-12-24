import { Router } from 'express';
import { z } from 'zod';
import type { Principal } from '../../auth/principal.js';
import { withTransaction, type TxClient } from '../../db/tx.js';
import { AppError } from '../../errors.js';
import { assertAttachable } from '../files/index.js';
import { recordAudit } from '../shared/audit.js';
import { assertInScope, branchScopeClause } from '../shared/branchScope.js';
import { isoDate, text } from '../shared/fields.js';
import { mapUniqueViolation, parseQuery, principalWith, requireAction, setVersionHeader, uuidParam } from '../shared/http.js';
import { getIdempotency, idempotencyMiddleware, runIdempotent } from '../shared/idempotency.js';

interface LicenseRow {
  id: string;
  machine_id: string;
  fleet_no: string;
  branch_id: string;
  tpc_id: string;
  expires_on: string;
  file_id: string;
  file_name: string;
  active: boolean;
  created_at: Date;
  created_by_name: string | null;
  updated_at: Date;
  row_version: string;
}

export interface LicenseDto {
  id: string;
  machineId: string;
  fleetNo: string;
  tpcId: string;
  expiresOn: string;
  fileId: string;
  fileName: string;
  active: boolean;
  createdAt: string;
  createdByName: string | null;
  updatedAt: string;
  rowVersion: number;
}

const COLUMNS = `l.id, l.machine_id, m.fleet_no, m.branch_id, l.tpc_id, to_char(l.expires_on, 'YYYY-MM-DD') AS expires_on, l.file_id,
  f.original_name AS file_name, l.active, l.created_at, (SELECT u.display_name FROM users u WHERE u.id = l.created_by) AS created_by_name,
  l.updated_at, l.row_version`;
const FROM = `licenses l JOIN machines m ON m.org_id = l.org_id AND m.id = l.machine_id
  JOIN files f ON f.org_id = l.org_id AND f.id = l.file_id`;

function toDto(r: LicenseRow): LicenseDto {
  return {
    id: r.id, machineId: r.machine_id, fleetNo: r.fleet_no, tpcId: r.tpc_id, expiresOn: r.expires_on, fileId: r.file_id,
    fileName: r.file_name, active: r.active, createdAt: r.created_at.toISOString(), createdByName: r.created_by_name,
    updatedAt: r.updated_at.toISOString(), rowVersion: Number(r.row_version),
  };
}

/** The certificate part of a license: TPC ID, expiry date and an uploaded (scanned Clean) file. */
export const certificateSchema = z
  .object({
    tpcId: text(100),
    expiresOn: isoDate,
    fileId: z.uuid(),
  })
  .strict();
export type CertificateInput = z.infer<typeof certificateSchema>;
const createSchema = certificateSchema.extend({ machineId: z.uuid() }).strict();
const listSchema = z.object({
  machineId: z.uuid().optional(),
  active: z.enum(['true', 'false']).optional(),
});

async function loadLicense(tx: TxClient, principal: Principal, id: string, action: 'machines.read' | 'machines.write'): Promise<LicenseRow> {
  const res = await tx.query<LicenseRow>(`SELECT ${COLUMNS} FROM ${FROM} WHERE l.id = $1`, [id]);
  const row = res.rows[0];
  if (!row) throw new AppError('NOT_FOUND', 'License not found');
  assertInScope(principal, action, row.branch_id);
  return row;
}

/**
 * Saves a license for a machine the caller may write, inside the caller's transaction: checks the file is attachable,
 * inserts the license, sets the machine's TPC expiry to the license's expiry date, and records both audit events.
 * Used by `POST /licenses` and by `POST /machines` (certificate uploaded while creating the fleet).
 * `missingFile: 'validation'` reports an unknown file as a 422 on `fileField` instead of a 404.
 */
export async function insertLicense(
  tx: TxClient,
  principal: Principal,
  machineId: string,
  cert: CertificateInput,
  correlationId: string,
  opts: { missingFile?: 'not_found' | 'validation'; fileField?: string } = {},
): Promise<LicenseDto> {
  const tpcId = cert.tpcId.trim();
  if (tpcId === '') throw new AppError('VALIDATION_ERROR', 'TPC ID is required', { tpcId: 'required' });
  if (opts.missingFile === 'validation') {
    const f = await tx.query('SELECT 1 FROM files WHERE id = $1', [cert.fileId]);
    if (f.rowCount === 0) throw new AppError('VALIDATION_ERROR', 'Certificate file not found', { [opts.fileField ?? 'fileId']: 'not_found' });
  }
  // 404 for another company's file, 422 FILE_INVALID unless the file is Verified and scanned Clean.
  await assertAttachable(tx, cert.fileId);
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO licenses (org_id, machine_id, tpc_id, expires_on, file_id, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
    [principal.orgId, machineId, tpcId, cert.expiresOn, cert.fileId, principal.userId],
  );
  // The fleet's TPC expiry becomes this license's expiry date (shown on the Fleet page), in the same transaction.
  const before = await tx.query<{ tpc_expires_on: string | null }>(
    `SELECT to_char(tpc_expires_on, 'YYYY-MM-DD') AS tpc_expires_on FROM machines WHERE id = $1 FOR UPDATE`, [machineId],
  );
  await tx.query(
    `UPDATE machines SET tpc_expires_on = $2, updated_at = now(), updated_by = $3, row_version = row_version + 1 WHERE id = $1`,
    [machineId, cert.expiresOn, principal.userId],
  );
  await recordAudit(tx, principal.orgId, {
    actorUserId: principal.userId,
    action: 'machine.tpc_expiry_set',
    entityType: 'machine',
    entityId: machineId,
    correlationId,
    reason: `License ${tpcId} uploaded`,
    before: { tpcExpiresOn: before.rows[0]?.tpc_expires_on ?? null },
    after: { tpcExpiresOn: cert.expiresOn },
  });
  const dto = toDto(await loadLicense(tx, principal, ins.rows[0].id, 'machines.write'));
  await recordAudit(tx, principal.orgId, {
    actorUserId: principal.userId,
    action: 'license.created',
    entityType: 'license',
    entityId: dto.id,
    correlationId,
    after: { machineId: dto.machineId, fleetNo: dto.fleetNo, tpcId: dto.tpcId, expiresOn: dto.expiresOn, fileId: dto.fileId },
  });
  return dto;
}

/** Maps the one-active-license-per-TPC-ID index to a 409 on `field`; rethrows anything else. */
export function mapLicenseDuplicate(err: unknown, field = 'tpcId'): never {
  mapUniqueViolation(err, { uq_licenses_machine_tpc: field }, 'This fleet already has a license with this TPC ID');
}

/**
 * Third-party licenses of the fleet (TPC certificates): list and read (machines.read), create (machines.write).
 * The file is uploaded first through `POST /files` and must be scanned Clean; it is downloaded through `/files/:id/content`.
 */
export function licensesRouter(): Router {
  const router = Router();
  router.get('/licenses', async (req, res) => {
    const principal = principalWith(req, 'machines.read');
    const query = parseQuery(req, listSchema);
    const items = await withTransaction(principal.orgId, async (tx) => {
      const params: unknown[] = [];
      const where: string[] = [];
      const scope = branchScopeClause(principal, 'm.branch_id', params, false);
      if (scope) where.push(scope);
      if (query.machineId) {
        params.push(query.machineId);
        where.push(`l.machine_id = $${params.length}`);
      }
      // Active licenses by default.
      params.push(query.active === undefined ? true : query.active === 'true');
      where.push(`l.active = $${params.length}`);
      const rows = await tx.query<LicenseRow>(
        `SELECT ${COLUMNS} FROM ${FROM} WHERE ${where.join(' AND ')} ORDER BY l.expires_on, m.fleet_no, l.id`,
        params,
      );
      return rows.rows.map(toDto);
    });
    res.json({ items, total: items.length });
  });

  router.get('/licenses/:id', async (req, res) => {
    const principal = principalWith(req, 'machines.read');
    const id = uuidParam(req);
    const dto = toDto(await withTransaction(principal.orgId, (tx) => loadLicense(tx, principal, id, 'machines.read')));
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  router.post('/licenses', requireAction('machines.write'), idempotencyMiddleware({ required: true }), async (req, res) => {
    const principal = principalWith(req, 'machines.write');
    const { machineId, ...cert } = createSchema.parse(req.body ?? {});
    const ctx = getIdempotency(res);
    let result;
    try {
      result = await withTransaction(principal.orgId, (tx) =>
        runIdempotent(tx, principal.orgId, 'licenses.create', ctx, async () => {
          const m = await tx.query<{ branch_id: string; active: boolean }>('SELECT branch_id, active FROM machines WHERE id = $1', [machineId]);
          const machine = m.rows[0];
          if (!machine) throw new AppError('VALIDATION_ERROR', 'Fleet not found', { machineId: 'not_found' });
          assertInScope(principal, 'machines.write', machine.branch_id);
          const dto = await insertLicense(tx, principal, machineId, cert, req.correlationId);
          return { status: 201, body: dto };
        }),
      );
    } catch (err) {
      mapLicenseDuplicate(err);
    }
    res.status(result.status).json(result.body);
  });
  return router;
}
