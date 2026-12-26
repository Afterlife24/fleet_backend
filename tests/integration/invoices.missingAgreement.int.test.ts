// A Won quotation whose hire agreement is not filled in used to crash the invoice screen with a 500
// ("[DecimalError] Invalid argument: null": monthly rental is empty). The API must answer 422 and name what is missing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { markWon, newCustomer, newQuotation } from './crmFixtures.js';
import { newAgreement, newMachine } from './rentalFixtures.js';

let h: Harness;
let admin: Actor;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.actor('inv-missing', 'managing-director');
});
afterAll(async () => {
  await h.close();
});

/** A Won quotation with the state the live site had: fleet and dates chosen, everything else still blank. */
async function wonQuotationPartlyFilled() {
  const machine = await newMachine(h, admin);
  const customer = await newCustomer(h, admin);
  const q = await newQuotation(h, admin, customer.id, { machineId: machine.id, hireStartDate: '2026-12-10', hireEndDate: '2027-03-09' });
  await markWon(h, admin, q.id, 'AWAITING');
  return q;
}
const prefill = (id: string) => h.call(admin, 'get', `/quotations/${id}/invoice-prefill?type=Continuous%20Hire`);

describe('invoice for a quotation whose hire agreement is not filled in', () => {
  it('prefill answers 422 and lists the missing fields (this was the 500)', async () => {
    const q = await wonQuotationPartlyFilled();
    const res = await prefill(q.id);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe('BUSINESS_RULE');
    for (const label of ['Monthly rental', 'Transportation charges', 'Payment terms', 'Payment method', 'Delivery location']) {
      expect(res.body.message).toContain(label);
    }
    expect(res.body.message).toMatch(/Quotation \/ Hire Agreement/);
    // Fleet and dates were filled in, so they are not reported.
    expect(res.body.message).not.toContain('Hire start date');
    expect(res.body.message).not.toContain('Equipment name');
    expect(res.body.fieldErrors).toMatchObject({ monthlyRental: 'missing_in_agreement', paymentTerms: 'missing_in_agreement' });
  });

  it('creating the invoice answers the same 422, not a 500', async () => {
    const q = await wonQuotationPartlyFilled();
    const agreements = await h.call(admin, 'get', `/hire-agreements?quotationId=${q.id}`);
    const res = await h.create(admin, '/invoices', {
      quotationId: q.id, hireAgreementId: agreements.body.items[0].id, invoiceType: 'Continuous Hire', periodStart: '2026-12-10',
      equipment: { quantity: '1', unitRate: '1000', amount: '1000' }, periodChargeConfirmed: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.message).toContain('Monthly rental');
  });

  it('once the agreement is filled in, the prefill works', async () => {
    const machine = await newMachine(h, admin);
    const customer = await newCustomer(h, admin);
    const q = await newQuotation(h, admin, customer.id);
    await newAgreement(h, admin, q, { machineId: machine.id });
    await markWon(h, admin, q.id, 'AWAITING');
    const res = await prefill(q.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.equipment.unitRate).toBeTruthy();
  });
});
