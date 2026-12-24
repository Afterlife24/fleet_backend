// Task 13.10: quotations API including tenant isolation, branch scope and own-records (T18).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Actor, type Harness } from './apiHarness.js';
import { changePhase, newCustomer, newQuotation } from './crmFixtures.js';

let h: Harness;
let admin: Actor; // managing-director
let other: Actor; // another company
let reader: Actor; // finance: quotations.read only
let plain: Actor; // driver: nothing
let customerId: string;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.actor('qt-admin', 'managing-director');
  other = await h.actor('qt-other', 'managing-director');
  reader = await h.addUser(admin, { roleCode: 'finance', branchId: admin.branchId, allBranches: true });
  plain = await h.addUser(admin, { roleCode: 'driver', branchId: admin.branchId, allBranches: true });
  customerId = (await newCustomer(h, admin)).id;
});

afterAll(async () => {
  await h.close();
});

describe('create', () => {
  it('requires an Idempotency-Key, starts AWAITING, numbers it, writes the first history row and replays', async () => {
    const body = { customerId, amount: '2500.5', crmHaReference: 'HA-2026-00009' };
    expect((await h.call(admin, 'post', '/quotations').send(body)).status).toBe(422);

    const key = randomUUID();
    const first = await h.create(admin, '/quotations', body, key);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      phase: 'AWAITING', amount: '2500.500000', currencyCode: 'AED', rowVersion: 1, salesUserId: admin.userId, wonAt: null,
      crmHaReference: 'HA-2026-00009',
    });
    expect(first.body.quotationNo).toMatch(/^QT-\d{4}\d{4,}$/);

    const hist = await h.sql<{ from_phase: string | null; to_phase: string; source: string; actor_user_id: string }>(
      admin, 'SELECT from_phase, to_phase, source, actor_user_id FROM quotation_phase_history WHERE quotation_id = $1', [first.body.id],
    );
    expect(hist).toEqual([{ from_phase: null, to_phase: 'AWAITING', source: 'MANUAL', actor_user_id: admin.userId }]);

    const replay = await h.create(admin, '/quotations', body, key);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    const conflict = await h.create(admin, '/quotations', { ...body, amount: '1' }, key);
    expect(conflict.status).toBe(409);
    const second = await newQuotation(h, admin, customerId);
    expect(second.quotationNo).not.toBe(first.body.quotationNo);
    expect((await h.audit(admin, 'quotation.created')).length).toBeGreaterThanOrEqual(2);
  });

  it('validates currency and amount exactly', async () => {
    for (const bad of [
      { amount: '-1' }, { amount: 'abc' }, { amount: '1e3' }, { amount: '' }, { currencyCode: 'aed' }, { currencyCode: 'AEDX' },
      { currencyCode: 'AE' }, { extra: 1 }, { customerId: 'nope' }, { validUntil: '2026-02-30' },
    ]) {
      expect((await h.create(admin, '/quotations', { customerId, amount: '1', ...bad })).status, JSON.stringify(bad)).toBe(422);
    }
    const ok = await h.create(admin, '/quotations', { customerId, amount: 0, currencyCode: 'USD' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ amount: '0.000000', currencyCode: 'USD' });
    expect((await h.change(admin, 'patch', `/quotations/${ok.body.id}`, 1, { amount: '-5' })).status).toBe(422);
    expect((await h.change(admin, 'patch', `/quotations/${ok.body.id}`, 1, { currencyCode: 'usd' })).status).toBe(422);
  });

  it('gives distinct numbers to concurrent creates', async () => {
    const o = await h.actor('qt-concurrent', 'managing-director');
    const c = await newCustomer(h, o);
    const results = await Promise.all(Array.from({ length: 8 }, () => h.create(o, '/quotations', { customerId: c.id, amount: '1' })));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
    const numbers = results.map((r) => r.body.quotationNo as string);
    expect(new Set(numbers).size).toBe(8);
  });
});

