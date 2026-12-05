// Delivery confirmation: the Delivery Note QR (company, note, customer code, fleet number) scanned by a Site Supervisor.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { rentalChain } from './rentalFixtures.js';

let h: Harness;
let admin: Actor;
let supervisor: Actor;
let security: Actor;
let other: Actor;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.actor('dn-qr', 'managing-director');
  supervisor = await h.addUser(admin, { roleCode: 'site-supervisor', branchId: admin.branchId, allBranches: true });
  security = await h.addUser(admin, { roleCode: 'security', branchId: admin.branchId, allBranches: true });
  other = await h.actor('dn-qr-other', 'managing-director');
});
afterAll(async () => {
  await h.close();
});

const scan = (a: Actor, payload: string) => h.call(a, 'post', '/delivery-notes/confirm-scan').send({ payload });

describe('delivery note QR confirmation', () => {
  it('prints company, note, customer code and fleet number; a supervisor scan records time and name once', async () => {
    const c = await rentalChain(h, admin);
    const dn = (await h.create(admin, '/delivery-notes', { bookingId: c.booking.id })).body;
    expect(dn).toMatchObject({ fleetNo: c.machine.fleetNo, customerCode: c.customer.customerCode, confirmedAt: null, confirmedByName: null });
    expect(dn.qrPayload).toBe(`AXLEOPS-DN:${admin.orgId}:${dn.id}:${c.customer.customerCode}:${c.machine.fleetNo}`);

    expect((await scan(security, dn.qrPayload)).status).toBe(403);
    const before = Date.now();
    const ok = await scan(supervisor, dn.qrPayload);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ id: dn.id, confirmedByName: 'Extra User', rowVersion: dn.rowVersion + 1 });
    expect(Date.parse(ok.body.confirmedAt)).toBeGreaterThanOrEqual(before - 5000);
    expect(ok.body.deliveredAt).toBe(ok.body.confirmedAt);
    expect((await h.audit(admin, 'delivery_note.confirmed')).map((e) => e.actor_user_id)).toEqual([supervisor.userId]);

    const again = await scan(supervisor, dn.qrPayload);
    expect(again.status).toBe(422);
    expect(again.body.fieldErrors.payload).toBe('already_confirmed');
  });

  it("rejects a malformed, mismatched or another company's QR and changes nothing", async () => {
    const c = await rentalChain(h, admin);
    const dn = (await h.create(admin, '/delivery-notes', { bookingId: c.booking.id })).body;
    for (const payload of ['hello', `AXLEOPS-FLEET:${admin.orgId}:${c.machine.id}:${c.machine.fleetNo}`, 'AXLEOPS-DN:x:y:z:w']) {
      const res = await scan(supervisor, payload);
      expect(res.status, payload).toBe(422);
      expect(res.body.code).toBe('QR_INVALID');
    }
    const wrongFleet = await scan(supervisor, `AXLEOPS-DN:${admin.orgId}:${dn.id}:${c.customer.customerCode}:NOT-IT`);
    expect(wrongFleet.body.fieldErrors.payload).toBe('qr_mismatch');
    expect((await scan(other, dn.qrPayload)).body.code).toBe('QR_INVALID');
    expect((await h.call(admin, 'get', `/delivery-notes/${dn.id}`)).body).toMatchObject({ confirmedAt: null, rowVersion: dn.rowVersion });
  });
});
