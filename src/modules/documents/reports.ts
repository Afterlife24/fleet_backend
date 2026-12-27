import { Decimal } from 'decimal.js';
import { Router } from 'express';
import { z } from 'zod';
import { authorize, type Principal } from '../../auth/principal.js';
import { withTransaction, type TxClient } from '../../db/tx.js';
import { AppError } from '../../errors.js';
import { recordAudit } from '../shared/audit.js';
import { companyToday } from '../shared/companyDate.js';
import { assertInScope, branchScopeClause } from '../shared/branchScope.js';
import { decimal, isoDate, nullableText, pick, text } from '../shared/fields.js';
import {
  mapUniqueViolation, parseQuery, pgError, principalWith, requireAction, setVersionHeader, uuidParam, type Page,
} from '../shared/http.js';
import { getIdempotency, idempotencyMiddleware, runIdempotent } from '../shared/idempotency.js';
import { allocateNumber } from '../shared/numberAllocator.js';
import { parsePagination, parseSort } from '../shared/pagination.js';
import { parseIfMatch, versionedUpdate } from '../shared/rowVersion.js';
import { createAllocatedBookingForAgreement } from '../bookings/index.js';
import { BOOKING_OWNER_SQL } from '../bookings/model.js';
import { startHireInTx } from '../bookings/startHire.js';
import { ownRecordsOnly } from '../quotations/index.js';
import { loadBooking } from './owners.js';

const Money = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const AMOUNT_SCALE = 6;
const MAX_AMOUNT = new Money('1e14');

const PHASES = ['HIRE', 'COLLECTION'] as const;
type Phase = (typeof PHASES)[number];

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const noteText = nullableText(4000);

interface ListQuery {
  page?: unknown;
  pageSize?: unknown;
  sort?: unknown;
}

/** Scope + filters for a list over a table joined to `bookings b`: branch scope plus equality filters. */
function listWhere(principal: Principal, filters: Array<[string, string | undefined]>): { clause: string; params: unknown[] } {
  const params: unknown[] = [];
  const where: string[] = [];
  const scope = branchScopeClause(principal, 'b.branch_id', params, false);
  if (scope) where.push(scope);
  if (ownRecordsOnly(principal)) {
    params.push(principal.userId);
    where.push(`(${BOOKING_OWNER_SQL}) = $${params.length}`);
  }
  for (const [column, value] of filters) {
    if (value === undefined) continue;
    params.push(value);
    where.push(`${column} = $${params.length}`);
  }
  return { clause: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '', params };
}

async function pageOf<R, D>(
  principal: Principal,
  query: ListQuery,
  spec: { columns: string; from: string; sorts: Record<string, string>; fallback: string; alias: string },
  where: { clause: string; params: unknown[] },
  toDto: (rows: R[], tx: TxClient) => Promise<D[]>,
): Promise<Page<D>> {
  const { page, pageSize, limit, offset } = parsePagination(query);
  const sort = parseSort(query.sort, spec.sorts, { column: spec.fallback, direction: 'DESC' });
  return withTransaction(principal.orgId, async (tx) => {
    const total = await tx.query<{ n: string }>(`SELECT count(*) AS n FROM ${spec.from} ${where.clause}`, where.params);
    const rows = await tx.query<R & Record<string, unknown>>(
      `SELECT ${spec.columns} FROM ${spec.from} ${where.clause} ORDER BY ${sort.column} ${sort.direction}, ${spec.alias}.id LIMIT $${where.params.length + 1} OFFSET $${where.params.length + 2}`,
      [...where.params, limit, offset],
    );
    return { items: await toDto(rows.rows as R[], tx), page, pageSize, total: Number(total.rows[0].n) };
  });
}

/** Reads one row (with its booking branch) and proves it is in the Principal's branch scope; else 404. */
async function loadScoped<R extends { branch_id: string }>(
  tx: TxClient,
  principal: Principal,
  spec: { columns: string; from: string; alias: string; label: string },
  id: string,
  lock: boolean,
  action: 'documents.read' | 'documents.write',
): Promise<R> {
  const res = await tx.query<R>(
    `SELECT ${spec.columns} FROM ${spec.from} WHERE ${spec.alias}.id = $1${lock ? ` FOR UPDATE OF ${spec.alias}` : ''}`,
    [id],
  );
  const row = res.rows[0];
  if (!row) throw new AppError('NOT_FOUND', `${spec.label} not found`);
  assertInScope(principal, action, row.branch_id);
  if (ownRecordsOnly(principal)) {
    const own = await tx.query<{ owner: string | null }>(`SELECT ${BOOKING_OWNER_SQL} AS owner FROM ${spec.from} WHERE ${spec.alias}.id = $1`, [id]);
    if (own.rows[0]?.owner !== principal.userId) throw new AppError('NOT_FOUND', ` not found`);
  }
  return row;
}

/** A completed MQD is locked. */
function assertMqdEditable(m: { status: string; number: string }): void {
  if (m.status === 'Completed') {
    throw new AppError('BUSINESS_RULE', `MQD ${m.number} is completed and can no longer be edited`, { status: 'completed' });
  }
}
/** Once On Hire is saved (fields.onHireSaved = 'true'), its header, notes and sign-off can no longer change. */
const ON_HIRE_LOCKED_FIELDS = ['onHireSaved', 'onHireJA', 'onHireHirer', 'onHireDate', 'onHireHirerSign', 'leaserNote', 'hirerNote'];
function assertOnHireUnchanged(
  before: { fields: Record<string, unknown>; hirerName: string; reportDate: string; number: string },
  patch: { fields?: Record<string, unknown>; hirerName?: string; reportDate?: string },
): void {
  if (before.fields?.onHireSaved !== 'true') return;
  const changed: string[] = [];
  if (patch.hirerName !== undefined && patch.hirerName !== before.hirerName) changed.push('hirerName');
  if (patch.reportDate !== undefined && patch.reportDate !== before.reportDate) changed.push('reportDate');
  if (patch.fields) {
    for (const k of ON_HIRE_LOCKED_FIELDS) {
      if (String(patch.fields[k] ?? '') !== String(before.fields[k] ?? '')) changed.push(k);
    }
  }
  if (changed.length > 0) {
    throw new AppError('BUSINESS_RULE', `MQD ${before.number}: On Hire is saved and can no longer be edited`, { fields: 'on_hire_locked' });
  }
}
function assertFresh(actual: number, expected: number): void {
  if (actual !== expected) throw new AppError('STALE_VERSION', 'The record was changed by someone else; reload and retry');
}

function emptyPatch(patch: object): void {
  if (Object.keys(patch).length === 0) throw new AppError('VALIDATION_ERROR', 'No fields to update', { body: 'empty' });
}

/** Collection-scope check shared by MQD and TPS: HIRE has no collection note, COLLECTION has one of the same booking. */
async function assertScope(tx: TxClient, phase: Phase, bookingId: string, collectionNoteId: string | null | undefined): Promise<string | null> {
  if (phase === 'HIRE') {
    if (collectionNoteId) {
      throw new AppError('VALIDATION_ERROR', 'A HIRE report has no collection note', { collectionNoteId: 'not_allowed' });
    }
    return null;
  }
  if (!collectionNoteId) {
    throw new AppError('VALIDATION_ERROR', 'A COLLECTION report needs a collection note', { collectionNoteId: 'required' });
  }
  const res = await tx.query<{ booking_id: string }>('SELECT booking_id FROM collection_notes WHERE id = $1', [collectionNoteId]);
  if (!res.rows[0]) throw new AppError('VALIDATION_ERROR', 'Collection note not found', { collectionNoteId: 'not_found' });
  if (res.rows[0].booking_id !== bookingId) {
    throw new AppError('VALIDATION_ERROR', 'Collection note belongs to another booking', { collectionNoteId: 'booking_mismatch' });
  }
  return collectionNoteId;
}

