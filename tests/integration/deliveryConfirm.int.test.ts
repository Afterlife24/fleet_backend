// Delivery note from a quotation: date rule, QR content, and one supervisor scan that marks the note Delivered,
// puts the fleet On Hire and makes the quotation Won.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { advance, changePhase, newCustomer, newQuotation } from './crmFixtures.js';
import { getBooking, newAgreement, newMachine, startHire, type Machine } from './rentalFixtures.js';

let h: Harness;
let admin: Actor;
let supervisor: Actor;
let security: Actor;
let other: Actor;
let customerId: string;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.actor('dn-qr', 'managing-director');
  supervisor = await h.addUser(admin, { roleCode: 'site-supervisor', branchId: admin.branchId, allBranches: true });
  security = await h.addUser(admin, { roleCode: 'security', branchId: admin.branchId, allBranches: true });
  other = await h.actor('dn-qr-other', 'managing-director');
  customerId = (await newCustomer(h, admin)).id;
});
afterAll(async () => {
  await h.close();
});

const START = '2026-12-10';
const END = '2027-03-09';
const scan = (a: Actor, payload: string) => h.call(a, 'post', '/delivery-notes/confirm-scan').send({ payload });
const createDn = (a: Actor, body: object) => h.create(a, '/delivery-notes', body);

/** A quotation created the CRM way: fleet and hire dates chosen up front, no planner booking yet. */
async function crmQuotation(machine?: Machine) {
  const m = machine ?? (await newMachine(h, admin));
  const q = await newQuotation(h, admin, customerId, { machineId: m.id, hireStartDate: START, hireEndDate: END });
  return { q, m };
}
const rows = <T extends object>(sql: string, params: unknown[]) => h.sql<T>(admin, sql, params);
const bookingsOf = (quotationId: string) =>
  rows<{ id: string; status: string; reference: string; machine_id: string; start_date: string; end_date: string }>(
    `SELECT b.id, b.status, b.reference, b.machine_id, to_char(b.start_date, 'YYYY-MM-DD') AS start_date, to_char(b.end_date, 'YYYY-MM-DD') AS end_date
       FROM bookings b JOIN hire_agreements ha ON ha.id = b.hire_agreement_id WHERE ha.quotation_id = $1`,
    [quotationId],
  );
const phaseOf = async (id: string) => (await rows<{ phase: string }>('SELECT phase FROM quotations WHERE id = $1', [id]))[0].phase;

