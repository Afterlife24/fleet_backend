// The hire agreement belongs to its quotation (migration 0011):
// - every new quotation gets a blank Draft agreement numbered with the quotation number;
// - marking the quotation Lost deletes its agreement; reopening it creates a new blank Draft.
import type { Principal } from '../../auth/principal.js';
import type { TxClient } from '../../db/tx.js';
import { AppError } from '../../errors.js';
import { recordAudit } from '../shared/audit.js';

export interface AgreementSnapshots {
  issuerSnapshot: Record<string, unknown>;
  customerSnapshot: Record<string, unknown>;
  vatRate: string;
}

/** Lessor (company) and hirer (customer) identity fields shown on the agreement, frozen when they are taken. */
export async function agreementSnapshots(tx: TxClient, orgId: string, customerId: string): Promise<AgreementSnapshots> {
  const org = await tx.query<{
    name: string; address: string; city: string | null; country_code: string | null; tax_registration_no: string | null;
    trade_license: string | null; phone: string | null; email: string | null; vat_rate: string;
  }>(
    'SELECT name, address, city, country_code, tax_registration_no, trade_license, phone, email, vat_rate FROM organizations WHERE id = $1',
    [orgId],
  );
  const cust = await tx.query<{
    customer_code: string; name: string; address: string; billing_address: string | null; tax_registration_no: string | null;
    attn: string | null; email: string | null; company_email: string | null; phone: string;
  }>(
    'SELECT customer_code, name, address, billing_address, tax_registration_no, attn, email, company_email, phone FROM customers WHERE id = $1',
    [customerId],
  );
  const o = org.rows[0];
  const c = cust.rows[0];
  if (!o || !c) throw new AppError('INTERNAL_ERROR', 'Agreement parties could not be read');
  return {
    issuerSnapshot: {
      name: o.name, address: o.address, city: o.city, countryCode: o.country_code,
      taxRegistrationNo: o.tax_registration_no, tradeLicense: o.trade_license,
      attention: null, email: o.email, contact: o.phone,
    },
    customerSnapshot: {
      customerCode: c.customer_code, name: c.name, address: c.address, billingAddress: c.billing_address,
      taxRegistrationNo: c.tax_registration_no, attention: c.attn, email: c.company_email ?? c.email, contact: c.phone,
    },
    vatRate: o.vat_rate,
  };
}

