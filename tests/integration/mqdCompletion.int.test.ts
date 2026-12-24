// MQD: Save keeps the report editable; Complete locks it (no edits, no new photos).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { pngBytes, rentalChain } from './rentalFixtures.js';

let h: Harness;
let admin: Actor;
let other: Actor;

beforeAll(async () => {
  h = await createHarness({ files: true });
  admin = await h.actor('mqd-done', 'managing-director');
  other = await h.actor('mqd-done-other', 'managing-director');
});
afterAll(async () => {
  await h.close();
});

async function newMqd() {
  const c = await rentalChain(h, admin);
  const res = await h.create(admin, '/mqd-reports', {
    bookingId: c.booking.id, phase: 'HIRE', hirerName: 'DEF Trading LLC', formSchemaVersion: 'v1', fields: { hourMeter: '120' },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { ...(res.body as { id: string; number: string; rowVersion: number; status: string }), chain: c };
}
const OFF_HIRE = { offHireJA: 'JKL', offHireHirer: 'Mr KLM', offHireDate: '2027-03-09', offHireHirerSign: 'true' };
/** Step 1 saved (On Hire locked), step 2 filled (an Off Hire photo and the Off Hire details). Returns the row version. */
async function readyToComplete(m: { id: string; rowVersion: number }): Promise<number> {
  const saved = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, m.rowVersion, { fields: { hourMeter: '120', onHireSaved: 'true' } });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const up = await h.upload(admin, pngBytes(), 'off.png', 'image/png');
  expect((await h.create(admin, '/evidence', { fileId: up.body.id, mqdReportId: m.id, photoRole: 'off_photoBodyLeft' })).status).toBe(201);
  const off = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, saved.body.rowVersion, {
    fields: { hourMeter: '120', onHireSaved: 'true', ...OFF_HIRE },
  });
  expect(off.status, JSON.stringify(off.body)).toBe(200);
  return off.body.rowVersion as number;
}
const complete = (a: Actor, id: string, version: number) => h.change(a, 'post', `/mqd-reports/${id}/complete`, version, {});
const addPhoto = async (id: string) => {
  const up = await h.upload(admin, pngBytes(), 'p.png', 'image/png');
  expect(up.status).toBe(201);
  return h.create(admin, '/evidence', { fileId: up.body.id, mqdReportId: id, photoRole: 'photoBodyLeft' });
};

