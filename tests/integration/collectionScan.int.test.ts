// Return flow by QR: the collection note QR is scanned at the customer site (Picked Up, machine Transport), the gate
// accepts the collection note QR at Gate IN and the delivery note QR at Gate OUT, and a machine that came back stays
// out of Available (PHI) until its intake inspection hold is released.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import {
  answerInspection, completePass, gateOut, gatePassBody, getBooking, getMachine, initiateCollection, newPass, pngBytes, rentalChain, type Chain,
} from './rentalFixtures.js';

let h: Harness;
let admin: Actor; // managing-director
let other: Actor; // another company
let supervisor: Actor; // site-supervisor: confirms deliveries, has no collection.write
let ops: Actor; // ops-executive: collection.write
let security: Actor; // gate only
let checker: Actor; // inspections.write
let workshop: Actor; // inspections.release_hold
beforeAll(async () => {
  h = await createHarness({ files: true });
  admin = await h.actor('cnscan-admin', 'managing-director');
  other = await h.actor('cnscan-other', 'managing-director');
  const user = (roleCode: string) => h.addUser(admin, { roleCode, branchId: admin.branchId, allBranches: true });
  supervisor = await user('site-supervisor');
  ops = await user('ops-executive');
  security = await user('security');
  checker = await user('phi-pdi-checker');
  workshop = await user('workshop-manager');
});
afterAll(async () => {
  await h.close();
});

interface Note { id: string; number: string; status: string; rowVersion: number; qrPayload: string; pickedUpAt: string | null; pickedUpByName: string | null; pickupMethod: string | null }
const scan = (a: Actor, payload: unknown) => h.call(a, 'post', '/collection-notes/confirm-scan').send({ payload });
const resolve = (a: Actor, payload: string) => h.call(a, 'post', '/gate/resolve-qr').send({ payload });
const getNote = async (id: string): Promise<Note> => (await h.call(admin, 'get', `/collection-notes/${id}`)).body.collectionNote;

/** A machine out on hire (Gate OUT done) with an open collection note. */
async function onHireWithNote(): Promise<{ c: Chain; note: Note }> {
  const c = await rentalChain(h, admin, { phase: ['WON'] });
  expect((await gateOut(h, admin, c)).status).toBe(200);
  const res = await initiateCollection(h, admin, c.booking.id);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { c, note: res.body.collectionNote };
}

describe('collection note QR', () => {
  it('is printed on every note: company, note, number and fleet', async () => {
    const { c, note } = await onHireWithNote();
    expect(note.qrPayload).toBe(`AXLEOPS-CN:${admin.orgId}:${note.id}:${note.number}:${c.machine.fleetNo}`);
    expect(note).toMatchObject({ pickedUpAt: null, pickedUpByName: null, pickupMethod: null });
  });

  it('a scan at the site marks it Picked Up (time, who, QR scan) and the machine Transport; the booking stays out', async () => {
    const { c, note } = await onHireWithNote();
    expect((await getMachine(h, admin, c.machine.id)).operationalStatus).toBe('On Hire');
    const res = await scan(admin, note.qrPayload);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.collectionNote).toMatchObject({ id: note.id, status: 'Picked Up', pickupMethod: 'QR_SCAN', pickedUpByName: expect.any(String) });
    expect(res.body.collectionNote.pickedUpAt).toEqual(expect.any(String));
    expect((await getMachine(h, admin, c.machine.id)).operationalStatus).toBe('Transport');
    expect(await getBooking(h, admin, c.booking.id)).toMatchObject({ status: 'On Hire', returnedAt: null });
    const audit = (await h.audit(admin, 'collection_note.picked_up')).at(-1);
    expect(audit).toMatchObject({ actor_user_id: admin.userId, reason: 'QR scan' });
  });

  it('any Site Supervisor can scan it, not only one who delivered; a gate-only user cannot', async () => {
    const { note } = await onHireWithNote();
    expect((await scan(security, note.qrPayload)).status).toBe(403);
    const bySupervisor = await scan(supervisor, note.qrPayload);
    expect(bySupervisor.status, JSON.stringify(bySupervisor.body)).toBe(200);
    expect(bySupervisor.body.collectionNote).toMatchObject({ status: 'Picked Up', pickupMethod: 'QR_SCAN' });
    const { note: second } = await onHireWithNote();
    const byOps = await scan(ops, second.qrPayload);
    expect(byOps.status, JSON.stringify(byOps.body)).toBe(200);
  });

  it('refuses a second scan, a machine QR, a tampered or foreign QR, and changes nothing', async () => {
    const { c, note } = await onHireWithNote();
    const bad: [string, unknown, string][] = [
      ['machine QR', `AXLEOPS-FLEET:${admin.orgId}:${c.machine.id}:${c.machine.fleetNo}`, 'This is the machine QR'],
      ['not a QR', 'hello', 'not a collection note QR'],
      ['other company', note.qrPayload.replace(admin.orgId, other.orgId), 'not for your company'],
      ['unknown note', note.qrPayload.replace(note.id, randomUUID()), 'not for your company'],
      ['wrong number', note.qrPayload.replace(`:${note.number}:`, ':CN-0000-9999:'), 'print the collection note again'],
      ['wrong fleet', `${note.qrPayload}X`, 'print the collection note again'],
    ];
    for (const [label, payload, message] of bad) {
      const res = await scan(admin, payload);
      expect(res.status, `${label}: ${JSON.stringify(res.body)}`).toBe(422);
      expect(res.body.message, label).toContain(message);
    }
    expect((await getNote(note.id)).status).not.toBe('Picked Up');
    expect((await getMachine(h, admin, c.machine.id)).operationalStatus).toBe('On Hire');
    // Another company's user scanning our valid QR learns nothing about it.
    expect((await scan(other, note.qrPayload)).body.message).toContain('not for your company');
    expect((await scan(admin, note.qrPayload)).status).toBe(200);
    const again = await scan(admin, note.qrPayload);
    expect(again.status).toBe(422);
    expect(again.body.message).toContain('is already picked up');
  });

  it('"Mark Picked Up" does the same as the scan and records MANUAL', async () => {
    const { c, note } = await onHireWithNote();
    const res = await h.change(admin, 'post', `/collection-notes/${note.id}/picked-up`, note.rowVersion, {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.collectionNote).toMatchObject({ status: 'Picked Up', pickupMethod: 'MANUAL', pickedUpByName: expect.any(String) });
    expect((await getMachine(h, admin, c.machine.id)).operationalStatus).toBe('Transport');
    // The stale-version check still applies to the button.
    const { note: n2 } = await onHireWithNote();
    expect((await h.change(admin, 'post', `/collection-notes/${n2.id}/picked-up`, n2.rowVersion + 5, {})).status).toBe(409);
  });
});