async function existingReport(
  tx: TxClient, table: 'mqd_reports' | 'third_party_service_reports', bookingId: string, phase: Phase, noteId: string | null,
): Promise<string | undefined> {
  const res = await tx.query<{ id: string }>(
    `SELECT id FROM ${table} WHERE booking_id = $1 AND phase = $2 AND collection_note_id IS NOT DISTINCT FROM $3`,
    [bookingId, phase, noteId],
  );
  return res.rows[0]?.id;
}

function duplicate(message: string, existingId: string): never {
  throw new AppError('DUPLICATE', message, { bookingId: 'duplicate', existingId });
}

const PHASE_LABEL: Record<Phase, string> = { HIRE: 'On Hire (delivery)', COLLECTION: 'collection' };

/**
 * The duplicate MQD message names what is duplicated: the fleet, the booking, the phase and the existing MQD, e.g.
 * "Fleet XYZ-007 already has an On Hire (delivery) MQD for booking QT-20260012: HMQD-20260003. Open it instead."
 */
async function mqdDuplicateMessage(
  tx: TxClient, bookingId: string, phase: Phase, noteId: string | null,
): Promise<{ message: string; existingId: string | null }> {
  const r = await tx.query<{ fleet_no: string; reference: string; number: string | null; id: string | null; note_no: string | null }>(
    `SELECT m.fleet_no, b.reference, q.number, q.id, cn.number AS note_no
       FROM bookings b JOIN machines m ON m.org_id = b.org_id AND m.id = b.machine_id
       LEFT JOIN mqd_reports q ON q.booking_id = b.id AND q.phase = $2 AND q.collection_note_id IS NOT DISTINCT FROM $3
       LEFT JOIN collection_notes cn ON cn.id = $3
      WHERE b.id = $1`,
    [bookingId, phase, noteId],
  );
  const row = r.rows[0];
  if (!row) return { message: 'An MQD report already exists for this booking and phase', existingId: null };
  const scope = row.note_no ? ` and collection note ${row.note_no}` : '';
  const existing = row.number ? `: ${row.number}. Open it instead of creating a new one` : '';
  return {
    message: `Fleet ${row.fleet_no} already has an ${PHASE_LABEL[phase]} MQD for booking ${row.reference}${scope}${existing}.`,
    existingId: row.id,
  };
}

/** Off Hire details needed to complete an On Hire MQD (the On Hire ones are required when On Hire is saved). */
const OFF_HIRE_REQUIRED = ['offHireJA', 'offHireHirer', 'offHireDate'] as const;

/**
 * An On Hire MQD is completed in two steps: On Hire saved, then the Off Hire photos and details. Complete refuses it
 * until both are there. Collection MQDs (from a collection note) have no stages and complete as before.
 */
async function assertMqdCompletable(tx: TxClient, m: MqdReportDto): Promise<void> {
  if (m.phase !== 'HIRE') return;
  const f = m.fields ?? {};
  if (f.onHireSaved !== 'true') {
    throw new AppError('BUSINESS_RULE', `MQD ${m.number}: save the On Hire photos and details first`, { status: 'on_hire_not_saved' });
  }
  const missing: Record<string, string> = {};
  for (const k of OFF_HIRE_REQUIRED) if (String(f[k] ?? '').trim() === '') missing[k] = 'required';
  if (f.offHireHirerSign !== 'true') missing.offHireHirerSign = 'required';
  const photos = await tx.query("SELECT 1 FROM evidence_attachments WHERE mqd_report_id = $1 AND photo_role LIKE 'off\\_%' LIMIT 1", [m.id]);
  if ((photos.rowCount ?? 0) === 0) missing.offHirePhotos = 'required';
  if (Object.keys(missing).length > 0) {
    throw new AppError('BUSINESS_RULE', `MQD ${m.number}: upload the Off Hire photos and fill in the Off Hire details before completing`, missing);
  }
}

// ---------------------------------------------------------------- Delivery notes

interface DnRow {
  id: string; org_id: string; number: string; booking_id: string; booking_reference: string; branch_id: string; note_date: string;
  delivery_address: string; delivered_at: Date | null; received_by_name: string | null; driver_name: string | null;
  notes: string | null; fleet_no: string; customer_code: string; customer_name: string; qt_number: string | null; confirmed_at: Date | null; confirmed_by: string | null;
  confirmed_by_name: string | null; confirmation_method: 'QR_SCAN' | 'MANUAL' | null; poc_name: string | null; poc_phone: string | null;
  poc_email: string | null; asset_no: string; serial_no: string; machine_make: string; machine_model: string; agreement_no: string | null;
  hire_start_date: string; hire_end_date: string; created_at: Date; updated_at: Date; row_version: string;
}

/**
 * Delivery QR printed on the Delivery Note PDF:
 * `AXLEOPS-DN:<orgId>:<deliveryNoteId>:<QT number>:<delivery date YYYY-MM-DD>:<fleetNo>|<customer name, URL-encoded>`.
 * It carries the customer, fleet and quotation; the scan time is recorded by the server when the QR is scanned.
 * Notes printed before the customer was added have no `|<customer>` part and are still accepted.
 */
export const DN_QR_PREFIX = 'AXLEOPS-DN';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function deliveryQrPayload(
  orgId: string, noteId: string, qtNumber: string, deliveryDate: string, fleetNo: string, customerName: string,
): string {
  return `${DN_QR_PREFIX}:${orgId}:${noteId}:${qtNumber}:${deliveryDate}:${fleetNo}|${encodeURIComponent(Array.from(customerName).slice(0, 30).join(''))}`;
}
export interface ParsedDeliveryQr { orgId: string; noteId: string; qtNumber: string; deliveryDate: string; fleetNo: string; customerName?: string }
/**
 * Strict parse; the fleet number is the remainder (it may contain colons). A QR that is not a delivery note QR is
 * QR_INVALID. A delivery note QR of this company in the old layout (customer code, no date) must be printed again.
 */
export function parseDeliveryQr(raw: unknown): ParsedDeliveryQr {
  const bad = () => new AppError('QR_INVALID', 'This is not a delivery note QR code', { payload: 'qr_invalid' });
  if (typeof raw !== 'string' || raw.length > 1024 || !raw.startsWith(`${DN_QR_PREFIX}:`)) throw bad();
  let body = raw.slice(DN_QR_PREFIX.length + 1);
  let customerName: string | undefined;
  const bar = body.lastIndexOf('|');
  if (bar >= 0) {
    try { customerName = decodeURIComponent(body.slice(bar + 1)); } catch { throw bad(); }
    body = body.slice(0, bar);
  }
  const parts = body.split(':');
  if (parts.length < 4) throw bad();
  const [orgId, noteId, ...rest] = parts;
  if (!UUID_RE.test(orgId) || !UUID_RE.test(noteId)) throw bad();
  const [qtNumber, deliveryDate, ...fleet] = rest;
  const fleetNo = fleet.join(':');
  if (!qtNumber || qtNumber.trim() === '' || !DATE_RE.test(deliveryDate ?? '') || fleetNo.trim() === '') {
    throw new AppError('QR_INVALID', 'This delivery note QR is out of date; print the delivery note again', { payload: 'qr_mismatch' });
  }
  return { orgId: orgId.toLowerCase(), noteId: noteId.toLowerCase(), qtNumber, deliveryDate, fleetNo, customerName };
}

