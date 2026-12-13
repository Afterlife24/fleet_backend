// Every upload goes through the scanner. An old client that still sends `?source=app-generated` gets no shortcut:
// the file stays Pending until the scanner says Clean, so it cannot be downloaded or used as a document's PDF.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { newCustomer, newQuotation } from './crmFixtures.js';
import { newMachine, pdfBytes } from './rentalFixtures.js';
import { inTenant, migratorUrl } from './testDb.js';

let h: Harness;
let admin: Actor;

beforeAll(async () => {
  // The placeholder scanner never answers, like a scanner that has not finished.
  h = await createHarness({ files: true, unconfiguredScanner: true });
  admin = await h.actor('scan-admin', 'managing-director');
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
  return dn.body as { id: string };
}
const generateBody = (dnId: string, fileId: string) => ({
  documentType: 'DN', ownerId: dnId, templateVersion: 'dn-1', snapshotSchemaVersion: '3', dataSnapshot: { n: 1 }, fileId,
});

describe('uploads cannot skip the scan', () => {
  it.each([['no source', undefined], ['source=app-generated', 'app-generated'], ['an unknown source', 'trusted']])(
    '%s: the file stays Pending, is not downloadable and cannot become a document PDF',
    async (_label, source) => {
      const dn = await newDeliveryNote();
      const up = await h.upload(admin, pdfBytes('plain'), 'DN-1.pdf', 'application/pdf', source);
      expect(up.status, JSON.stringify(up.body)).toBe(201);
      expect(up.body).toMatchObject({ scanStatus: 'Pending', storageState: 'Verified' });
      expect(up.body).not.toHaveProperty('scanSkipped');

      expect((await h.download(admin, up.body.id)).status).toBe(403);
      const gen = await h.create(admin, '/documents/generate', generateBody(dn.id, up.body.id));
      expect(gen.status).toBe(422);
      expect(gen.body.code).toBe('FILE_INVALID');
    },
  );

  it('the database no longer has a way to mark a file as scan-skipped', async () => {
    const rows = await inTenant(migratorUrl(), admin.orgId, async (c) =>
      (await c.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'files' AND column_name = 'scan_skipped'")).rows,
    );
    expect(rows).toHaveLength(0);
  });
});
