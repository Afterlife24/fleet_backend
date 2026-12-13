// The trash button on the Quotation / Hire Agreement tab cancels the agreement (PATCH status = Cancelled). Every new
// quotation starts with a blank Draft agreement, and cancelling that used to fail with a 500: the API allows a Cancelled
// agreement to be incomplete, but the database check ck_hire_agreements_complete only allowed incomplete Drafts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { newCustomer, newQuotation, type Quotation } from './crmFixtures.js';
import { newMachine } from './rentalFixtures.js';
import { attempt, migratorUrl } from './testDb.js';

let h: Harness;
let admin: Actor;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.actor('ha-cancel', 'managing-director');
});
afterAll(async () => {
  await h.close();
});

const fullBody = (q: Pick<Quotation, 'id' | 'customerId'>) => ({
  quotationId: q.id, customerId: q.customerId, equipmentName: 'JLG', equipmentModel: '600S', serialNumber: 'SN-1',
  deliveryLocation: 'Jebel Ali', hireStartDate: '2026-12-10', hireEndDate: '2027-03-09', monthlyRental: '1000',
  paymentTerms: '30 days from invoice', paymentMethod: 'Bank transfer',
});

async function newQuote(extra: object = {}): Promise<Quotation> {
  const c = await newCustomer(h, admin);
  return newQuotation(h, admin, c.id, extra);
}
/** The live agreement of a quotation (created blank together with the quotation). */
async function agreementOf(q: Quotation) {
  const res = await h.call(admin, 'get', `/hire-agreements?quotationId=${q.id}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const live = (res.body.items as Array<{ id: string; status: string; rowVersion: number }>).filter((a) => a.status !== 'Cancelled');
  expect(live).toHaveLength(1);
  return live[0];
}
const cancel = (a: { id: string; rowVersion: number }) =>
  h.change(admin, 'patch', `/hire-agreements/${a.id}`, a.rowVersion, { status: 'Cancelled' });

describe('cancelling a hire agreement', () => {
  it('cancels the blank draft a new quotation starts with (this was the 500)', async () => {
    const q = await newQuote();
    const blank = await agreementOf(q);
    const res = await cancel(blank);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id: blank.id, status: 'Cancelled' });
    const audit = await h.audit(admin, 'hire_agreement.cancelled');
    expect(audit.some((a) => (a.after_data as { status?: string } | null)?.status === 'Cancelled')).toBe(true);
  });

  it('lets the quotation get a fresh agreement afterwards', async () => {
    const q = await newQuote();
    expect((await cancel(await agreementOf(q))).status).toBe(200);
    const fresh = await h.create(admin, '/hire-agreements', fullBody(q));
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(201);
    expect(fresh.body.status).toBe('Draft');
    expect((await agreementOf(q)).id).toBe(fresh.body.id);
  });

  it('cancels a draft that is only partly filled in (fleet and dates chosen, nothing else)', async () => {
    const m = await newMachine(h, admin);
    const q = await newQuote({ machineId: m.id, hireStartDate: '2026-12-10', hireEndDate: '2027-03-09' });
    const res = await cancel(await agreementOf(q));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('Cancelled');
  });

  it('still cancels a fully filled-in agreement (the case that always worked)', async () => {
    const q = await newQuote();
    const created = await h.create(admin, '/hire-agreements', fullBody(q));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const res = await cancel(created.body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('Cancelled');
  });
});

describe('what must stay forbidden', () => {
  it('the API still refuses to make an incomplete agreement Active', async () => {
    const q = await newQuote();
    const blank = await agreementOf(q);
    const res = await h.change(admin, 'patch', `/hire-agreements/${blank.id}`, blank.rowVersion, { status: 'Active' });
    expect(res.status).toBe(422);
  });

  it('the database still refuses an incomplete agreement that is Active', async () => {
    const q = await newQuote();
    const blank = await agreementOf(q);
    const res = await attempt(migratorUrl(), admin.orgId, "UPDATE hire_agreements SET status = 'Active' WHERE id = $1", [blank.id]);
    expect(res).toMatchObject({ ok: false, code: '23514', constraint: 'ck_hire_agreements_complete' });
  });

  it('the database still refuses to mark an incomplete cancelled agreement as sent', async () => {
    const q = await newQuote();
    const blank = await agreementOf(q);
    expect((await cancel(blank)).status).toBe(200);
    const res = await attempt(migratorUrl(), admin.orgId, 'UPDATE hire_agreements SET sent_at = now() WHERE id = $1', [blank.id]);
    expect(res).toMatchObject({ ok: false, code: '23514', constraint: 'ck_hire_agreements_complete' });
  });
});