export interface DeliveryNoteDto {
  id: string;
  number: string;
  bookingId: string;
  bookingReference: string;
  noteDate: string;
  deliveryAddress: string;
  deliveredAt: string | null;
  receivedByName: string | null;
  driverName: string | null;
  notes: string | null;
  /** The machine and customer of the booking (printed in the QR). */
  fleetNo: string;
  customerName: string;
  customerCode: string;
  /** Quotation number of the booking's hire agreement; null for a booking without one. */
  qtNumber: string | null;
  /** Text to encode in the Delivery Note QR. */
  qrPayload: string;
  /** Set when the delivery was confirmed: a Site Supervisor scanned the QR, or someone pressed "Mark as delivered". */
  confirmedAt: string | null;
  confirmedByName: string | null;
  confirmationMethod: 'QR_SCAN' | 'MANUAL' | null;
  /** The quotation's POC (point of contact at the customer), printed on the note. */
  pocName: string | null;
  pocPhone: string | null;
  pocEmail: string | null;
  /** The booked machine and hire, printed on the note. */
  assetNo: string;
  serialNo: string;
  machineMake: string;
  machineModel: string;
  agreementNo: string | null;
  hireStartDate: string;
  hireEndDate: string;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

const DN_SPEC = {
  columns: `d.id, d.org_id, d.number, d.booking_id, b.reference AS booking_reference, b.branch_id,
    to_char(d.note_date, 'YYYY-MM-DD') AS note_date, d.delivery_address, d.delivered_at, d.received_by_name, d.driver_name, d.notes,
    m.fleet_no, c.customer_code, c.name AS customer_name, qt.quotation_no AS qt_number, d.confirmed_at, d.confirmed_by,
    (SELECT u.display_name FROM users u WHERE u.id = d.confirmed_by) AS confirmed_by_name, d.confirmation_method,
    qt.contact_name AS poc_name, qt.contact_phone AS poc_phone, qt.email AS poc_email, m.asset_no, m.serial_no,
    mm.make AS machine_make, mm.model AS machine_model, ha.agreement_no,
    to_char(b.start_date, 'YYYY-MM-DD') AS hire_start_date, to_char(b.end_date, 'YYYY-MM-DD') AS hire_end_date,
    d.created_at, d.updated_at, d.row_version`,
  from: `delivery_notes d JOIN bookings b ON b.org_id = d.org_id AND b.id = d.booking_id
    JOIN machines m ON m.org_id = b.org_id AND m.id = b.machine_id
    JOIN machine_models mm ON mm.org_id = m.org_id AND mm.id = m.model_id
    JOIN customers c ON c.org_id = b.org_id AND c.id = b.customer_id
    LEFT JOIN hire_agreements ha ON ha.org_id = b.org_id AND ha.id = b.hire_agreement_id
    LEFT JOIN quotations qt ON qt.org_id = ha.org_id AND qt.id = ha.quotation_id`,
  alias: 'd',
  label: 'Delivery note',
};

function dnToDto(r: DnRow): DeliveryNoteDto {
  return {
    id: r.id, number: r.number, bookingId: r.booking_id, bookingReference: r.booking_reference, noteDate: r.note_date,
    deliveryAddress: r.delivery_address, deliveredAt: iso(r.delivered_at), receivedByName: r.received_by_name,
    driverName: r.driver_name, notes: r.notes, fleetNo: r.fleet_no, customerName: r.customer_name, customerCode: r.customer_code,
    qtNumber: r.qt_number,
    qrPayload: deliveryQrPayload(r.org_id, r.id, r.qt_number ?? r.booking_reference, r.note_date, r.fleet_no, r.customer_name),
    confirmedAt: iso(r.confirmed_at), confirmedByName: r.confirmed_by_name, confirmationMethod: r.confirmation_method,
    pocName: r.poc_name, pocPhone: r.poc_phone, pocEmail: r.poc_email, assetNo: r.asset_no, serialNo: r.serial_no,
    machineMake: r.machine_make, machineModel: r.machine_model, agreementNo: r.agreement_no,
    hireStartDate: r.hire_start_date, hireEndDate: r.hire_end_date,
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(), rowVersion: Number(r.row_version),
  };
}

const dnCreate = z
  .object({
    quotationId: z.uuid(),
    noteDate: isoDate.optional(),
    deliveryAddress: text(500).optional(),
    receivedByName: nullableText(200).optional(),
    driverName: nullableText(200).optional(),
    notes: noteText.optional(),
  })
  .strict();

const dnPatch = z
  .object({
    receivedByName: nullableText(200),
    driverName: nullableText(200),
    notes: noteText,
  })
  .partial()
  .strict();

const DN_COLUMN: Record<string, string> = {
  receivedByName: 'received_by_name', driverName: 'driver_name', notes: 'notes',
};

const dnList = z.object({
  bookingId: z.uuid().optional(), page: z.unknown().optional(), pageSize: z.unknown().optional(), sort: z.unknown().optional(),
});

// ---------------------------------------------------------------- MQD reports

interface MqdRow {
  id: string; number: string; booking_id: string; booking_reference: string; branch_id: string; collection_note_id: string | null;
  phase: Phase; report_date: string; hirer_name: string; form_schema_version: string; fields: Record<string, unknown>;
  notes: string | null; completed_at: Date | null; completed_by_name: string | null; created_at: Date; updated_at: Date; row_version: string;
}

export interface MqdReportDto {
  id: string;
  number: string;
  bookingId: string;
  bookingReference: string;
  collectionNoteId: string | null;
  phase: Phase;
  reportDate: string;
  hirerName: string;
  formSchemaVersion: string;
  fields: Record<string, unknown>;
  notes: string | null;
  /** Draft: saved and still editable. Completed: locked; no edits and no new photos. */
  status: 'Draft' | 'Completed';
  completedAt: string | null;
  completedByName: string | null;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

const MQD_SPEC = {
  columns: `m.id, m.number, m.booking_id, b.reference AS booking_reference, b.branch_id, m.collection_note_id, m.phase,
    to_char(m.report_date, 'YYYY-MM-DD') AS report_date, m.hirer_name, m.form_schema_version, m.fields, m.notes,
    m.completed_at, (SELECT u.display_name FROM users u WHERE u.id = m.completed_by) AS completed_by_name,
    m.created_at, m.updated_at, m.row_version`,
  from: 'mqd_reports m JOIN bookings b ON b.org_id = m.org_id AND b.id = m.booking_id',
  alias: 'm',
  label: 'MQD report',
};

function mqdToDto(r: MqdRow): MqdReportDto {
  return {
    id: r.id, number: r.number, bookingId: r.booking_id, bookingReference: r.booking_reference,
    collectionNoteId: r.collection_note_id, phase: r.phase, reportDate: r.report_date, hirerName: r.hirer_name,
    formSchemaVersion: r.form_schema_version, fields: r.fields, notes: r.notes,
    status: r.completed_at ? 'Completed' : 'Draft', completedAt: iso(r.completed_at), completedByName: r.completed_by_name,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(), rowVersion: Number(r.row_version),
  };
}

/** The questionnaire answers: a JSON object of bounded size. Its shape is owned by the versioned form schema. */
const fieldsObject = z
  .record(z.string(), z.unknown())
  .refine((v) => JSON.stringify(v).length <= 200_000, 'too large');

const mqdCreate = z
  .object({
    bookingId: z.uuid(),
    phase: z.enum(PHASES),
    collectionNoteId: z.union([z.uuid(), z.null()]).optional(),
    reportDate: isoDate.optional(),
    hirerName: text(200),
    formSchemaVersion: text(50),
    fields: fieldsObject,
    notes: noteText.optional(),
  })
  .strict();

const mqdPatch = z
  .object({ fields: fieldsObject, notes: noteText, hirerName: text(200), reportDate: isoDate, formSchemaVersion: text(50) })
  .partial()
  .strict();

const MQD_COLUMN: Record<string, string> = {
  fields: 'fields', notes: 'notes', hirerName: 'hirer_name', reportDate: 'report_date', formSchemaVersion: 'form_schema_version',
};

const reportList = z.object({
  bookingId: z.uuid().optional(),
  phase: z.enum(PHASES).optional(),
  collectionNoteId: z.uuid().optional(),
  page: z.unknown().optional(), pageSize: z.unknown().optional(), sort: z.unknown().optional(),
});

// ---------------------------------------------------------------- Third-party service reports

const SERVICE_TYPES = ['Transport', 'Crane', 'Escort', 'Inspection', 'Cleaning', 'Other'] as const;

interface TpsRow {
  id: string; number: string; booking_id: string; booking_reference: string; branch_id: string; collection_note_id: string | null;
  phase: Phase; currency_code: string; notes: string | null; approved_by: string | null; approved_name: string | null;
  signature_text: string | null; total_amount: string; created_at: Date; updated_at: Date; row_version: string;
}

interface TpsLineRow {
  id: string; report_id: string; line_no: number; provider: string; service_type: string; description: string;
  service_date: string; external_reference: string; quantity: string; rate: string; amount: string;
}

export interface ServiceLineDto {
  id: string;
  lineNo: number;
  provider: string;
  serviceType: (typeof SERVICE_TYPES)[number];
  description: string;
  serviceDate: string;
  externalReference: string;
  quantity: string;
  rate: string;
  amount: string;
}

export interface ServiceReportDto {
  id: string;
  number: string;
  bookingId: string;
  bookingReference: string;
  collectionNoteId: string | null;
  phase: Phase;
  currencyCode: string;
  notes: string | null;
  approvedBy: string | null;
  approvedName: string | null;
  signatureText: string | null;
  totalAmount: string;
  lines: ServiceLineDto[];
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}

const TPS_SPEC = {
  columns: `t.id, t.number, t.booking_id, b.reference AS booking_reference, b.branch_id, t.collection_note_id, t.phase, t.currency_code,
    t.notes, t.approved_by, t.approved_name, t.signature_text, t.total_amount, t.created_at, t.updated_at, t.row_version`,
  from: 'third_party_service_reports t JOIN bookings b ON b.org_id = t.org_id AND b.id = t.booking_id',
  alias: 't',
  label: 'Service report',
};

async function tpsToDtos(tx: TxClient, rows: TpsRow[]): Promise<ServiceReportDto[]> {
  const byReport = new Map<string, ServiceLineDto[]>();
  if (rows.length > 0) {
    const lines = await tx.query<TpsLineRow>(
      `SELECT id, report_id, line_no, provider, service_type, description, to_char(service_date, 'YYYY-MM-DD') AS service_date,
              external_reference, quantity, rate, amount
         FROM third_party_service_lines WHERE report_id = ANY($1::uuid[]) ORDER BY report_id, line_no`,
      [rows.map((r) => r.id)],
    );
    for (const l of lines.rows) {
      const list = byReport.get(l.report_id) ?? [];
      list.push({
        id: l.id, lineNo: l.line_no, provider: l.provider, serviceType: l.service_type as ServiceLineDto['serviceType'],
        description: l.description, serviceDate: l.service_date, externalReference: l.external_reference,
        quantity: l.quantity, rate: l.rate, amount: l.amount,
      });
      byReport.set(l.report_id, list);
    }
  }
  return rows.map((r) => ({
    id: r.id, number: r.number, bookingId: r.booking_id, bookingReference: r.booking_reference,
    collectionNoteId: r.collection_note_id, phase: r.phase, currencyCode: r.currency_code, notes: r.notes,
    approvedBy: r.approved_by, approvedName: r.approved_name, signatureText: r.signature_text, totalAmount: r.total_amount,
    lines: byReport.get(r.id) ?? [], createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
    rowVersion: Number(r.row_version),
  }));
}

const lineInput = z
  .object({
    provider: text(200),
    serviceType: z.enum(SERVICE_TYPES),
    description: text(1000),
    serviceDate: isoDate,
    externalReference: z.string().trim().max(200).default(''),
    quantity: decimal(12, 6).refine((v) => new Money(v).gt(0), 'must be positive'),
    rate: decimal(14, 6),
  })
  .strict();
type LineInput = z.infer<typeof lineInput>;

const linesInput = z.array(lineInput).max(200);

const tpsCreate = z
  .object({
    bookingId: z.uuid(),
    phase: z.enum(PHASES),
    collectionNoteId: z.union([z.uuid(), z.null()]).optional(),
    currencyCode: z.string().regex(/^[A-Z]{3}$/).optional(),
    notes: noteText.optional(),
    approvedName: nullableText(200).optional(),
    signatureText: nullableText(200).optional(),
    lines: linesInput.default([]),
  })
  .strict();

const tpsPatch = z
  .object({
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    notes: noteText,
    approvedName: nullableText(200),
    signatureText: nullableText(200),
    lines: linesInput,
  })
  .partial()
  .strict();

const TPS_COLUMN: Record<string, string> = {
  currencyCode: 'currency_code', notes: 'notes', approvedName: 'approved_name', signatureText: 'signature_text',
};

/** amount = quantity x rate and total = sum of amounts, in decimal arithmetic at the column scale. The client never sends them. */
export function computeServiceLines(lines: readonly LineInput[]): { amounts: string[]; total: string } {
  let total = new Money(0);
  const amounts = lines.map((l, i) => {
    const amount = new Money(l.quantity).times(new Money(l.rate)).toDecimalPlaces(AMOUNT_SCALE);
    if (amount.gte(MAX_AMOUNT)) {
      throw new AppError('VALIDATION_ERROR', 'Line amount is too large', { [`lines.${i}.amount`]: 'too_large' });
    }
    total = total.plus(amount);
    return amount.toFixed(AMOUNT_SCALE);
  });
  if (total.gte(MAX_AMOUNT)) throw new AppError('VALIDATION_ERROR', 'Total amount is too large', { lines: 'total_too_large' });
  return { amounts, total: total.toFixed(AMOUNT_SCALE) };
}

async function replaceLines(tx: TxClient, principal: Principal, reportId: string, lines: readonly LineInput[], amounts: readonly string[]): Promise<void> {
  await tx.query('DELETE FROM third_party_service_lines WHERE report_id = $1', [reportId]);
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    await tx.query(
      `INSERT INTO third_party_service_lines (org_id, report_id, line_no, provider, service_type, description, service_date,
                                              external_reference, quantity, rate, amount, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
      [principal.orgId, reportId, i + 1, l.provider, l.serviceType, l.description, l.serviceDate, l.externalReference,
        l.quantity, l.rate, amounts[i], principal.userId],
    );
  }
}

/** Mutable-document report endpoints: Delivery Notes, MQD reports and third-party service reports (documents.read / documents.write). */
const dmy = (iso: string): string => `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`;
/**
 * The planner booking of a quotation for a delivery note. Checks the quotation (Awaiting or Won, hire agreement with fleet and
 * dates) and the delivery date (must be the hire start date). Uses the quotation's live booking; if there is none, creates it
 * (status Allocated, the quotation's fleet and dates, reference = QT number) in the caller's transaction.
 */
async function bookingForQuotation(
  tx: TxClient,
  principal: Principal,
  input: { quotationId: string; noteDate?: string; deliveryAddress?: string },
  correlationId: string,
): Promise<{ bookingId: string; startDate: string }> {
  const q = await tx.query<{
    id: string; branch_id: string | null; customer_id: string; phase: string; sales_user_id: string | null; contact_phone: string | null;
  }>('SELECT id, branch_id, customer_id, phase, sales_user_id, contact_phone FROM quotations WHERE id = $1 FOR UPDATE', [input.quotationId]);
  const quotation = q.rows[0];
  if (!quotation) throw new AppError('VALIDATION_ERROR', 'Quotation not found', { quotationId: 'not_found' });
  assertInScope(principal, 'documents.write', quotation.branch_id);
  if (ownRecordsOnly(principal) && quotation.sales_user_id !== principal.userId) {
    throw new AppError('VALIDATION_ERROR', 'Quotation not found', { quotationId: 'not_found' });
  }
  if (quotation.phase === 'LOST') {
    throw new AppError('BUSINESS_RULE', 'A Lost quotation cannot be delivered; reopen it first', { quotationId: 'phase' });
  }
  const a = await tx.query<{
    id: string; machine_id: string | null; serial_number: string | null; delivery_location: string | null;
    hire_start_date: string | null; hire_end_date: string | null;
  }>(
    `SELECT id, machine_id, serial_number, delivery_location, to_char(hire_start_date, 'YYYY-MM-DD') AS hire_start_date,
            to_char(hire_end_date, 'YYYY-MM-DD') AS hire_end_date
       FROM hire_agreements WHERE quotation_id = $1 AND status <> 'Cancelled' FOR UPDATE`,
    [quotation.id],
  );
  const agreement = a.rows[0];
  if (!agreement || !agreement.hire_start_date || !agreement.hire_end_date) {
    throw new AppError('BUSINESS_RULE', 'Fill in the hire agreement (fleet and hire dates) before raising a delivery note', {
      quotationId: 'agreement_incomplete',
    });
  }
  if (input.noteDate !== undefined && input.noteDate !== agreement.hire_start_date) {
    throw new AppError('VALIDATION_ERROR', `Delivery date must be the hire start date (${dmy(agreement.hire_start_date)})`, {
      noteDate: 'must_equal_hire_start',
    });
  }
  const live = await tx.query<{ id: string }>(
    `SELECT id FROM bookings WHERE hire_agreement_id = $1 AND status NOT IN ('Cancelled', 'Returned') ORDER BY created_at LIMIT 1`,
    [agreement.id],
  );
  if (live.rows[0]) return { bookingId: live.rows[0].id, startDate: agreement.hire_start_date };
  // No booking yet: the planner booking is created here, so the user needs the planner permission.
  if (authorize(principal, 'bookings.write') !== 'allow') {
    throw new AppError('FORBIDDEN', 'The quotation has no planner booking yet and you cannot create one; ask the planner', {
      quotationId: 'no_booking',
    });
  }
  let machineId = agreement.machine_id;
  if (!machineId && agreement.serial_number) {
    const m = await tx.query<{ id: string }>('SELECT id FROM machines WHERE serial_no = $1', [agreement.serial_number]);
    machineId = m.rows[0]?.id ?? null;
  }
  if (!machineId) {
    throw new AppError('BUSINESS_RULE', 'The hire agreement has no fleet; choose the fleet in the hire agreement first', {
      quotationId: 'no_fleet',
    });
  }
  const c = await tx.query<{ address: string; phone: string }>('SELECT address, phone FROM customers WHERE id = $1', [quotation.customer_id]);
  const address = (input.deliveryAddress ?? agreement.delivery_location ?? c.rows[0]?.address ?? '').slice(0, 500);
  const phone = (quotation.contact_phone ?? c.rows[0]?.phone ?? '').slice(0, 50);
  const bookingId = await createAllocatedBookingForAgreement(tx, principal, {
    hireAgreementId: agreement.id, customerId: quotation.customer_id, machineId, startDate: agreement.hire_start_date,
    endDate: agreement.hire_end_date, deliveryAddress: address, contactPhone: phone,
  }, correlationId);
  return { bookingId, startDate: agreement.hire_start_date };
}/**
 * Marks a delivery note Delivered (now, by the caller), starts the hire of its booking (fleet On Hire, quotation Won) and
 * records the audit event, in the caller's transaction. `check` runs on the locked note first (QR match or row version).
 * An already delivered note, or a refused start hire, changes nothing.
 */
async function confirmDelivery(
  tx: TxClient,
  principal: Principal,
  noteId: string,
  correlationId: string,
  opts: { method: 'QR_SCAN' | 'MANUAL'; field: string; check: (before: DeliveryNoteDto) => void; auditAfter: Record<string, unknown> },
): Promise<DeliveryNoteDto> {
  const before = dnToDto(await loadScoped<DnRow>(tx, principal, DN_SPEC, noteId, true, 'documents.write'));
  if (before.confirmedAt) {
    throw new AppError('BUSINESS_RULE', `Delivery ${before.number} is already delivered`, { [opts.field]: 'already_delivered' });
  }
  opts.check(before);
  await tx.query(
    `UPDATE delivery_notes SET confirmed_at = now(), confirmed_by = $2, delivered_at = now(), confirmation_method = $3,
            updated_at = now(), updated_by = $2, row_version = row_version + 1
      WHERE id = $1`,
    [before.id, principal.userId, opts.method],
  );
  const hire = await startHireInTx(tx, principal, before.bookingId, {
    source: opts.method === 'QR_SCAN' ? 'DELIVERY_SCAN' : 'DELIVERY_CONFIRMED',
    sourceKey: `${opts.method === 'QR_SCAN' ? 'delivery_scan' : 'delivery_confirmed'}:${before.id}`,
    correlationId,
  });
  const after = dnToDto(await loadScoped<DnRow>(tx, principal, DN_SPEC, before.id, false, 'documents.write'));
  await recordAudit(tx, principal.orgId, {
    actorUserId: principal.userId, action: 'delivery_note.confirmed', entityType: 'delivery_note', entityId: after.id,
    correlationId, reason: opts.method === 'QR_SCAN' ? 'QR scan' : 'Marked as delivered',
    before: { confirmedAt: null, deliveredAt: before.deliveredAt },
    after: {
      confirmedAt: after.confirmedAt, deliveredAt: after.deliveredAt, confirmationMethod: opts.method, customer: after.customerName,
      ...opts.auditAfter, bookingStatus: hire.booking.status, quotationWon: hire.quotationWon,
    },
  });
  return after;
}

/** An Awaiting or Tender quotation becomes Won when its delivery note is raised (history source SYSTEM, audited). */
async function winQuotationForDeliveryNote(
  tx: TxClient, principal: Principal, quotationId: string, dnNumber: string, correlationId: string,
): Promise<void> {
  const q = await tx.query<{ phase: string }>('SELECT phase FROM quotations WHERE id = $1 FOR UPDATE', [quotationId]);
  const phase = q.rows[0]?.phase;
  if (phase !== 'AWAITING' && phase !== 'TENDER') return;
  await tx.query(
    `UPDATE quotations SET phase = 'WON', won_at = now(), updated_at = now(), updated_by = $2, row_version = row_version + 1 WHERE id = $1`,
    [quotationId, principal.userId],
  );
  const reason = `Automatic: delivery note ${dnNumber} raised`;
  await tx.query(
    `INSERT INTO quotation_phase_history (org_id, quotation_id, from_phase, to_phase, actor_user_id, reason, source, source_key, created_by)
     VALUES ($1, $2, $3, 'WON', $4, $5, 'SYSTEM', $6, $4)
     ON CONFLICT (org_id, source_key) DO NOTHING`,
    [principal.orgId, quotationId, phase, principal.userId, reason, `delivery_note:${dnNumber}`],
  );
  await recordAudit(tx, principal.orgId, {
    actorUserId: principal.userId, action: 'quotation.won_automatic', entityType: 'quotation', entityId: quotationId,
    correlationId, reason, before: { phase }, after: { phase: 'WON' },
  });
}

export function reportsRouter(): Router {
  const router = Router();

  // ------------------------------------------------------------ Delivery notes
  router.get('/delivery-notes', async (req, res) => {
    const principal = principalWith(req, 'documents.read');
    const query = parseQuery(req, dnList);
    res.json(
      await pageOf<DnRow, DeliveryNoteDto>(
        principal, query,
        { ...DN_SPEC, sorts: { createdAt: 'd.created_at', number: 'd.number', noteDate: 'd.note_date' }, fallback: 'd.created_at' },
        listWhere(principal, [['d.booking_id', query.bookingId]]),
        async (rows) => rows.map(dnToDto),
      ),
    );
  });

  // Quotations for a new delivery note: every quotation except Lost ones. `available` is false (with `reason`) when the note
  // cannot be raised yet: no fleet or hire dates in the hire agreement, or a delivery note already exists. The fleet is the one
  // of the quotation's live booking, else the agreement's own fleet, else the machine with the agreement's serial number.
  router.get('/delivery-notes/quotations', async (req, res) => {
    const principal = principalWith(req, 'documents.read');
    const params: unknown[] = [];
    const where = ["q.phase <> 'LOST'"];
    const scope = branchScopeClause(principal, 'q.branch_id', params, true);
    if (scope) where.push(scope);
    if (ownRecordsOnly(principal)) {
      params.push(principal.userId);
      where.push(`q.sales_user_id = $${params.length}`);
    }
    const rows = await withTransaction(principal.orgId, (tx) =>
      tx.query<{
        quotation_id: string; quotation_no: string; phase: string; customer_name: string; fleet_no: string | null;
        hire_start_date: string | null; hire_end_date: string | null; delivery_address: string | null; dn_number: string | null;
      }>(
        `SELECT q.id AS quotation_id, q.quotation_no, q.phase, c.name AS customer_name, m.fleet_no,
                to_char(ha.hire_start_date, 'YYYY-MM-DD') AS hire_start_date, to_char(ha.hire_end_date, 'YYYY-MM-DD') AS hire_end_date,
                COALESCE(lb.delivery_address, ha.delivery_location) AS delivery_address, dn.number AS dn_number
           FROM quotations q
           JOIN customers c ON c.org_id = q.org_id AND c.id = q.customer_id
           LEFT JOIN hire_agreements ha ON ha.org_id = q.org_id AND ha.quotation_id = q.id AND ha.status <> 'Cancelled'
           LEFT JOIN LATERAL (SELECT lb.machine_id, lb.delivery_address FROM bookings lb
                               WHERE lb.hire_agreement_id = ha.id AND lb.status NOT IN ('Cancelled', 'Returned')
                               ORDER BY lb.created_at LIMIT 1) lb ON true
           LEFT JOIN machines m ON m.org_id = q.org_id AND m.id = COALESCE(
                  lb.machine_id, ha.machine_id,
                  (SELECT sm.id FROM machines sm WHERE sm.org_id = ha.org_id AND sm.serial_no = ha.serial_number))
           LEFT JOIN LATERAL (SELECT d.number FROM delivery_notes d JOIN bookings db ON db.org_id = d.org_id AND db.id = d.booking_id
                               WHERE db.hire_agreement_id = ha.id ORDER BY d.created_at LIMIT 1) dn ON true
          WHERE ${where.join(' AND ')}
          ORDER BY q.quotation_no DESC`,
        params,
      ),
    );
    res.json({
      items: rows.rows.map((r) => {
        const reason = r.dn_number ? `has delivery note ${r.dn_number}`
          : !r.hire_start_date || !r.hire_end_date ? 'fill in the hire agreement dates first'
            : !r.fleet_no ? 'choose the fleet in the hire agreement first' : null;
        return {
          quotationId: r.quotation_id, quotationNo: r.quotation_no, phase: r.phase, customerName: r.customer_name, fleetNo: r.fleet_no,
          hireStartDate: r.hire_start_date, hireEndDate: r.hire_end_date, deliveryAddress: r.delivery_address,
          available: reason === null, reason,
        };
      }),
    });
  });
  router.get('/delivery-notes/:id', async (req, res) => {
    const principal = principalWith(req, 'documents.read');
    const id = uuidParam(req);
    const dto = dnToDto(await withTransaction(principal.orgId, (tx) => loadScoped<DnRow>(tx, principal, DN_SPEC, id, false, 'documents.read')));
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  router.post('/delivery-notes', requireAction('documents.write'), idempotencyMiddleware({ required: true }), async (req, res) => {
    const principal = principalWith(req, 'documents.write');
    const input = dnCreate.parse(req.body ?? {});
    const ctx = getIdempotency(res);
    let result;
    try {
      result = await withTransaction(principal.orgId, (tx) =>
        runIdempotent(tx, principal.orgId, 'delivery_notes.create', ctx, async () => {
          const target = await bookingForQuotation(tx, principal, input, req.correlationId);
          const booking = await loadBooking(tx, principal, target.bookingId, 'documents.write');
          const dup = await tx.query<{ id: string }>('SELECT id FROM delivery_notes WHERE booking_id = $1', [booking.id]);
          if (dup.rows[0]) duplicate('This quotation already has a delivery note', dup.rows[0].id);
          const number = await allocateNumber(tx, principal.orgId, 'DN');
          const ins = await tx.query<{ id: string }>(
            `INSERT INTO delivery_notes (org_id, number, booking_id, note_date, delivery_address, received_by_name,
                                         driver_name, notes, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING id`,
            [principal.orgId, number, booking.id, target.startDate, input.deliveryAddress ?? booking.deliveryAddress,
              input.receivedByName ?? null, input.driverName ?? null, input.notes ?? null, principal.userId],
          );
          const dto = dnToDto(await loadScoped<DnRow>(tx, principal, DN_SPEC, ins.rows[0].id, false, 'documents.write'));
          await recordAudit(tx, principal.orgId, {
            actorUserId: principal.userId, action: 'delivery_note.created', entityType: 'delivery_note', entityId: dto.id,
            correlationId: req.correlationId, after: dto,
          });
          // Raising a delivery note for a quotation wins it, in the same transaction.
          await winQuotationForDeliveryNote(tx, principal, input.quotationId, dto.number, req.correlationId);
          return { status: 201, body: dto };
        }),
      );
    } catch (err) {
      mapUniqueViolation(err, { uq_delivery_notes_booking: 'quotationId' }, 'This quotation already has a delivery note');
    }
    res.status(result.status).json(result.body);
  });
  // Site Supervisor scans the Delivery Note QR at the customer site. One scan marks the note Delivered (time and supervisor),
  // puts the fleet On Hire in the planner and makes the quotation Won (the same start-hire step as Planner and Gate OUT).
  // If start hire is refused, the whole scan is refused and nothing changes.
  router.post('/delivery-notes/confirm-scan', requireAction('documents.write'), requireAction('bookings.start_hire'), async (req, res) => {
    const principal = principalWith(req, 'documents.write');
    const { payload } = z.object({ payload: z.string().max(1024) }).strict().parse(req.body ?? {});
    const qr = parseDeliveryQr(payload);
    // Another company's QR is answered exactly like an unknown one.
    if (qr.orgId !== principal.orgId) throw new AppError('QR_INVALID', 'This QR code is not for your company', { payload: 'qr_invalid' });
    const dto = await withTransaction(principal.orgId, (tx) =>
      confirmDelivery(tx, principal, qr.noteId, req.correlationId, {
        method: 'QR_SCAN',
        field: 'payload',
        check: (before) => {
          // Notes printed before the customer was added to the QR carry the same text without the |customer part.
          const legacyPayload = before.qrPayload.slice(0, before.qrPayload.lastIndexOf('|'));
          if (payload !== before.qrPayload && payload !== legacyPayload) {
            throw new AppError('QR_INVALID', 'The delivery note changed after it was printed (quotation, date or fleet); print the delivery note again', {
              payload: 'qr_mismatch',
            });
          }
        },
        auditAfter: { qtNumber: qr.qtNumber, deliveryDate: qr.deliveryDate, fleetNo: qr.fleetNo },
      }),
    );
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });
  // "Mark as delivered" in the Delivery Note screen, after the user confirmed the company and date in a popup. Same effect
  // as the QR scan (Delivered, fleet On Hire, quotation Won), all or nothing. If-Match carries the version the user saw.
  router.post('/delivery-notes/:id/deliver', requireAction('documents.write'), requireAction('bookings.start_hire'), async (req, res) => {
    const principal = principalWith(req, 'documents.write');
    const id = uuidParam(req);
    const expected = parseIfMatch(req.headers['if-match']);
    z.object({}).strict().parse(req.body ?? {});
    const dto = await withTransaction(principal.orgId, (tx) =>
      confirmDelivery(tx, principal, id, req.correlationId, {
        method: 'MANUAL',
        field: 'id',
        check: (before) => assertFresh(before.rowVersion, expected),
        auditAfter: {},
      }),
    );
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });
  router.patch('/delivery-notes/:id', async (req, res) => {
    const principal = principalWith(req, 'documents.write');
    const id = uuidParam(req);
    const expected = parseIfMatch(req.headers['if-match']);
    const patch = dnPatch.parse(req.body ?? {});
    emptyPatch(patch);
    const dto = await withTransaction(principal.orgId, async (tx) => {
      const before = dnToDto(await loadScoped<DnRow>(tx, principal, DN_SPEC, id, true, 'documents.write'));
      assertFresh(before.rowVersion, expected);
      const set: Record<string, unknown> = { updated_at: new Date(), updated_by: principal.userId };
      for (const [k, v] of Object.entries(patch)) set[DN_COLUMN[k]] = v;
      await versionedUpdate(tx, { table: 'delivery_notes', orgId: principal.orgId, id, expectedVersion: expected, set });
      const after = dnToDto(await loadScoped<DnRow>(tx, principal, DN_SPEC, id, false, 'documents.write'));
      const keys = Object.keys(patch);
      await recordAudit(tx, principal.orgId, {
        actorUserId: principal.userId, action: 'delivery_note.updated', entityType: 'delivery_note', entityId: id,
        correlationId: req.correlationId, before: pick(before, keys), after: pick(after, keys),
      });
      return after;
    });
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  // ------------------------------------------------------------ MQD reports
  router.get('/mqd-reports', async (req, res) => {
    const principal = principalWith(req, 'documents.read');
    const query = parseQuery(req, reportList);
    res.json(
      await pageOf<MqdRow, MqdReportDto>(
        principal, query,
        { ...MQD_SPEC, sorts: { createdAt: 'm.created_at', number: 'm.number', reportDate: 'm.report_date' }, fallback: 'm.created_at' },
        listWhere(principal, [['m.booking_id', query.bookingId], ['m.phase', query.phase], ['m.collection_note_id', query.collectionNoteId]]),
        async (rows) => rows.map(mqdToDto),
      ),
    );
  });

  router.get('/mqd-reports/:id', async (req, res) => {
    const principal = principalWith(req, 'documents.read');
    const id = uuidParam(req);
    const dto = mqdToDto(await withTransaction(principal.orgId, (tx) => loadScoped<MqdRow>(tx, principal, MQD_SPEC, id, false, 'documents.read')));
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  const mqdDuplicates = { uq_mqd_reports_scope_no_note: 'bookingId', uq_mqd_reports_scope_note: 'collectionNoteId' };
  router.post('/mqd-reports', requireAction('documents.write'), idempotencyMiddleware({ required: true }), async (req, res) => {
    const principal = principalWith(req, 'documents.write');
    const input = mqdCreate.parse(req.body ?? {});
    const ctx = getIdempotency(res);
    let result;
    try {
      result = await withTransaction(principal.orgId, (tx) =>
        runIdempotent(tx, principal.orgId, 'mqd_reports.create', ctx, async () => {
          const booking = await loadBooking(tx, principal, input.bookingId, 'documents.write');
          const noteId = await assertScope(tx, input.phase, booking.id, input.collectionNoteId);
          const dupId = await existingReport(tx, 'mqd_reports', booking.id, input.phase, noteId);
          if (dupId) duplicate((await mqdDuplicateMessage(tx, booking.id, input.phase, noteId)).message, dupId);
          const number = await allocateNumber(tx, principal.orgId, input.phase === 'HIRE' ? 'HMQD' : 'MQD');
          const ins = await tx.query<{ id: string }>(
            `INSERT INTO mqd_reports (org_id, number, booking_id, collection_note_id, phase, report_date, hirer_name,
                                      form_schema_version, fields, notes, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $11) RETURNING id`,
            [principal.orgId, number, booking.id, noteId, input.phase, input.reportDate ?? (await companyToday(tx, principal.orgId)), input.hirerName,
              input.formSchemaVersion, JSON.stringify(input.fields), input.notes ?? null, principal.userId],
          );
          const dto = mqdToDto(await loadScoped<MqdRow>(tx, principal, MQD_SPEC, ins.rows[0].id, false, 'documents.write'));
          await recordAudit(tx, principal.orgId, {
            actorUserId: principal.userId, action: 'mqd_report.created', entityType: 'mqd_report', entityId: dto.id,
            correlationId: req.correlationId, after: { ...dto, fields: undefined },
          });
          return { status: 201, body: dto };
        }),
      );
    } catch (err) {
      // Two creates at the same time: the unique index stops the second; name what it collided with.
      if (pgError(err).code === '23505' && Object.keys(mqdDuplicates).includes(pgError(err).constraint ?? '')) {
        const dup = await withTransaction(principal.orgId, async (tx) => {
          const noteId = input.phase === 'COLLECTION' ? input.collectionNoteId ?? null : null;
          return mqdDuplicateMessage(tx, input.bookingId, input.phase, noteId);
        });
        throw new AppError('DUPLICATE', dup.message, { bookingId: 'duplicate', ...(dup.existingId ? { existingId: dup.existingId } : {}) });
      }
      throw err;
    }
    res.status(result.status).json(result.body);
  });

  router.patch('/mqd-reports/:id', async (req, res) => {
    const principal = principalWith(req, 'documents.write');
    const id = uuidParam(req);
    const expected = parseIfMatch(req.headers['if-match']);
    const patch = mqdPatch.parse(req.body ?? {});
    emptyPatch(patch);
    const dto = await withTransaction(principal.orgId, async (tx) => {
      const before = mqdToDto(await loadScoped<MqdRow>(tx, principal, MQD_SPEC, id, true, 'documents.write'));
      assertMqdEditable(before);
      assertOnHireUnchanged(before, patch);
      assertFresh(before.rowVersion, expected);
      const set: Record<string, unknown> = { updated_at: new Date(), updated_by: principal.userId };
      for (const [k, v] of Object.entries(patch)) set[MQD_COLUMN[k]] = k === 'fields' ? JSON.stringify(v) : v;
      await versionedUpdate(tx, { table: 'mqd_reports', orgId: principal.orgId, id, expectedVersion: expected, set });
      const after = mqdToDto(await loadScoped<MqdRow>(tx, principal, MQD_SPEC, id, false, 'documents.write'));
      const keys = Object.keys(patch).filter((k) => k !== 'fields');
      await recordAudit(tx, principal.orgId, {
        actorUserId: principal.userId, action: 'mqd_report.updated', entityType: 'mqd_report', entityId: id,
        correlationId: req.correlationId,
        before: { ...pick(before, keys), fieldsChanged: patch.fields !== undefined },
        after: pick(after, keys),
      });
      return after;
    });
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  // Complete: locks the MQD. Afterwards the server refuses edits and new photos.
  router.post('/mqd-reports/:id/complete', requireAction('documents.write'), async (req, res) => {
    const principal = principalWith(req, 'documents.write');
    const id = uuidParam(req);
    const expected = parseIfMatch(req.headers['if-match']);
    const dto = await withTransaction(principal.orgId, async (tx) => {
      const before = mqdToDto(await loadScoped<MqdRow>(tx, principal, MQD_SPEC, id, true, 'documents.write'));
      if (before.status === 'Completed') {
        throw new AppError('BUSINESS_RULE', `MQD ${before.number} is already completed`, { status: 'already_completed' });
      }
      assertFresh(before.rowVersion, expected);
      await assertMqdCompletable(tx, before);
      await tx.query(
        `UPDATE mqd_reports SET completed_at = now(), completed_by = $2, updated_at = now(), updated_by = $2, row_version = row_version + 1
          WHERE id = $1`,
        [id, principal.userId],
      );
      const after = mqdToDto(await loadScoped<MqdRow>(tx, principal, MQD_SPEC, id, false, 'documents.write'));
      await recordAudit(tx, principal.orgId, {
        actorUserId: principal.userId, action: 'mqd_report.completed', entityType: 'mqd_report', entityId: id,
        correlationId: req.correlationId, before: { status: 'Draft' }, after: { status: 'Completed', completedAt: after.completedAt },
      });
      return after;
    });
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });
  // ------------------------------------------------------------ Third-party service reports
  router.get('/service-reports', async (req, res) => {
    const principal = principalWith(req, 'documents.read');
    const query = parseQuery(req, reportList);
    res.json(
      await pageOf<TpsRow, ServiceReportDto>(
        principal, query,
        { ...TPS_SPEC, sorts: { createdAt: 't.created_at', number: 't.number', totalAmount: 't.total_amount' }, fallback: 't.created_at' },
        listWhere(principal, [['t.booking_id', query.bookingId], ['t.phase', query.phase], ['t.collection_note_id', query.collectionNoteId]]),
        (rows, tx) => tpsToDtos(tx, rows),
      ),
    );
  });

  router.get('/service-reports/:id', async (req, res) => {
    const principal = principalWith(req, 'documents.read');
    const id = uuidParam(req);
    const dto = await withTransaction(principal.orgId, async (tx) => {
      const row = await loadScoped<TpsRow>(tx, principal, TPS_SPEC, id, false, 'documents.read');
      return (await tpsToDtos(tx, [row]))[0];
    });
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  const tpsDuplicates = { uq_tps_reports_scope_no_note: 'bookingId', uq_tps_reports_scope_note: 'collectionNoteId' };
  router.post('/service-reports', requireAction('documents.write'), idempotencyMiddleware({ required: true }), async (req, res) => {
    const principal = principalWith(req, 'documents.write');
    const input = tpsCreate.parse(req.body ?? {});
    const ctx = getIdempotency(res);
    let result;
    try {
      result = await withTransaction(principal.orgId, (tx) =>
        runIdempotent(tx, principal.orgId, 'service_reports.create', ctx, async () => {
          const booking = await loadBooking(tx, principal, input.bookingId, 'documents.write');
          const noteId = await assertScope(tx, input.phase, booking.id, input.collectionNoteId);
          const dupId = await existingReport(tx, 'third_party_service_reports', booking.id, input.phase, noteId);
          if (dupId) duplicate('A service report already exists for this scope', dupId);
          const computed = computeServiceLines(input.lines);
          let currency = input.currencyCode;
          if (!currency) {
            const org = await tx.query<{ currency_code: string }>('SELECT currency_code FROM organizations WHERE id = $1', [principal.orgId]);
            currency = org.rows[0].currency_code;
          }
          const number = await allocateNumber(tx, principal.orgId, input.phase === 'HIRE' ? 'HTPS' : 'TPS');
          const ins = await tx.query<{ id: string }>(
            `INSERT INTO third_party_service_reports (org_id, number, booking_id, collection_note_id, phase, currency_code, notes,
                                                      approved_name, signature_text, total_amount, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11) RETURNING id`,
            [principal.orgId, number, booking.id, noteId, input.phase, currency, input.notes ?? null, input.approvedName ?? null,
              input.signatureText ?? null, computed.total, principal.userId],
          );
          await replaceLines(tx, principal, ins.rows[0].id, input.lines, computed.amounts);
          const row = await loadScoped<TpsRow>(tx, principal, TPS_SPEC, ins.rows[0].id, false, 'documents.write');
          const dto = (await tpsToDtos(tx, [row]))[0];
          await recordAudit(tx, principal.orgId, {
            actorUserId: principal.userId, action: 'service_report.created', entityType: 'service_report', entityId: dto.id,
            correlationId: req.correlationId, after: dto,
          });
          return { status: 201, body: dto };
        }),
      );
    } catch (err) {
      mapUniqueViolation(err, tpsDuplicates, 'A service report already exists for this scope');
    }
    res.status(result.status).json(result.body);
  });

  router.patch('/service-reports/:id', async (req, res) => {
    const principal = principalWith(req, 'documents.write');
    const id = uuidParam(req);
    const expected = parseIfMatch(req.headers['if-match']);
    const patch = tpsPatch.parse(req.body ?? {});
    emptyPatch(patch);
    const dto = await withTransaction(principal.orgId, async (tx) => {
      const beforeRow = await loadScoped<TpsRow>(tx, principal, TPS_SPEC, id, true, 'documents.write');
      const before = (await tpsToDtos(tx, [beforeRow]))[0];
      assertFresh(before.rowVersion, expected);
      const set: Record<string, unknown> = { updated_at: new Date(), updated_by: principal.userId };
      for (const [k, v] of Object.entries(patch)) if (k !== 'lines') set[TPS_COLUMN[k]] = v;
      if (patch.lines !== undefined) {
        const computed = computeServiceLines(patch.lines);
        set.total_amount = computed.total;
        await replaceLines(tx, principal, id, patch.lines, computed.amounts);
      }
      await versionedUpdate(tx, { table: 'third_party_service_reports', orgId: principal.orgId, id, expectedVersion: expected, set });
      const after = (await tpsToDtos(tx, [await loadScoped<TpsRow>(tx, principal, TPS_SPEC, id, false, 'documents.write')]))[0];
      const keys = [...Object.keys(patch), ...(patch.lines === undefined ? [] : ['totalAmount'])];
      await recordAudit(tx, principal.orgId, {
        actorUserId: principal.userId, action: 'service_report.updated', entityType: 'service_report', entityId: id,
        correlationId: req.correlationId, before: pick(before, keys), after: pick(after, keys),
      });
      return after;
    });
    setVersionHeader(res, dto.rowVersion);
    res.json(dto);
  });

  return router;
}