describe('update, list and filters', () => {
  it('updates with If-Match, rejects stale and missing versions and audits the change', async () => {
    const q = await newQuotation(h, admin, customerId);
    expect((await h.call(admin, 'patch', `/quotations/${q.id}`).send({ notes: 'x' })).status).toBe(428);
    const upd = await h.change(admin, 'patch', `/quotations/${q.id}`, 1, { contactName: 'Renamed POC', amount: '1234.5', notes: 'n' });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ contactName: 'Renamed POC', amount: '1234.500000', rowVersion: 2, phase: 'AWAITING' });
    expect(upd.headers.etag).toBe('"2"');
    expect((await h.change(admin, 'patch', `/quotations/${q.id}`, 1, { notes: 'stale' })).body.code).toBe('STALE_VERSION');
    // The phase is changed only through the phase endpoint.
    expect((await h.change(admin, 'patch', `/quotations/${q.id}`, 2, { phase: 'WON' })).status).toBe(422);
    const events = await h.audit(admin, 'quotation.updated');
    expect(events.some((e) => (e.after_data as { contactName?: string }).contactName === 'Renamed POC')).toBe(true);
  });

  it('filters by phase, customer, branch, sales user and number, and paginates', async () => {
    const o = await h.actor('qt-list', 'managing-director');
    const branch2 = await h.addBranch(o, 'B2');
    const c1 = await newCustomer(h, o, 'One');
    const c2 = await newCustomer(h, o, 'Two');
    const a = await newQuotation(h, o, c1.id, { contactName: 'Alpha 100%', branchId: o.branchId });
    const b = await newQuotation(h, o, c2.id, { branchId: branch2 });
    await newQuotation(h, o, c2.id);
    const t = await changePhase(h, o, b.id, 1, { toPhase: 'TENDER' });
    expect(t.status).toBe(200);

    const all = await h.call(o, 'get', '/quotations?pageSize=2&sort=createdAt');
    expect(all.body).toMatchObject({ page: 1, pageSize: 2, total: 3 });
    expect(all.body.items).toHaveLength(2);
    expect((await h.call(o, 'get', '/quotations?pageSize=2&page=2&sort=createdAt')).body.items).toHaveLength(1);
    const ids = async (qs: string) => ((await h.call(o, 'get', `/quotations?${qs}`)).body.items as { id: string }[]).map((x) => x.id);
    expect(await ids('phase=TENDER')).toEqual([b.id]);
    expect(await ids(`customerId=${c1.id}`)).toEqual([a.id]);
    expect(await ids(`branchId=${branch2}`)).toEqual([b.id]);
    expect(await ids(`salesUserId=${o.userId}`)).toHaveLength(3);
    expect(await ids(`salesUserId=${randomUUID()}`)).toEqual([]);
    expect(await ids(`number=${encodeURIComponent(a.quotationNo)}`)).toEqual([a.id]);
    expect(await ids(`q=${encodeURIComponent('100%')}`)).toEqual([a.id]);
    expect((await h.call(o, 'get', '/quotations?phase=NOPE')).status).toBe(422);
    expect((await h.call(o, 'get', '/quotations?sort=password')).status).toBe(422);
  });
});

describe('IMMUTABLE_FIELD once a hire agreement exists', () => {
  it('rejects a changed customer or amount, allows other edits and re-sent values, and lifts after cancellation', async () => {
    const c2 = await newCustomer(h, admin);
    const q = await newQuotation(h, admin, customerId, { amount: '100' });
    const agreement = await h.create(admin, '/hire-agreements', {
      quotationId: q.id, customerId, equipmentName: 'Boom', equipmentModel: 'B1', serialNumber: 'S1', deliveryLocation: 'Site',
      hireStartDate: '2026-01-01', hireEndDate: '2026-02-01', monthlyRental: '100', paymentTerms: '30 days', paymentMethod: 'Cheque',
    });
    expect(agreement.status).toBe(201);

    const amount = await h.change(admin, 'patch', `/quotations/${q.id}`, 1, { amount: '101' });
    expect(amount.status).toBe(422);
    expect(amount.body).toMatchObject({ code: 'IMMUTABLE_FIELD', fieldErrors: { amount: 'immutable' } });
    const cust = await h.change(admin, 'patch', `/quotations/${q.id}`, 1, { customerId: c2.id });
    expect(cust.body).toMatchObject({ code: 'IMMUTABLE_FIELD', fieldErrors: { customerId: 'immutable' } });
    // The same values and non-commercial fields are fine.
    const same = await h.change(admin, 'patch', `/quotations/${q.id}`, 1, { amount: '100.000', customerId, notes: 'fine' });
    expect(same.status).toBe(200);

    const cancelled = await h.change(admin, 'patch', `/hire-agreements/${agreement.body.id}`, agreement.body.rowVersion, { status: 'Cancelled' });
    expect(cancelled.status).toBe(200);
    expect((await h.change(admin, 'patch', `/quotations/${q.id}`, 2, { amount: '101' })).status).toBe(200);
  });
});