describe('gate with the note QRs', () => {
  it('Gate IN: the collection note QR fills machine, booking and note, and the pass can be created with it', async () => {
    const { c, note } = await onHireWithNote();
    expect((await scan(admin, note.qrPayload)).status).toBe(200);
    const r = await resolve(security, note.qrPayload);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      kind: 'COLLECTION_NOTE', suggestedDirection: 'IN', machine: { id: c.machine.id }, manualSelectionRequired: false,
      candidateBooking: { id: c.booking.id }, candidateCollectionNote: { id: note.id, status: 'Picked Up' },
    });
    const pass = await newPass(h, security, gatePassBody(c.machine.id, {
      direction: 'IN', movementPurpose: 'CUSTOMER_RETURN', bookingId: c.booking.id, destination: 'Main yard',
      captureMethod: 'QR', qrPayload: note.qrPayload,
    }));
    expect(pass.status, JSON.stringify(pass.body)).toBe(201);
    expect(pass.body.collectionNoteId).toBe(note.id); // taken from the QR
  });

  it('a collection note QR is refused for a dispatch, for another machine, and once the note is collected', async () => {
    const { c, note } = await onHireWithNote();
    const out = await newPass(h, security, gatePassBody(c.machine.id, {
      direction: 'OUT', movementPurpose: 'CUSTOMER_HIRE', bookingId: c.booking.id, captureMethod: 'QR', qrPayload: note.qrPayload,
    }));
    expect(out.status).toBe(422);
    const { c: c2 } = await onHireWithNote();
    const wrongMachine = await newPass(h, security, gatePassBody(c2.machine.id, {
      direction: 'IN', movementPurpose: 'CUSTOMER_RETURN', bookingId: c2.booking.id, captureMethod: 'QR', qrPayload: note.qrPayload,
    }));
    expect(wrongMachine.status).toBe(422);
    const pass = await newPass(h, security, gatePassBody(c.machine.id, {
      direction: 'IN', movementPurpose: 'CUSTOMER_RETURN', bookingId: c.booking.id, captureMethod: 'QR', qrPayload: note.qrPayload,
    }));
    expect(pass.status, JSON.stringify(pass.body)).toBe(201);
    expect((await h.change(admin, 'post', `/gate-passes/${pass.body.id}/approve`, pass.body.rowVersion, {})).status).toBe(200);
    expect((await completePass(h, admin, pass.body.id)).status).toBe(200);
    expect((await getNote(note.id)).status).toBe('Collected');
    const late = await resolve(security, note.qrPayload);
    expect(late.status).toBe(422);
    expect(late.body.message).toContain('is Collected');
  });

  it('Gate OUT: the delivery note QR fills the machine and booking', async () => {
    const c = await rentalChain(h, admin, { phase: ['WON'] });
    const dn = await h.create(admin, '/delivery-notes', { quotationId: c.quotation.id, driverName: 'Drv' });
    expect(dn.status, JSON.stringify(dn.body)).toBe(201);
    const r = await resolve(security, dn.body.qrPayload);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ kind: 'DELIVERY_NOTE', suggestedDirection: 'OUT', machine: { id: dn.body.machineId ?? expect.any(String) } });
    const bookingId = r.body.candidateBooking.id as string;
    expect(bookingId).toBe(dn.body.bookingId);
    const pass = await newPass(h, security, gatePassBody(r.body.machine.id, {
      direction: 'OUT', movementPurpose: 'CUSTOMER_HIRE', bookingId, captureMethod: 'QR', qrPayload: dn.body.qrPayload,
    }));
    expect(pass.status, JSON.stringify(pass.body)).toBe(201);
    // Not for a return, and not for another booking.
    const asReturn = await newPass(h, security, gatePassBody(r.body.machine.id, {
      direction: 'IN', movementPurpose: 'CUSTOMER_RETURN', bookingId, captureMethod: 'QR', qrPayload: dn.body.qrPayload,
    }));
    expect(asReturn.status).toBe(422);
    expect((await resolve(other, dn.body.qrPayload)).status).toBe(422);
  });
});

