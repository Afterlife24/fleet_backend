// Hire agreement fleet dropdown: the agreement stores which fleet it is for (machineId), validated on create and update.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { newCustomer, newQuotation, type Quotation } from './crmFixtures.js';
import { newMachine } from './rentalFixtures.js';

let h: Harness;
let admin: Actor;
let other: Actor;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.actor('ha-fleet', 'managing-director');
  other = await h.actor('ha-fleet-other', 'managing-director');
});
afterAll(async () => {
  await h.close();
});

const body = (q: Pick<Quotation, 'id' | 'customerId'>, extra: object = {}) => ({
  quotationId: q.id, customerId: q.customerId, equipmentName: 'JLG', equipmentModel: '600S', serialNumber: 'SN-1',
  deliveryLocation: 'Jebel Ali', hireStartDate: '2026-12-10', hireEndDate: '2027-03-09', monthlyRental: '1000',
  paymentTerms: '30 days from invoice', paymentMethod: 'Bank transfer', ...extra,
});
async function quotation() {
  const c = await newCustomer(h, admin);
  return newQuotation(h, admin, c.id);
}

describe('hire agreement fleet', () => {
  it('stores the chosen fleet on create and lets it be changed on update', async () => {
    const m1 = await newMachine(h, admin);
    const q = await quotation();
    const res = await h.create(admin, '/hire-agreements', body(q, { machineId: m1.id }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.machineId).toBe(m1.id);
    const m2 = await newMachine(h, admin);
    const upd = await h.change(admin, 'patch', `/hire-agreements/${res.body.id}`, res.body.rowVersion, { machineId: m2.id, serialNumber: 'SN-2' });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body).toMatchObject({ machineId: m2.id, serialNumber: 'SN-2' });
  });

  it('keeps working without a fleet', async () => {
    const res = await h.create(admin, '/hire-agreements', body(await quotation()));
    expect(res.status).toBe(201);
    expect(res.body.machineId).toBeNull();
  });

  it("refuses an unknown fleet or another company's fleet", async () => {
    const foreign = await newMachine(h, other);
    for (const machineId of [randomUUID(), foreign.id]) {
      const res = await h.create(admin, '/hire-agreements', body(await quotation(), { machineId }));
      expect(res.status).toBe(422);
      expect(res.body.fieldErrors.machineId).toBe('not_found');
    }
  });
});
