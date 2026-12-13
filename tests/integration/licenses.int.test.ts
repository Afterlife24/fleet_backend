// Third Party Licenses: a fleet's TPC certificate with TPC ID, expiry date and an uploaded file.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { insertFile } from './crmFixtures.js';
import { newMachine, pdfBytes } from './rentalFixtures.js';

let h: Harness;
let admin: Actor; // managing-director
let other: Actor; // another company
let finance: Actor; // fleet view only
let security: Actor; // no fleet access

beforeAll(async () => {
  h = await createHarness({ files: true });
  admin = await h.actor('lic-admin', 'managing-director');
  other = await h.actor('lic-other', 'managing-director');
  finance = await h.addUser(admin, { roleCode: 'finance', branchId: admin.branchId, allBranches: true });
  security = await h.addUser(admin, { roleCode: 'security', branchId: admin.branchId, allBranches: true });
});
afterAll(async () => {
  await h.close();
});

const upload = async (a: Actor = admin) => {
  const res = await h.upload(a, pdfBytes(`lic-${randomUUID()}`), 'TPC certificate.pdf');
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
};
const createLicense = (a: Actor, body: object) => h.create(a, '/licenses', body);

describe('third party licenses', () => {
  it('creates a license, lists it and downloads its file', async () => {
    const m = await newMachine(h, admin);
    const fileId = await upload();
    const res = await createLicense(admin, { machineId: m.id, tpcId: ' TPC-0042 ', expiresOn: '2027-06-30', fileId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      machineId: m.id, fleetNo: m.fleetNo, tpcId: 'TPC-0042', expiresOn: '2027-06-30', fileId, fileName: 'TPC certificate.pdf', active: true,
    });
    expect((await h.audit(admin, 'license.created')).length).toBeGreaterThanOrEqual(1);
    // Task 7: the fleet's TPC expiry is the license's expiry date.
    expect((await h.call(admin, 'get', `/machines/${m.id}`)).body.tpcExpiresOn).toBe('2027-06-30');
    const renewed = await createLicense(admin, { machineId: m.id, tpcId: 'TPC-0043', expiresOn: '2028-06-30', fileId: await upload() });
    expect(renewed.status).toBe(201);
    expect((await h.call(admin, 'get', `/machines/${m.id}`)).body.tpcExpiresOn).toBe('2028-06-30');
    expect((await h.audit(admin, 'machine.tpc_expiry_set')).length).toBeGreaterThanOrEqual(2);

    const list = await h.call(admin, 'get', '/licenses');
    expect(list.status).toBe(200);
    expect(list.body.items.map((l: { id: string }) => l.id)).toContain(res.body.id);
    const byFleet = await h.call(admin, 'get', `/licenses?machineId=${m.id}`);
    expect(byFleet.body.items).toHaveLength(2);

    const download = await h.download(admin, fileId);
    expect(download.status).toBe(200);
    // A fleet viewer may list and download, but not add.
    expect((await h.call(finance, 'get', '/licenses')).status).toBe(200);
    expect((await h.download(finance, fileId)).status).toBe(200);
    expect((await createLicense(finance, { machineId: m.id, tpcId: 'TPC-9', expiresOn: '2027-01-01', fileId })).status).toBe(403);
    // No fleet access: no list and no file.
    expect((await h.call(security, 'get', '/licenses')).status).toBe(403);
    expect((await h.download(security, fileId)).status).not.toBe(200);
  });

  it('refuses a duplicate TPC ID for the same fleet, but allows it for another fleet', async () => {
    const m = await newMachine(h, admin);
    const first = await createLicense(admin, { machineId: m.id, tpcId: 'TPC-DUP', expiresOn: '2027-01-01', fileId: await upload() });
    expect(first.status).toBe(201);
    const dup = await createLicense(admin, { machineId: m.id, tpcId: 'tpc-dup', expiresOn: '2028-01-01', fileId: await upload() });
    expect(dup.status).toBe(409);
    expect(dup.body.fieldErrors.tpcId).toBe('duplicate');
    const m2 = await newMachine(h, admin);
    expect((await createLicense(admin, { machineId: m2.id, tpcId: 'TPC-DUP', expiresOn: '2027-01-01', fileId: await upload() })).status).toBe(201);
  });

  it('validates the fleet, the TPC ID, the expiry date and the file', async () => {
    const m = await newMachine(h, admin);
    const fileId = await upload();
    const base = { machineId: m.id, tpcId: 'TPC-1', expiresOn: '2027-01-01', fileId };
    for (const bad of [
      { machineId: randomUUID() }, { tpcId: '' }, { tpcId: '   ' }, { expiresOn: '2027-02-30' }, { expiresOn: undefined }, { extra: 1 },
    ]) {
      const res = await createLicense(admin, { ...base, ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(422);
    }
    expect((await createLicense(admin, { ...base, fileId: randomUUID() })).status).toBe(404);
    const pending = await insertFile(h, admin, { storage: 'Verified', scan: 'Pending' });
    const notClean = await createLicense(admin, { ...base, fileId: pending });
    expect(notClean.status).toBe(422);
    expect(notClean.body.code).toBe('FILE_INVALID');
    expect(await h.sql(admin, 'SELECT 1 FROM licenses WHERE machine_id = $1', [m.id])).toHaveLength(0);
  });

  it("another company sees neither the license nor its file, and cannot use another company's fleet", async () => {
    const m = await newMachine(h, admin);
    const fileId = await upload();
    const lic = (await createLicense(admin, { machineId: m.id, tpcId: 'TPC-X', expiresOn: '2027-01-01', fileId })).body;
    expect((await h.call(other, 'get', `/licenses/${lic.id}`)).status).toBe(404);
    expect((await h.call(other, 'get', '/licenses')).body.items.map((l: { id: string }) => l.id)).not.toContain(lic.id);
    expect((await h.download(other, fileId)).status).toBe(404);
    const otherFile = await upload(other);
    expect((await createLicense(other, { machineId: m.id, tpcId: 'TPC-Y', expiresOn: '2027-01-01', fileId: otherFile })).status).toBe(422);
  });
});