describe('a returned machine is not Available until its intake is done', () => {
  it('Gate IN -> PHI and held; passing the checklist alone keeps it PHI; releasing the hold makes it Available', async () => {
    const { c, note } = await onHireWithNote();
    expect((await scan(admin, note.qrPayload)).status).toBe(200);
    const pass = await newPass(h, admin, gatePassBody(c.machine.id, {
      direction: 'IN', movementPurpose: 'CUSTOMER_RETURN', bookingId: c.booking.id, collectionNoteId: note.id, destination: 'Main yard',
    }));
    expect(pass.status, JSON.stringify(pass.body)).toBe(201);
    const back = await completePass(h, admin, pass.body.id);
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await getMachine(h, admin, c.machine.id)).toMatchObject({ operationalStatus: 'PHI', readinessStatus: 'INTAKE_PENDING' });
    // Not hirable while in PHI.
    const booking = await h.create(admin, '/bookings', {
      machineId: c.machine.id, customerId: c.customer.id, startDate: '2033-01-01', endDate: '2033-01-31', status: 'Reserved',
    });
    expect(booking.status).not.toBe(201);
    const inspection = back.body.inspection;
    const answered = await answerInspection(h, checker, inspection.id);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const submitted = await h.change(checker, 'post', `/inspections/${inspection.id}/submit`, answered.body.rowVersion, {});
    expect(submitted.body.status).toBe('Passed');
    expect((await getMachine(h, admin, c.machine.id)).operationalStatus).toBe('PHI');
    const released = await h.change(workshop, 'post', `/inspections/${inspection.id}/release-hold`, submitted.body.rowVersion, { reason: 'Intake passed' });
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.machine).toMatchObject({ readinessStatus: 'READY', operationalStatus: 'Available', released: true });
    expect(await getMachine(h, admin, c.machine.id)).toMatchObject({ operationalStatus: 'Available', readinessStatus: 'READY' });
  });
});

// ------------------------------------------------------------------------------------------------------------------
// The inspection team finishes the return inspection by scanning the machine QR: notes only, MQD must be complete.
// ------------------------------------------------------------------------------------------------------------------
const finish = (a: Actor, payload: string, notes?: string) =>
  h.call(a, 'post', '/inspections/complete-scan').send(notes === undefined ? { payload } : { payload, notes });
const fleetQr = (c: Chain) => `AXLEOPS-FLEET:${admin.orgId}:${c.machine.id}:${c.machine.fleetNo}`;