describe('MQD save and complete', () => {
  it('a saved MQD is a Draft and can be edited again and given photos', async () => {
    const m = await newMqd();
    expect(m).toMatchObject({ status: 'Draft', completedAt: null, completedByName: null });
    const first = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, m.rowVersion, { fields: { hourMeter: '121' } });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const second = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, first.body.rowVersion, { hirerName: 'DEF Trading' });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ status: 'Draft', hirerName: 'DEF Trading', fields: { hourMeter: '121' } });
    expect((await addPhoto(m.id)).status).toBe(201);
  });

  it('On Hire saved: On Hire is locked, photos are never replaced, Off Hire photos open', async () => {
    const m = await newMqd();
    const photo = async (role: string) => {
      const up = await h.upload(admin, pngBytes(), 'p.png', 'image/png');
      return h.create(admin, '/evidence', { fileId: up.body.id, mqdReportId: m.id, photoRole: role });
    };
    expect((await photo('off_photoBodyLeft')).status).toBe(422); // Off Hire before On Hire is saved
    expect((await photo('photoBodyLeft')).status).toBe(201);
    expect((await photo('photoBodyLeft')).status).toBe(422); // no replacing
    const saved = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, m.rowVersion, {
      fields: { hourMeter: '120', onHireJA: 'JKL', onHireSaved: 'true' },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await photo('photoPlatform')).status).toBe(422); // On Hire photos are locked
    const edit = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, saved.body.rowVersion, {
      fields: { hourMeter: '120', onHireJA: 'CHANGED', onHireSaved: 'true' },
    });
    expect(edit.status).toBe(422);
    expect(edit.body.fieldErrors.fields).toBe('on_hire_locked');
    const unlock = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, saved.body.rowVersion, { fields: { onHireJA: 'JKL' } });
    expect(unlock.status).toBe(422);
    expect((await photo('off_photoBodyLeft')).status).toBe(201);
    expect((await photo('off_photoBodyLeft')).status).toBe(422);
  });

  it('Complete locks the MQD: no edits, no new photos, and it cannot be completed twice', async () => {
    const m = await newMqd();
    const version = await readyToComplete(m);
    const before = Date.now();
    const done = await complete(admin, m.id, version);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ status: 'Completed', completedByName: expect.any(String), rowVersion: version + 1 });
    expect(Date.parse(done.body.completedAt)).toBeGreaterThanOrEqual(before - 5000);
    expect((await h.audit(admin, 'mqd_report.completed')).length).toBeGreaterThanOrEqual(1);

    const edit = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, done.body.rowVersion, { fields: { hourMeter: '999' } });
    expect(edit.status).toBe(422);
    expect(edit.body.fieldErrors.status).toBe('completed');
    expect(edit.body.message).toContain('can no longer be edited');

    const up = await h.upload(admin, pngBytes(), 'p.png', 'image/png');
    const photo = await h.create(admin, '/evidence', { fileId: up.body.id, mqdReportId: m.id, photoRole: 'off_photoPlatform' });
    expect(photo.status).toBe(422);
    expect(photo.body.fieldErrors.mqdReportId).toBe('completed');

    const again = await complete(admin, m.id, done.body.rowVersion);
    expect(again.status).toBe(422);
    expect(again.body.fieldErrors.status).toBe('already_completed');

    const read = await h.call(admin, 'get', `/mqd-reports/${m.id}`);
    expect(read.body).toMatchObject({ status: 'Completed', fields: { hourMeter: '120', ...OFF_HIRE }, rowVersion: done.body.rowVersion });
  });
  it('an On Hire MQD completes only after On Hire is saved and the Off Hire photos and details are in', async () => {
    const m = await newMqd();
    const early = await complete(admin, m.id, m.rowVersion);
    expect(early.status).toBe(422);
    expect(early.body.fieldErrors.status).toBe('on_hire_not_saved');
    const saved = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, m.rowVersion, { fields: { hourMeter: '120', onHireSaved: 'true' } });
    const nothing = await complete(admin, m.id, saved.body.rowVersion);
    expect(nothing.status).toBe(422);
    expect(nothing.body.fieldErrors).toEqual({
      offHireJA: 'required', offHireHirer: 'required', offHireDate: 'required', offHireHirerSign: 'required', offHirePhotos: 'required',
    });
    expect(nothing.body.message).toContain('upload the Off Hire photos and fill in the Off Hire details');
    const details = await h.change(admin, 'patch', `/mqd-reports/${m.id}`, saved.body.rowVersion, {
      fields: { hourMeter: '120', onHireSaved: 'true', ...OFF_HIRE },
    });
    expect((await complete(admin, m.id, details.body.rowVersion)).body.fieldErrors).toEqual({ offHirePhotos: 'required' });
    expect((await h.call(admin, 'get', `/mqd-reports/${m.id}`)).body.status).toBe('Draft');
  });
  it('a duplicate names the fleet, the booking and the existing MQD', async () => {
    const m = await newMqd();
    const res = await h.create(admin, '/mqd-reports', {
      bookingId: m.chain.booking.id, phase: 'HIRE', hirerName: 'DEF Trading LLC', formSchemaVersion: 'v1', fields: {},
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('DUPLICATE');
    expect(res.body.fieldErrors).toMatchObject({ bookingId: 'duplicate', existingId: m.id });
    const [b] = await h.sql<{ fleet_no: string; reference: string }>(
      admin, 'SELECT m.fleet_no, b.reference FROM bookings b JOIN machines m ON m.id = b.machine_id WHERE b.id = $1', [m.chain.booking.id],
    );
    expect(res.body.message).toBe(
      `Fleet ${b.fleet_no} already has an On Hire (delivery) MQD for booking ${b.reference}: ${m.number}. Open it instead of creating a new one.`,
    );
  });

  it('Complete needs the current row version, and another company cannot see the MQD', async () => {
    const m = await newMqd();
    await readyToComplete(m);
    const stale = await complete(admin, m.id, m.rowVersion + 9);
    expect(stale.status).toBe(409);
    expect((await h.call(admin, 'get', `/mqd-reports/${m.id}`)).body.status).toBe('Draft');
    expect((await complete(other, m.id, m.rowVersion)).status).toBe(404);
  });
});
