// CRM New quotation with a fleet and hire dates: the hire agreement is filled, so Move to Won works.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { changePhase, newCustomer, newQuotation } from './crmFixtures.js';
import { newMachine } from './rentalFixtures.js';

let h: Harness;
let admin: Actor;
let other: Actor;
let customerId: string;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.actor('qf-admin', 'managing-director');
  other = await h.actor('qf-other', 'managing-director');
  customerId = (await newCustomer(h, admin)).id;
});
afterAll(async () => {
  await h.close();
});

interface AgreementRow {
  machine_id: string | null; equipment_name: string | null; equipment_model: string | null; serial_number: string | null;
  quantity: number; hire_start_date: string | null; hire_end_date: string | null; status: string;
}
const agreementOf = (quotationId: string) =>
  h.sql<AgreementRow>(
    admin,
    `SELECT machine_id, equipment_name, equipment_model, serial_number, quantity, status,
            to_char(hire_start_date, 'YYYY-MM-DD') AS hire_start_date, to_char(hire_end_date, 'YYYY-MM-DD') AS hire_end_date
       FROM hire_agreements WHERE quotation_id = $1`,
    [quotationId],
  );

describe('create with fleet and hire dates', () => {
  it('fills the Draft agreement with the fleet and dates, then the quotation can be moved to Won', async () => {
    const machine = await newMachine(h, admin);
    const q = await newQuotation(h, admin, customerId, { machineId: machine.id, hireStartDate: '2026-12-10', hireEndDate: '2027-03-09' });
    const rows = await agreementOf(q.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      machine_id: machine.id, equipment_name: 'JLG', quantity: 1, status: 'Draft',
      hire_start_date: '2026-12-10', hire_end_date: '2027-03-09',
    });
    expect(rows[0].serial_number).toBeTruthy();
    expect((await h.audit(admin, 'hire_agreement.fleet_set')).length).toBeGreaterThanOrEqual(1);

    const won = await changePhase(h, admin, q.id, q.rowVersion, { toPhase: 'WON' });
    expect(won.status, JSON.stringify(won.body)).toBe(200);
    expect(won.body.phase).toBe('WON');
  });

  it('still refuses Won when the quotation was created without a fleet and dates', async () => {
    const q = await newQuotation(h, admin, customerId);
    const rows = await agreementOf(q.id);
    expect(rows[0]).toMatchObject({ machine_id: null, hire_start_date: null });
    const res = await changePhase(h, admin, q.id, q.rowVersion, { toPhase: 'WON' });
    expect(res.status).toBe(422);
  });

  it('refuses a partial set, an end date before the start date and an unknown fleet', async () => {
    const machine = await newMachine(h, admin);
    const base = { customerId, opportunity: 'Boom lift hire', amount: '1000' };
    for (const extra of [
      { machineId: machine.id },
      { hireStartDate: '2026-12-10', hireEndDate: '2027-03-09' },
      { machineId: machine.id, hireStartDate: '2026-12-10' },
      { machineId: machine.id, hireStartDate: '2027-03-09', hireEndDate: '2026-12-10' },
      { machineId: randomUUID(), hireStartDate: '2026-12-10', hireEndDate: '2027-03-09' },
    ]) {
      const res = await h.create(admin, '/quotations', { ...base, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(422);
    }
  });

  it('does not accept a fleet of another company, and a refusal leaves no quotation behind', async () => {
    const foreign = await newMachine(h, other);
    const before = await h.sql<{ n: string }>(admin, 'SELECT count(*) AS n FROM quotations');
    const res = await h.create(admin, '/quotations', {
      customerId, opportunity: 'Boom lift hire', amount: '1000', machineId: foreign.id, hireStartDate: '2026-12-10', hireEndDate: '2027-03-09',
    });
    expect(res.status).toBe(422);
    const after = await h.sql<{ n: string }>(admin, 'SELECT count(*) AS n FROM quotations');
    expect(after[0].n).toBe(before[0].n);
  });
});
