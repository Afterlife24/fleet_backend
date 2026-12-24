// Customer LPO attachment: the LPO carries the attached file's name and type, and the file downloads only for people
// who may see the LPO (lpos.read in the quotation's branch scope; own quotations for own-records roles).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { newCustomer, newQuotation } from './crmFixtures.js';
import { pdfBytes } from './rentalFixtures.js';

let h: Harness;
let admin: Actor; // managing-director
let finance: Actor; // lpos.read
let driver: Actor; // no LPO access
let exec1: Actor; // own records only
let exec2: Actor;
let other: Actor; // another company

beforeAll(async () => {
  h = await createHarness({ files: true });
  admin = await h.actor('lpo-file', 'managing-director');
  finance = await h.addUser(admin, { roleCode: 'finance', branchId: admin.branchId, allBranches: true });
  driver = await h.addUser(admin, { roleCode: 'driver', branchId: admin.branchId, allBranches: true });
  exec1 = await h.addUser(admin, { roleCode: 'sales-executive', branchId: admin.branchId, allBranches: true });
  exec2 = await h.addUser(admin, { roleCode: 'sales-executive', branchId: admin.branchId, allBranches: true, sameRoleAs: exec1 });
  other = await h.actor('lpo-file-other', 'managing-director');
});
afterAll(async () => {
  await h.close();
});

async function lpoWithFile(owner: Actor = admin, name = 'Customer LPO 2026-001.pdf') {
  const customer = await newCustomer(h, admin);
  const q = await newQuotation(h, owner, customer.id);
  const up = await h.upload(owner, pdfBytes(`lpo-${randomUUID()}`), name, 'application/pdf');
  expect(up.status, JSON.stringify(up.body)).toBe(201);
  const res = await h.create(owner, '/customer-lpos', {
    quotationId: q.id, customerId: q.customerId, lpoNo: `LPO/${randomUUID().slice(0, 8)}`, receivedOn: '2026-03-02', fileId: up.body.id,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; fileId: string; fileName: string; fileContentType: string; rowVersion: number };
}

describe('LPO attachment', () => {
  it('returns the file name and type with the LPO, in the list and the detail', async () => {
    const lpo = await lpoWithFile();
    expect(lpo).toMatchObject({ fileName: 'Customer LPO 2026-001.pdf', fileContentType: 'application/pdf' });
    const list = await h.call(admin, 'get', '/customer-lpos?pageSize=100');
    expect(list.body.items.find((l: { id: string }) => l.id === lpo.id)).toMatchObject({ fileId: lpo.fileId, fileName: 'Customer LPO 2026-001.pdf' });
    expect((await h.call(admin, 'get', `/customer-lpos/${lpo.id}`)).body.fileName).toBe('Customer LPO 2026-001.pdf');
  });

  it('an LPO without a file has no file name', async () => {
    const customer = await newCustomer(h, admin);
    const q = await newQuotation(h, admin, customer.id);
    const res = await h.create(admin, '/customer-lpos', { quotationId: q.id, customerId: q.customerId, lpoNo: `LPO/${randomUUID().slice(0, 8)}`, receivedOn: '2026-03-02' });
    expect(res.body).toMatchObject({ fileId: null, fileName: null, fileContentType: null });
  });

  it('downloads for those who may see the LPO, and for nobody else', async () => {
    const lpo = await lpoWithFile();
    const ok = await h.download(admin, lpo.fileId);
    expect(ok.status).toBe(200);
    expect((ok.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await h.download(finance, lpo.fileId)).status).toBe(200);
    expect([403, 404]).toContain((await h.download(driver, lpo.fileId)).status); // no LPO access
    expect((await h.download(other, lpo.fileId)).status).toBe(404);
  });

  it('own-records roles download only the LPO files of their own quotations', async () => {
    const mine = await lpoWithFile(exec1);
    expect((await h.download(exec1, mine.fileId)).status).toBe(200);
    expect((await h.download(exec2, mine.fileId)).status).toBe(404);
  });

  it('a replaced file is the one listed', async () => {
    const lpo = await lpoWithFile();
    const up = await h.upload(admin, pdfBytes(`lpo-${randomUUID()}`), 'Revised LPO.pdf', 'application/pdf');
    const res = await h.change(admin, 'patch', `/customer-lpos/${lpo.id}`, lpo.rowVersion, { fileId: up.body.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ fileId: up.body.id, fileName: 'Revised LPO.pdf' });
  });
});
