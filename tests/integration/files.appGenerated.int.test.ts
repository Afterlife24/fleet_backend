// Generate PDF on AWS: the placeholder scanner leaves every file Pending. A PDF built by the app can be stored as
// Clean without a scan, but only as the generated PDF of a document. Everything else still needs a real scan.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { newCustomer, newQuotation } from './crmFixtures.js';
import { newMachine, pdfBytes, pngBytes } from './rentalFixtures.js';

let h: Harness;
let admin: Actor;

beforeAll(async () => {
  h = await createHarness({ files: true, unconfiguredScanner: true });
  admin = await h.actor('fs-admin', 'managing-director');
});
afterAll(async () => {
  await h.close();
});

async function newDeliveryNote() {
  const customer = await newCustomer(h, admin);
  const machine = await newMachine(h, admin);
  const q = await newQuotation(h, admin, customer.id, { machineId: machine.id, hireStartDate: '2026-12-10', hireEndDate: '2027-03-09' });
  const dn = await h.create(admin, '/delivery-notes', { quotationId: q.id });
  expect(dn.status, JSON.stringify(dn.body)).toBe(201);
  return dn.body as { id: string; number: string };
}
const generateBody = (dnId: string, fileId: string) => ({
  documentType: 'DN', ownerId: dnId, templateVersion: 'dn-1', snapshotSchemaVersion: '3', dataSnapshot: { n: 1 }, fileId,
});

describe('placeholder scanner (AWS today)', () => {
  it('leaves a normal upload Pending, so the document cannot be generated from it', async () => {
    const dn = await newDeliveryNote();
    const up = await h.upload(admin, pdfBytes('plain'));
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ scanStatus: 'Pending', scanSkipped: false });
    const gen = await h.create(admin, '/documents/generate', generateBody(dn.id, up.body.id));
    expect(gen.status).toBe(422);
    expect(gen.body.code).toBe('FILE_INVALID');
    expect((await h.download(admin, up.body.id)).status).toBe(403);
  });
});

describe('app-generated PDF', () => {
  it('is stored Clean without a scan and becomes the generated PDF of the delivery note', async () => {
    const dn = await newDeliveryNote();
    const up = await h.upload(admin, pdfBytes('generated'), 'DN-1.pdf', 'application/pdf', 'app-generated');
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    expect(up.body).toMatchObject({ scanStatus: 'Clean', scanSkipped: true, storageState: 'Verified' });
    const gen = await h.create(admin, '/documents/generate', generateBody(dn.id, up.body.id));
    expect(gen.status, JSON.stringify(gen.body)).toBe(201);
    expect(gen.body).toMatchObject({ documentType: 'DN', ownerId: dn.id });
    expect((await h.download(admin, up.body.id)).status).toBe(200);
    const audit = await h.audit(admin, 'file.scanned');
    expect(audit.some((a) => (a.reason ?? '').includes('app-generated') && (a.after_data as { scanSkipped?: boolean }).scanSkipped === true)).toBe(true);
  });

  it('cannot be attached as a signed copy, an LPO file or any other file', async () => {
    const dn = await newDeliveryNote();
    const pdf = await h.upload(admin, pdfBytes('doc'), 'DN.pdf', 'application/pdf', 'app-generated');
    const gen = await h.create(admin, '/documents/generate', generateBody(dn.id, pdf.body.id));
    expect(gen.status, JSON.stringify(gen.body)).toBe(201);
    const skipped = await h.upload(admin, pdfBytes('smuggled'), 'x.pdf', 'application/pdf', 'app-generated');
    expect(skipped.status).toBe(201);
    const attach = await h.create(
      admin, `/documents/${gen.body.id}/versions/${gen.body.currentVersionId}/files`, { fileId: skipped.body.id, fileRole: 'Signed Copy' },
    );
    expect(attach.status).toBe(422);
    expect(attach.body.fieldErrors.fileId).toBe('scan_skipped');
    const customer = await newCustomer(h, admin);
    const q = await newQuotation(h, admin, customer.id);
    const lpo = await h.create(admin, '/customer-lpos', {
      quotationId: q.id, customerId: customer.id, lpoNo: `LPO-${randomUUID().slice(0, 6)}`, receivedOn: '2026-12-01', fileId: skipped.body.id,
    });
    expect(lpo.status).toBe(422);
    expect(lpo.body.code).toBe('FILE_INVALID');
  });

  it('only a PDF can use the flag, and an unknown source is refused', async () => {
    const png = await h.upload(admin, pngBytes(), 'p.png', 'image/png', 'app-generated');
    expect(png.status).toBe(422);
    expect(png.body.code).toBe('FILE_INVALID');
    const other = await h.upload(admin, pdfBytes('x'), 'x.pdf', 'application/pdf', 'trusted');
    expect(other.status).toBe(422);
    const notPdf = await h.upload(admin, Buffer.from('this is not a pdf at all'), 'x.pdf', 'application/pdf', 'app-generated');
    expect(notPdf.status).toBe(422);
  });
});