describe('CRM details (probability, priority, contact, expected closing, source, referral, tags)', () => {
  it('stores and updates the details, validates them, and returns names for the salesperson and history', async () => {
    const q = await newQuotation(h, admin, customerId, {
      probability: 40, priority: 2, contactName: ' Mr ABC ', contactPhone: '+971 50 111 2222', expectedClosing: '2026-12-31',
      source: 'Referral', referredBy: 'DEF Trading', tags: ['Boom lift', 'Urgent', 'Boom lift'],
    });
    const got = (await h.call(admin, 'get', `/quotations/${q.id}`)).body;
    expect(got).toMatchObject({
      probability: 40, priority: 2, contactName: 'Mr ABC', contactPhone: '+971 50 111 2222', expectedClosing: '2026-12-31',
      source: 'Referral', referredBy: 'DEF Trading', tags: ['Boom lift', 'Urgent'], salesUserName: 'Test User',
    });
    const upd = await h.change(admin, 'patch', `/quotations/${q.id}`, got.rowVersion, { probability: 75, priority: 3, tags: [], source: null });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body).toMatchObject({ probability: 75, priority: 3, tags: [], source: null, contactName: 'Mr ABC' });
    for (const bad of [{ probability: 101 }, { probability: -1 }, { priority: 4 }, { source: 'Billboard' }, { expectedClosing: '2026-13-01' }]) {
      expect((await h.change(admin, 'patch', `/quotations/${q.id}`, upd.body.rowVersion, bad)).status, JSON.stringify(bad)).toBe(422);
    }
    const history = (await h.call(admin, 'get', `/quotations/${q.id}/history`)).body.items;
    expect(history[0]).toMatchObject({ toPhase: 'AWAITING', actorName: 'Test User' });
    // Defaults for a quotation created without the details; the POC comes from the customer.
    const plain = (await h.call(admin, 'get', `/quotations/${(await newQuotation(h, admin, customerId)).id}`)).body;
    expect(plain).toMatchObject({ probability: null, priority: 0, tags: [], source: null, contactName: 'Contact Person', contactPhone: '+971 4 000 0000' });
  });
});

describe('the automatic blank hire agreement', () => {
  it('is created with the quotation, numbered with it, and follows a customer change while it is still blank', async () => {
    const c2 = await newCustomer(h, admin, 'Second Customer');
    const q = await newQuotation(h, admin, customerId, { amount: '100' });
    const [draft] = await h.sql<{ agreement_no: string; status: string; customer_id: string; hire_start_date: string | null }>(
      admin, 'SELECT agreement_no, status, customer_id, hire_start_date FROM hire_agreements WHERE quotation_id = $1', [q.id],
    );
    expect(draft).toMatchObject({ agreement_no: q.quotationNo, status: 'Draft', customer_id: customerId, hire_start_date: null });
    const moved = await h.change(admin, 'patch', `/quotations/${q.id}`, q.rowVersion, { customerId: c2.id, amount: '150' });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const [after] = await h.sql<{ customer_id: string; customer_snapshot: { name: string } }>(
      admin, 'SELECT customer_id, customer_snapshot FROM hire_agreements WHERE quotation_id = $1', [q.id],
    );
    expect(after).toMatchObject({ customer_id: c2.id, customer_snapshot: { name: 'Second Customer' } });
  });
});

describe('own-records restriction for sales roles', () => {
  it('lets a restricted sales executive see and change only quotations assigned to them', async () => {
    const o = await h.actor('qt-own', 'managing-director');
    const exec1 = await h.addUser(o, { roleCode: 'sales-executive', branchId: o.branchId, allBranches: true });
    const exec2 = await h.addUser(o, { roleCode: 'sales-executive', branchId: o.branchId, allBranches: true, sameRoleAs: exec1 });
    const manager = await h.addUser(o, { roleCode: 'sales-manager', branchId: o.branchId, allBranches: true });
    const c = await newCustomer(h, o);
    const mine = await newQuotation(h, exec1, c.id);
    const theirs = await newQuotation(h, exec2, c.id);
    const assigned = await newQuotation(h, o, c.id, { salesUserId: exec1.userId });
    const unassigned = await newQuotation(h, o, c.id);

    const seen = async (a: Actor) => ((await h.call(a, 'get', '/quotations')).body.items as { id: string }[]).map((x) => x.id).sort();
    expect(await seen(exec1)).toEqual([mine.id, assigned.id].sort());
    expect(await seen(exec2)).toEqual([theirs.id]);
    expect((await seen(manager)).length).toBe(4);
    expect((await h.call(exec1, 'get', '/quotations')).body.total).toBe(2);

    for (const id of [theirs.id, unassigned.id]) {
      expect((await h.call(exec1, 'get', `/quotations/${id}`)).status).toBe(404);
      expect((await h.call(exec1, 'get', `/quotations/${id}/history`)).status).toBe(404);
      expect((await h.change(exec1, 'patch', `/quotations/${id}`, 1, { notes: 'hijack' })).status).toBe(404);
      expect((await changePhase(h, exec1, id, 1, { toPhase: 'TENDER' })).status).toBe(404);
    }
    expect((await h.call(exec1, 'get', `/quotations/${assigned.id}`)).status).toBe(200);
    expect((await changePhase(h, exec1, mine.id, 1, { toPhase: 'TENDER' })).status).toBe(200);
    expect((await h.call(exec1, 'get', `/quotations?salesUserId=${exec2.userId}`)).body.items).toEqual([]);

    // A restricted role cannot assign records to someone else.
    const give = await h.create(exec1, '/quotations', { customerId: c.id, amount: '1', salesUserId: exec2.userId });
    expect(give.status).toBe(403);
    expect((await h.change(exec1, 'patch', `/quotations/${mine.id}`, 2, { salesUserId: exec2.userId })).status).toBe(403);
    // A manager sees and edits everything.
    expect((await h.change(manager, 'patch', `/quotations/${theirs.id}`, 1, { notes: 'by manager' })).status).toBe(200);
  });
});