/** Inserts the blank Draft agreement of a quotation (number = quotation number). Returns its id. */
export async function createDraftAgreement(
  tx: TxClient,
  principal: Principal,
  quotation: { id: string; customer_id: string; quotation_no: string },
  correlationId: string,
): Promise<string> {
  const snap = await agreementSnapshots(tx, principal.orgId, quotation.customer_id);
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO hire_agreements (org_id, quotation_id, customer_id, agreement_no, agreement_date, status, issuer_snapshot,
        customer_snapshot, capacity, working_height, hire_duration, created_by, updated_by)
     VALUES ($1, $2, $3, $4, (now() AT TIME ZONE (SELECT timezone FROM organizations WHERE id = $1))::date, 'Draft', $5::jsonb, $6::jsonb, '', '', '', $7, $7)
     RETURNING id`,
    [
      principal.orgId, quotation.id, quotation.customer_id, quotation.quotation_no,
      JSON.stringify(snap.issuerSnapshot), JSON.stringify(snap.customerSnapshot), principal.userId,
    ],
  );
  const id = ins.rows[0].id;
  await recordAudit(tx, principal.orgId, {
    actorUserId: principal.userId,
    action: 'hire_agreement.created',
    entityType: 'hire_agreement',
    entityId: id,
    correlationId,
    reason: 'Automatic: created with the quotation',
    after: { quotationId: quotation.id, agreementNo: quotation.quotation_no, status: 'Draft' },
  });
  return id;
}

export interface AgreementFleetInput {
  machineId: string;
  hireStartDate: string;
  hireEndDate: string;
}

/** Fleet and hire dates must be given together (or not at all), and the end date may not be before the start date. */
export function assertFleetAndDates(input: { machineId?: string; hireStartDate?: string; hireEndDate?: string }): void {
  const given = [input.machineId, input.hireStartDate, input.hireEndDate].filter((v) => v !== undefined).length;
  if (given === 0) return;
  if (given !== 3) {
    throw new AppError('VALIDATION_ERROR', 'Choose the fleet, the start date and the end date together', {
      machineId: input.machineId === undefined ? 'required' : 'ok',
      hireStartDate: input.hireStartDate === undefined ? 'required' : 'ok',
      hireEndDate: input.hireEndDate === undefined ? 'required' : 'ok',
    });
  }
  if ((input.hireEndDate as string) < (input.hireStartDate as string)) {
    throw new AppError('VALIDATION_ERROR', 'Hire end date is before the hire start date', { hireEndDate: 'before_start' });
  }
}

/**
 * Fills a blank Draft agreement with a fleet and hire dates (CRM New quotation). The agreement stays a Draft:
 * the other details are filled later. The equipment text comes from the machine so it always matches the fleet.
 */
export async function fillAgreementFleet(
  tx: TxClient,
  principal: Principal,
  agreementId: string,
  input: AgreementFleetInput,
  correlationId: string,
): Promise<void> {
  const res = await tx.query<{ id: string; branch_id: string; active: boolean; fleet_no: string; serial_no: string; make: string; model: string }>(
    `SELECT m.id, m.branch_id, m.active, m.fleet_no, m.serial_no, mm.make, mm.model
       FROM machines m JOIN machine_models mm ON mm.org_id = m.org_id AND mm.id = m.model_id
      WHERE m.id = $1 AND m.org_id = $2`,
    [input.machineId, principal.orgId],
  );
  const machine = res.rows[0];
  if (!machine || (!principal.allBranches && machine.branch_id !== principal.branchId)) {
    throw new AppError('VALIDATION_ERROR', 'Fleet not found', { machineId: 'not_found' });
  }
  if (!machine.active) throw new AppError('VALIDATION_ERROR', 'The fleet is archived', { machineId: 'archived' });
  await tx.query(
    `UPDATE hire_agreements
        SET machine_id = $2, equipment_name = $3, equipment_model = $4, serial_number = $5, quantity = 1,
            hire_start_date = $6, hire_end_date = $7, updated_at = now(), updated_by = $8, row_version = row_version + 1
      WHERE id = $1`,
    [agreementId, machine.id, machine.make, machine.model, machine.serial_no, input.hireStartDate, input.hireEndDate, principal.userId],
  );
  await recordAudit(tx, principal.orgId, {
    actorUserId: principal.userId,
    action: 'hire_agreement.fleet_set',
    entityType: 'hire_agreement',
    entityId: agreementId,
    correlationId,
    reason: 'Automatic: fleet and hire dates chosen when the quotation was created',
    after: { machineId: machine.id, fleetNo: machine.fleet_no, hireStartDate: input.hireStartDate, hireEndDate: input.hireEndDate },
  });
}

/** True once the agreement is filled in, sent/received/not Draft, or LPOs, bookings, invoices or documents refer to it. */
export async function agreementInUse(tx: TxClient, quotationId: string): Promise<boolean> {
  const res = await tx.query(
    `SELECT 1 FROM hire_agreements h
      WHERE h.quotation_id = $1 AND h.status <> 'Cancelled'
        AND (h.status <> 'Draft' OR h.hire_start_date IS NOT NULL OR h.sent_at IS NOT NULL OR h.received_at IS NOT NULL
             OR EXISTS (SELECT 1 FROM customer_lpos l WHERE l.hire_agreement_id = h.id)
             OR EXISTS (SELECT 1 FROM bookings b WHERE b.hire_agreement_id = h.id)
             OR EXISTS (SELECT 1 FROM invoices i WHERE i.hire_agreement_id = h.id)
             OR EXISTS (SELECT 1 FROM documents d WHERE d.hire_agreement_id = h.id))
      LIMIT 1`,
    [quotationId],
  );
  return (res.rowCount ?? 0) > 0;
}

/** After the quotation's customer changed (cascaded by the FK), refresh the unused Draft's hirer snapshot. */
export async function refreshAgreementCustomer(tx: TxClient, orgId: string, quotationId: string, customerId: string): Promise<void> {
  const snap = await agreementSnapshots(tx, orgId, customerId);
  await tx.query(
    `UPDATE hire_agreements SET customer_snapshot = $2::jsonb, updated_at = now(), row_version = row_version + 1
      WHERE quotation_id = $1 AND status <> 'Cancelled'`,
    [quotationId, JSON.stringify(snap.customerSnapshot)],
  );
}

/**
 * Deletes every hire agreement of a quotation that is being marked Lost. Planner bookings must be cancelled first
 * (a live booking holds a machine). Cancelled bookings and LPOs keep their rows and lose the agreement link;
 * the agreement's documents (versions and file links) are deleted with it. The uploaded files themselves remain.
 */
export async function deleteAgreementsForLost(
  tx: TxClient,
  principal: Principal,
  quotationId: string,
  correlationId: string,
): Promise<void> {
  const agreements = await tx.query<{ id: string; agreement_no: string; status: string }>(
    'SELECT id, agreement_no, status FROM hire_agreements WHERE quotation_id = $1 FOR UPDATE',
    [quotationId],
  );
  if (agreements.rows.length === 0) return;
  const ids = agreements.rows.map((a) => a.id);
  const live = await tx.query<{ reference: string }>(
    "SELECT reference FROM bookings WHERE hire_agreement_id = ANY($1::uuid[]) AND status <> 'Cancelled' ORDER BY reference",
    [ids],
  );
  if (live.rows.length > 0) {
    throw new AppError(
      'BUSINESS_RULE',
      `Cancel the planner bookings first: ${live.rows.map((r) => r.reference).join(', ')}`,
      { phase: 'bookings_active' },
    );
  }
  const invoices = await tx.query('SELECT 1 FROM invoices WHERE hire_agreement_id = ANY($1::uuid[]) LIMIT 1', [ids]);
  if ((invoices.rowCount ?? 0) > 0) {
    throw new AppError('BUSINESS_RULE', 'The hire agreement has invoices and cannot be deleted', { phase: 'invoiced' });
  }
  await tx.query(
    'UPDATE bookings SET hire_agreement_id = NULL, updated_at = now(), row_version = row_version + 1 WHERE hire_agreement_id = ANY($1::uuid[])',
    [ids],
  );
  await tx.query(
    'UPDATE customer_lpos SET hire_agreement_id = NULL, updated_at = now(), row_version = row_version + 1 WHERE hire_agreement_id = ANY($1::uuid[])',
    [ids],
  );
  const docs = await tx.query<{ id: string }>('SELECT id FROM documents WHERE hire_agreement_id = ANY($1::uuid[])', [ids]);
  if (docs.rows.length > 0) {
    const docIds = docs.rows.map((d) => d.id);
    await tx.query('UPDATE documents SET current_version_id = NULL WHERE id = ANY($1::uuid[])', [docIds]);
    await tx.query(
      'DELETE FROM document_files WHERE document_version_id IN (SELECT id FROM document_versions WHERE document_id = ANY($1::uuid[]))',
      [docIds],
    );
    await tx.query('DELETE FROM document_versions WHERE document_id = ANY($1::uuid[])', [docIds]);
    await tx.query('DELETE FROM documents WHERE id = ANY($1::uuid[])', [docIds]);
  }
  await tx.query('DELETE FROM hire_agreements WHERE id = ANY($1::uuid[])', [ids]);
  for (const a of agreements.rows) {
    await recordAudit(tx, principal.orgId, {
      actorUserId: principal.userId,
      action: 'hire_agreement.deleted',
      entityType: 'hire_agreement',
      entityId: a.id,
      correlationId,
      reason: 'Automatic: quotation marked Lost',
      before: { agreementNo: a.agreement_no, status: a.status },
    });
  }
}