/** The hire's On Hire MQD, created and On Hire half saved (as when the machine left). */
async function onHireMqd(c: Chain) {
  const res = await h.create(admin, '/mqd-reports', {
    bookingId: c.booking.id, phase: 'HIRE', hirerName: 'ABC Company LLC', formSchemaVersion: 'v1', fields: { hourMeter: '120' },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const saved = await h.change(admin, 'patch', `/mqd-reports/${res.body.id}`, res.body.rowVersion, { fields: { hourMeter: '120', onHireSaved: 'true' } });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return saved.body as { id: string; number: string; rowVersion: number };
}
/** Off Hire half filled and the MQD completed (after Gate IN). */
async function completeMqd(m: { id: string; rowVersion: number }) {
  const up = await h.upload(admin, pngBytes(), 'off.png', 'image/png');
  expect((await h.create(admin, '/evidence', { fileId: up.body.id, mqdReportId: m.id, photoRole: 'off_photoBodyLeft' })).status).toBe(201);
  const off = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, m.rowVersion, {
    fields: { hourMeter: '120', onHireSaved: 'true', offHireJA: 'JKL', offHireHirer: 'Mr KLM', offHireDate: '2027-03-09', offHireHirerSign: 'true' },
  });
  expect(off.status, JSON.stringify(off.body)).toBe(200);
  const done = await h.change(admin, 'post', `/mqd-reports/${m.id}/complete`, off.body.rowVersion, {});
  expect(done.status, JSON.stringify(done.body)).toBe(200);
}
/** On hire with its MQD, picked up, back through Gate IN: the machine is in PHI with a Pending inspection. */
async function backInYard() {
  const { c, note } = await onHireWithNote();
  const mqd = await onHireMqd(c);
  expect((await scan(admin, note.qrPayload)).status).toBe(200);
  const pass = await newPass(h, admin, gatePassBody(c.machine.id, {
    direction: 'IN', movementPurpose: 'CUSTOMER_RETURN', bookingId: c.booking.id, collectionNoteId: note.id, destination: 'Main yard',
  }));
  expect(pass.status, JSON.stringify(pass.body)).toBe(201);
  const back = await completePass(h, admin, pass.body.id);
  expect(back.status, JSON.stringify(back.body)).toBe(200);
  expect(back.body.inspection.status).toBe('Pending');
  return { c, mqd, inspection: back.body.inspection as { id: string; rowVersion: number } };
}

describe('inspection finished by scanning the machine QR', () => {
  it('is refused until the MQD is complete, then makes the machine Available and the inspection done, with the notes', async () => {
    const { c, mqd, inspection } = await backInYard();
    const early = await finish(checker, fleetQr(c), 'Cleaned');
    expect(early.status).toBe(422);
    expect(early.body.message).toContain('Complete the MQD first');
    expect(early.body.message).toContain('waiting for the Off Hire photos');
    expect(await getMachine(h, admin, c.machine.id)).toMatchObject({ operationalStatus: 'PHI', readinessStatus: 'INTAKE_PENDING' });
    await completeMqd(mqd);
    const done = await finish(checker, fleetQr(c), 'Cleaned, replaced the left mirror');
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.inspection).toMatchObject({ id: inspection.id, status: 'Passed', notes: 'Cleaned, replaced the left mirror' });
    expect(done.body.machine).toMatchObject({ operationalStatus: 'Available', readinessStatus: 'READY' });
    expect(await getMachine(h, admin, c.machine.id)).toMatchObject({ operationalStatus: 'Available', readinessStatus: 'READY' });
    expect((await h.audit(admin, 'inspection.completed_by_scan')).at(-1)).toMatchObject({ actor_user_id: checker.userId });
    // Nothing is waiting any more.
    const again = await finish(checker, fleetQr(c));
    expect(again.status).toBe(422);
    expect(again.body.message).toContain('No inspection is waiting');
  });

  it('needs no checklist answers, keeps earlier notes when none are sent, and refuses other QRs and other users', async () => {
    const { c, mqd, inspection } = await backInYard();
    await completeMqd(mqd);
    const fresh = await h.call(admin, 'get', `/inspections/${inspection.id}`);
    const noted = await h.change(checker, 'patch', `/inspections/${inspection.id}`, fresh.body.rowVersion, { notes: 'Scratch on the boom' });
    expect(noted.status, JSON.stringify(noted.body)).toBe(200);
    expect((await finish(security, fleetQr(c))).status).toBe(403);
    expect((await finish(checker, `AXLEOPS-FLEET:${other.orgId}:${c.machine.id}:${c.machine.fleetNo}`)).status).toBe(422);
    expect((await finish(checker, `AXLEOPS-FLEET:${admin.orgId}:${c.machine.id}:WRONG`)).status).toBe(422);
    const dn = await finish(checker, `AXLEOPS-CN:${admin.orgId}:${randomUUID()}:CN-1:${c.machine.fleetNo}`);
    expect(dn.status).toBe(422);
    expect(dn.body.message).toContain('Scan the QR on the machine');
    expect((await getMachine(h, admin, c.machine.id)).operationalStatus).toBe('PHI');
    const done = await finish(checker, fleetQr(c));
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.inspection).toMatchObject({ status: 'Passed', notes: 'Scratch on the boom' });
  });

  it('a machine that never went out has nothing to finish', async () => {
    const c = await rentalChain(h, admin, { phase: ['WON'] });
    const res = await finish(checker, fleetQr(c));
    expect(res.status).toBe(422);
    expect(res.body.message).toContain('No inspection is waiting');
  });
});