describe('branch scope', () => {
  it('hides quotations of other branches from a branch-scoped user and forbids writing into them', async () => {
    const o = await h.actor('qt-branch', 'managing-director');
    const branch2 = await h.addBranch(o, 'B2');
    const c = await newCustomer(h, o);
    const mineQ = await newQuotation(h, o, c.id, { branchId: o.branchId });
    const theirsQ = await newQuotation(h, o, c.id, { branchId: branch2 });
    const scoped = await h.addUser(o, { roleCode: 'sales-manager', branchId: o.branchId, allBranches: false });
    const ids = ((await h.call(scoped, 'get', '/quotations')).body.items as { id: string }[]).map((x) => x.id);
    expect(ids).toEqual([mineQ.id]);
    expect((await h.call(scoped, 'get', `/quotations/${theirsQ.id}`)).status).toBe(404);
    expect((await changePhase(h, scoped, theirsQ.id, 1, { toPhase: 'TENDER' })).status).toBe(404);
    const place = await h.create(scoped, '/quotations', { customerId: c.id, amount: '1', branchId: branch2 });
    expect(place.status).toBe(403);
  });
});

describe('tenant isolation and permissions (T18)', () => {
  it('rejects a customer of another organization and hides another company\'s quotations', async () => {
    const foreignCustomer = await newCustomer(h, other);
    const res = await h.create(admin, '/quotations', { customerId: foreignCustomer.id, amount: '1' });
    expect(res.status).toBe(422);
    expect(res.body.fieldErrors.customerId).toBe('not_found');

    const theirs = await newQuotation(h, other, foreignCustomer.id);
    expect((await h.call(admin, 'get', `/quotations/${theirs.id}`)).status).toBe(404);
    expect((await h.call(admin, 'get', `/quotations/${theirs.id}/history`)).status).toBe(404);
    expect((await h.change(admin, 'patch', `/quotations/${theirs.id}`, 1, { notes: 'Hijack' })).status).toBe(404);
    expect((await changePhase(h, admin, theirs.id, 1, { toPhase: 'TENDER' })).status).toBe(404);
    expect((await h.call(admin, 'get', '/quotations/not-a-uuid')).status).toBe(404);
    for (const path of ['/quotations', '/quotations?q=Foreign', `/quotations?number=${theirs.quotationNo}`, `/quotations?customerId=${foreignCustomer.id}`]) {
      const list = await h.call(admin, 'get', path);
      expect(list.status).toBe(200);
      expect((list.body.items as { id: string }[]).map((x) => x.id)).not.toContain(theirs.id);
    }
    const own = await h.call(other, 'get', `/quotations/${theirs.id}`);
    expect(own.body).toMatchObject({ phase: 'AWAITING', rowVersion: 1 });
  });

  it('answers 403 for same-company roles without the permission', async () => {
    const q = await newQuotation(h, admin, customerId);
    expect((await h.call(reader, 'get', `/quotations/${q.id}`)).status).toBe(200);
    for (const res of [
      await h.create(reader, '/quotations', { customerId, amount: '1' }),
      await h.change(reader, 'patch', `/quotations/${q.id}`, 1, { notes: 'x' }),
      await changePhase(h, reader, q.id, 1, { toPhase: 'TENDER' }),
      await h.call(plain, 'get', '/quotations'),
      await h.call(plain, 'get', `/quotations/${q.id}`),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    }
  });
});

// Task 4: no opportunity name; the POC (point of contact) comes from the customer and its name, phone and email are required.
describe('POC details and no opportunity', () => {
  it('fills the POC contact name, phone and email from the customer when they are not sent', async () => {
    const c = await newCustomer(h, admin, `POC ${randomUUID().slice(0, 6)}`, { attn: 'Ms NOP', phone: '+971 50 111 2222', email: 'NOP@Example.test' });
    const res = await h.create(admin, '/quotations', { customerId: c.id, amount: '100' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ contactName: 'Ms NOP', contactPhone: '+971 50 111 2222', email: 'nop@example.test' });
    expect(res.body).not.toHaveProperty('opportunity');
  });
  it('keeps POC details the user entered instead of the customer ones', async () => {
    const c = await newCustomer(h, admin);
    const res = await h.create(admin, '/quotations', {
      customerId: c.id, amount: '100', contactName: 'Mr Site Manager', contactPhone: '+971 55 000 0001', email: 'site@example.test',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ contactName: 'Mr Site Manager', contactPhone: '+971 55 000 0001', email: 'site@example.test' });
  });
  it('refuses a quotation without a POC name when the customer has no contact person, and accepts one entered', async () => {
    const c = await newCustomer(h, admin);
    // A customer created before the contact person was required (the phone was always required).
    await h.sql(admin, 'UPDATE customers SET attn = NULL WHERE id = $1', [c.id]);
    const res = await h.create(admin, '/quotations', { customerId: c.id, amount: '100' });
    expect(res.status).toBe(422);
    expect(res.body.fieldErrors).toEqual({ contactName: 'required' });
    const blank = await h.create(admin, '/quotations', { customerId: c.id, amount: '100', contactName: '  ' });
    expect(blank.status).toBe(422);
    const ok = await h.create(admin, '/quotations', { customerId: c.id, amount: '100', contactName: 'Mr QRS' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });
  it('refuses a quotation without a POC email when the customer has no email, and accepts one entered', async () => {
    const c = await newCustomer(h, admin);
    await h.sql(admin, 'UPDATE customers SET email = NULL WHERE id = $1', [c.id]);
    const res = await h.create(admin, '/quotations', { customerId: c.id, amount: '100' });
    expect(res.status).toBe(422);
    expect(res.body.fieldErrors).toEqual({ email: 'required' });
    expect((await h.create(admin, '/quotations', { customerId: c.id, amount: '100', email: null })).status).toBe(422);
    const ok = await h.create(admin, '/quotations', { customerId: c.id, amount: '100', email: 'Site@Example.test' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.email).toBe('site@example.test');
  });
  it('no longer accepts an opportunity, and the POC name, phone and email cannot be cleared', async () => {
    expect((await h.create(admin, '/quotations', { customerId, amount: '1', opportunity: 'Old field' })).status).toBe(422);
    const q = await newQuotation(h, admin, customerId);
    expect((await h.change(admin, 'patch', `/quotations/${q.id}`, 1, { opportunity: 'x' })).status).toBe(422);
    const cleared = await h.change(admin, 'patch', `/quotations/${q.id}`, 1, { contactName: null, contactPhone: '', email: null });
    expect(cleared.status).toBe(422);
    expect(cleared.body.fieldErrors).toEqual({ contactName: 'required', contactPhone: 'required', email: 'required' });
    const changed = await h.change(admin, 'patch', `/quotations/${q.id}`, 1, { contactName: 'Ms New POC' });
    expect(changed.status).toBe(200);
    expect(changed.body.contactName).toBe('Ms New POC');
  });
  it('searches by quotation number, POC name and customer name', async () => {
    const o = await h.actor('qt-poc-search', 'managing-director');
    const c = await newCustomer(h, o, 'Zeta Builders LLC', { attn: 'Mr Unique Poc' });
    const q = await newQuotation(h, o, c.id);
    await newQuotation(h, o, (await newCustomer(h, o, 'Other LLC')).id);
    const ids = async (s: string) => ((await h.call(o, 'get', `/quotations?q=${encodeURIComponent(s)}`)).body.items as { id: string }[]).map((x) => x.id);
    expect(await ids('zeta')).toEqual([q.id]);
    expect(await ids('unique poc')).toEqual([q.id]);
    expect(await ids(q.quotationNo)).toEqual([q.id]);
  });
});