describe('create from a quotation', () => {
  it('creates the Allocated booking with the quotation fleet and dates, takes the hire start date and prints the new QR', async () => {
    const { q, m } = await crmQuotation();
    const res = await createDn(admin, { quotationId: q.id, driverName: 'KLM' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const dn = res.body;
    expect(dn).toMatchObject({ noteDate: START, qtNumber: q.quotationNo, fleetNo: m.fleetNo, confirmedAt: null, deliveredAt: null });
    expect(dn.customerName).toEqual(expect.any(String));
    expect(dn.qrPayload).toBe(
      `AXLEOPS-DN:${admin.orgId}:${dn.id}:${q.quotationNo}:${START}:${m.fleetNo}|${encodeURIComponent(dn.customerName)}`,
    );
    const bookings = await bookingsOf(q.id);
    expect(bookings).toEqual([
      { id: dn.bookingId, status: 'Allocated', reference: q.quotationNo, machine_id: m.id, start_date: START, end_date: END },
    ]);
    // One delivery note per quotation.
    const again = await createDn(admin, { quotationId: q.id });
    expect(again.status).toBe(409);
    expect(await bookingsOf(q.id)).toHaveLength(1);
  });

  it('refuses any date other than the hire start date and creates nothing', async () => {
    const { q } = await crmQuotation();
    const res = await createDn(admin, { quotationId: q.id, noteDate: '2026-12-11' });
    expect(res.status).toBe(422);
    expect(res.body.message).toContain('Delivery date must be the hire start date (10-12-2026)');
    expect(res.body.fieldErrors.noteDate).toBe('must_equal_hire_start');
    expect(await bookingsOf(q.id)).toHaveLength(0);
    const ok = await createDn(admin, { quotationId: q.id, noteDate: START });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  it('accepts Awaiting and Won quotations only, and a quotation whose agreement has no hire dates is refused', async () => {
    const tender = await crmQuotation();
    await advance(h, admin, tender.q.id, ['TENDER']);
    expect((await createDn(admin, { quotationId: tender.q.id })).status).toBe(422);
    const won = await crmQuotation();
    expect((await changePhase(h, admin, won.q.id, won.q.rowVersion, { toPhase: 'WON' })).status).toBe(200);
    expect((await createDn(admin, { quotationId: won.q.id })).status).toBe(201);
    const blank = await newQuotation(h, admin, customerId);
    const res = await createDn(admin, { quotationId: blank.id });
    expect(res.status).toBe(422);
    expect(res.body.fieldErrors.quotationId).toBe('agreement_incomplete');
  });

  it('finds the fleet by the agreement serial number when the agreement has no fleet link (Quotations tab)', async () => {
    const m = await newMachine(h, admin);
    const q = await newQuotation(h, admin, customerId);
    await newAgreement(h, admin, q, { serialNumber: (m as unknown as { serialNo: string }).serialNo, hireStartDate: START, hireEndDate: END });
    const res = await createDn(admin, { quotationId: q.id });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.fleetNo).toBe(m.fleetNo);
    expect((await bookingsOf(q.id))[0]).toMatchObject({ status: 'Allocated', machine_id: m.id });
  });

  it('lists the deliverable quotations until they have a delivery note', async () => {
    const { q, m } = await crmQuotation();
    const before = await h.call(admin, 'get', '/delivery-notes/quotations');
    expect(before.status).toBe(200);
    expect(before.body.items).toContainEqual(expect.objectContaining({
      quotationId: q.id, quotationNo: q.quotationNo, fleetNo: m.fleetNo, hireStartDate: START, hireEndDate: END,
    }));
    await createDn(admin, { quotationId: q.id });
    const after = await h.call(admin, 'get', '/delivery-notes/quotations');
    expect(after.body.items.map((i: { quotationId: string }) => i.quotationId)).not.toContain(q.id);
  });

  it('a supervisor may not create the planner booking, but may raise the note once a booking exists', async () => {
    const { q } = await crmQuotation();
    const denied = await createDn(supervisor, { quotationId: q.id });
    expect(denied.status).toBe(403);
    expect(await bookingsOf(q.id)).toHaveLength(0);
    expect((await createDn(admin, { quotationId: q.id })).status).toBe(201);
    const { q: q2 } = await crmQuotation();
    expect((await createDn(admin, { quotationId: q2.id })).status).toBe(201);
  });
});

describe('one scan: Delivered, On Hire, Won', () => {
  it('a supervisor scan marks the note Delivered, puts the fleet On Hire and makes the quotation Won; Security is refused', async () => {
    const { q, m } = await crmQuotation();
    const dn = (await createDn(admin, { quotationId: q.id })).body;
    expect((await scan(security, dn.qrPayload)).status).toBe(403);
    expect(await phaseOf(q.id)).toBe('AWAITING');
    const before = Date.now();
    const ok = await scan(supervisor, dn.qrPayload);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ id: dn.id, confirmedByName: 'Extra User', rowVersion: dn.rowVersion + 1 });
    expect(Date.parse(ok.body.confirmedAt)).toBeGreaterThanOrEqual(before - 5000);
    expect(ok.body.deliveredAt).toBe(ok.body.confirmedAt);
    expect((await bookingsOf(q.id))[0].status).toBe('On Hire');
    expect((await rows<{ operational_status: string }>('SELECT operational_status FROM machines WHERE id = $1', [m.id]))[0].operational_status).toBe('On Hire');
    expect(await phaseOf(q.id)).toBe('WON');
    const history = await rows<{ source: string; to_phase: string }>(
      "SELECT source, to_phase FROM quotation_phase_history WHERE quotation_id = $1 AND to_phase = 'WON'", [q.id],
    );
    expect(history).toEqual([{ source: 'ON_HIRE', to_phase: 'WON' }]);
    expect((await h.audit(admin, 'delivery_note.confirmed')).map((e) => e.actor_user_id)).toContain(supervisor.userId);
    expect((await h.audit(admin, 'booking.hire_started')).length).toBeGreaterThanOrEqual(1);
    const again = await scan(supervisor, dn.qrPayload);
    expect(again.status).toBe(422);
    expect(again.body.fieldErrors.payload).toBe('already_delivered');
    expect(again.body.message).toContain('already delivered');
  });

  it('a refused start hire refuses the whole scan and changes nothing', async () => {
    const { q, m } = await crmQuotation();
    const dn = (await createDn(admin, { quotationId: q.id })).body;
    await h.sql(admin, "UPDATE machines SET readiness_status = 'BLOCKED' WHERE id = $1", [m.id]);
    const res = await scan(supervisor, dn.qrPayload);
    expect(res.status).toBe(422);
    expect(res.body.fieldErrors.machineId).toBe('not_ready');
    const after = (await h.call(admin, 'get', `/delivery-notes/${dn.id}`)).body;
    expect(after).toMatchObject({ confirmedAt: null, deliveredAt: null, rowVersion: dn.rowVersion });
    expect((await bookingsOf(q.id))[0].status).toBe('Allocated');
    expect(await phaseOf(q.id)).toBe('AWAITING');
    await h.sql(admin, "UPDATE machines SET readiness_status = 'READY' WHERE id = $1", [m.id]);
    expect((await scan(supervisor, dn.qrPayload)).status).toBe(200);
  });

  it('a Lost quotation cannot be delivered by a scan', async () => {
    const { q } = await crmQuotation();
    const dn = (await createDn(admin, { quotationId: q.id })).body;
    await h.sql(admin, "UPDATE quotations SET phase = 'LOST' WHERE id = $1", [q.id]);
    const res = await scan(supervisor, dn.qrPayload);
    expect(res.status).toBe(409);
    expect((await h.call(admin, 'get', `/delivery-notes/${dn.id}`)).body.confirmedAt).toBeNull();
  });

  it('still delivers when the Planner already started the hire', async () => {
    const { q } = await crmQuotation();
    const dn = (await createDn(admin, { quotationId: q.id })).body;
    const booking = await getBooking(h, admin, dn.bookingId);
    expect((await startHire(h, admin, booking.id, booking.rowVersion)).status).toBe(200);
    const ok = await scan(supervisor, dn.qrPayload);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.confirmedAt).toBeTruthy();
  });
});

describe('QR checks', () => {
  it("rejects a malformed, mismatched or another company's QR and changes nothing", async () => {
    const { q, m } = await crmQuotation();
    const dn = (await createDn(admin, { quotationId: q.id })).body;
    const fleet = m.fleetNo;
    for (const payload of ['hello', `AXLEOPS-FLEET:${admin.orgId}:${m.id}:${fleet}`, 'AXLEOPS-DN:x:y:z:w']) {
      const res = await scan(supervisor, payload);
      expect(res.status, payload).toBe(422);
      expect(res.body.code).toBe('QR_INVALID');
    }
    const prefix = `AXLEOPS-DN:${admin.orgId}:${dn.id}`;
    for (const payload of [
      `${prefix}:QT-00000000:${START}:${fleet}`, // another quotation number
      `${prefix}:${q.quotationNo}:2026-12-11:${fleet}`, // another date
      `${prefix}:${q.quotationNo}:${START}:NOT-IT`, // another fleet
      `${prefix}:CUS-1:${fleet}`, // the old layout (customer code, no date)
    ]) {
      const res = await scan(supervisor, payload);
      expect(res.status, payload).toBe(422);
      expect(res.body.fieldErrors.payload, payload).toBe('qr_mismatch');
      expect(res.body.message).toContain('print the delivery note again');
    }
    expect((await scan(other, dn.qrPayload)).body.code).toBe('QR_INVALID');
    expect((await h.call(admin, 'get', `/delivery-notes/${dn.id}`)).body).toMatchObject({ confirmedAt: null, rowVersion: dn.rowVersion });
  });

  it('still accepts a QR printed before the customer was added, and refuses a changed customer', async () => {
    const { q, m } = await crmQuotation();
    const dn = (await createDn(admin, { quotationId: q.id })).body;
    const bar = dn.qrPayload.lastIndexOf('|');
    const tampered = await scan(supervisor, `${dn.qrPayload.slice(0, bar)}|Other%20Customer`);
    expect(tampered.status).toBe(422);
    expect(tampered.body.fieldErrors.payload).toBe('qr_mismatch');
    const legacy = await scan(supervisor, `AXLEOPS-DN:${admin.orgId}:${dn.id}:${q.quotationNo}:${START}:${m.fleetNo}`);
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(200);
    expect(legacy.body.confirmedAt).toEqual(expect.any(String));
  });
  it('refuses a QR printed before the fleet changed', async () => {
    const { q, m } = await crmQuotation();
    const dn = (await createDn(admin, { quotationId: q.id })).body;
    await h.sql(admin, "UPDATE machines SET fleet_no = fleet_no || '-X' WHERE id = $1", [m.id]);
    const res = await scan(supervisor, dn.qrPayload);
    expect(res.status).toBe(422);
    expect(res.body.fieldErrors.payload).toBe('qr_mismatch');
  });
});
