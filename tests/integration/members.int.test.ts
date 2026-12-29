// Company codes, members with real logins, first sign-in password change, forgot/reset password and departments.
// Runs the real app in development-fixture mode (logins in a temporary dev credentials file, the same path local
// development uses) against fleet_test with the runtime role (RLS). Companies are created through the real sign-up
// (POST /dev/signup + POST /signup/complete). Mails go to the in-memory outbox of src/modules/shared/mailer.ts.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createAuthRuntime } from '../../src/auth/index.js';
import { setTransactionPool } from '../../src/db/tx.js';
import { createLogger } from '../../src/logger.js';
import { clearSentMail, failNextMail, sentMail, type SentMail } from '../../src/modules/shared/mailer.js';
import { FORGOT_PASSWORD_MESSAGE } from '../../src/modules/passwordReset/index.js';
import { appUrl, inTenant, migrateTestDb, migratorUrl } from './testDb.js';

let pool: pg.Pool;
let dir: string;
let app: ReturnType<typeof createApp>;
const OWNER_PASSWORD = 'Owner12345';
const unique = () => randomUUID().slice(0, 8);

interface Company {
  orgId: string;
  code: string;
  name: string;
  ownerId: string;
  ownerEmail: string;
  token: string;
}

const sql = <T = Record<string, unknown>>(orgId: string | null, text: string, params: unknown[] = []): Promise<T[]> =>
  inTenant(migratorUrl(), orgId, async (c) => (await c.query(text, params)).rows as T[]);

const api = (token: string, method: 'get' | 'post' | 'patch' | 'delete', p: string) =>
  request(app)[method](`/api/v1${p}`).set('Authorization', `Bearer ${token}`);
const create = (token: string, p: string, body: object) => api(token, 'post', p).set('Idempotency-Key', randomUUID()).send(body);
const signIn = (email: string, password: string) => request(app).post('/api/v1/dev/session').send({ email, password });

async function signUp(companyName: string): Promise<Company> {
  const ownerEmail = `owner-${unique()}@members.test`;
  const started = await request(app).post('/api/v1/dev/signup').send({ email: ownerEmail, password: OWNER_PASSWORD });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const done = await request(app).post('/api/v1/signup/complete').set('Authorization', `Bearer ${started.body.token}`).send({
    displayName: 'The Owner',
    email: ownerEmail,
    company: {
      name: companyName, tradeLicense: 'TL-1', taxRegistrationNo: '100000000000003', address: 'Plot 1', city: 'Dubai',
      countryCode: 'AE', phone: '+971 4 000 0000', email: `info-${unique()}@members.test`,
    },
  });
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  const login = await signIn(ownerEmail, OWNER_PASSWORD);
  expect(login.status).toBe(200);
  return {
    orgId: done.body.organization.id, code: done.body.organization.code, name: companyName, ownerId: done.body.user.id,
    ownerEmail, token: login.body.token,
  };
}

async function department(c: Company, name: string, appCodes: string[]): Promise<{ id: string; rowVersion: number; permissions: string[] }> {
  const res = await create(c.token, '/departments', { name, appCodes });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

const lastMailTo = (email: string): SentMail | undefined => [...sentMail()].reverse().find((m) => m.to === email);
const tempPasswordOf = (mail: SentMail | undefined): string => {
  const m = /Temporary password: (\S+)/.exec(mail?.text ?? '');
  if (!m) throw new Error('no temporary password in the mail');
  return m[1];
};
const resetCodeOf = (mail: SentMail | undefined): string => {
  const m = /^(\d{6})$/m.exec(mail?.text ?? '');
  if (!m) throw new Error('no reset code in the mail');
  return m[1];
};

/** Adds a member and signs them in with the emailed temporary password. */
async function addMember(c: Company, departmentIds: string[], displayName = 'New Member') {
  const email = `member-${unique()}@members.test`;
  const res = await create(c.token, '/users', { email, displayName, departmentIds });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const password = tempPasswordOf(lastMailTo(email));
  const login = await signIn(email, password);
  expect(login.status).toBe(200);
  return { id: res.body.id as string, email, password, token: login.body.token as string, body: res.body };
}

beforeAll(async () => {
  await migrateTestDb();
  pool = new pg.Pool({ connectionString: appUrl(), max: 4 });
  setTransactionPool(pool);
  dir = mkdtempSync(path.join(tmpdir(), 'fleet-members-'));
  app = createApp({
    logger: createLogger({ level: 'silent' }), dbProbe: async () => {}, jsonBodyBytes: 100_000,
    appPublicUrl: 'https://app.axleops.test',
    auth: createAuthRuntime(
      {
        nodeEnv: 'test', host: '127.0.0.1',
        auth: { mode: 'development-fixture', allowDevAuth: true, devAuthUserId: randomUUID(), devCredentialsFile: path.join(dir, 'creds.json') },
      },
      pool, { devSecret: new Uint8Array(32).fill(7) },
    ),
  });
});
beforeEach(() => clearSentMail());
afterAll(async () => {
  setTransactionPool(undefined);
  await pool.end();
  rmSync(dir, { recursive: true, force: true });
});

describe('company codes', () => {
  it('gives successive sign-ups sequential codes from the first three letters of the name', async () => {
    const xyz = await signUp('XYZ Rentals');
    const aut = await signUp('Autonomiq');
    const short = await signUp('J-7 & Co');
    expect(xyz.code).toMatch(/^XYZ-\d{4,}$/);
    expect(aut.code).toMatch(/^AUT-\d{4,}$/);
    expect(short.code).toMatch(/^JCO-\d{4,}$/);
    const n = (code: string) => Number(code.split('-')[1]);
    expect(n(aut.code)).toBe(n(xyz.code) + 1);
    expect(n(short.code)).toBe(n(aut.code) + 1);
    const padded = await sql<{ code: string }>(null, "SELECT fleet_company_code('Al', 7) AS code, fleet_company_code('éé', 12345) AS long");
    expect(padded[0]).toEqual({ code: 'ALX-0007', long: 'XXX-12345' });
  });

  it('stores the company code on every user and follows a renumbering', async () => {
    const c = await signUp('Code Keepers');
    const sales = await department(c, 'Sales', ['crm']);
    const member = await addMember(c, [sales.id]);
    const rows = await sql<{ org_code: string }>(c.orgId, 'SELECT org_code FROM users WHERE org_id = $1', [c.orgId]);
    expect(rows.map((r) => r.org_code)).toEqual([c.code, c.code]);
    expect(member.body.orgCode).toBe(c.code);
    // A user's code must match the company's.
    await expect(sql(c.orgId, "UPDATE users SET org_code = 'ZZZ-9999' WHERE id = $1", [member.id])).rejects.toMatchObject({ code: '23503' });
    // Renumbering the company cascades to its users (ON UPDATE CASCADE).
    const renamed = `COD-${unique()}`;
    await sql(c.orgId, 'UPDATE organizations SET code = $1 WHERE id = $2', [renamed, c.orgId]);
    expect((await sql<{ org_code: string }>(c.orgId, 'SELECT DISTINCT org_code FROM users WHERE org_id = $1', [c.orgId])).map((r) => r.org_code)).toEqual([renamed]);
    await sql(c.orgId, 'UPDATE organizations SET code = $1 WHERE id = $2', [c.code, c.orgId]);
  });

  it('session has the company code; the company check accepts it in any case and refuses another code', async () => {
    const c = await signUp('Check Point');
    const other = await signUp('Other Co');
    const session = await api(c.token, 'get', '/session');
    expect(session.body).toMatchObject({ organization: { id: c.orgId, code: c.code, name: 'Check Point' }, mustChangePassword: false });
    const ok = await api(c.token, 'post', '/session/company-check').send({ companyCode: `  ${c.code.toLowerCase()} ` });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, orgCode: c.code, orgName: 'Check Point' });
    const bad = await api(c.token, 'post', '/session/company-check').send({ companyCode: other.code.toLowerCase() });
    expect(bad.status).toBe(403);
    expect(bad.body.message).toBe(`This account does not belong to company ${other.code}`);
    expect((await api(c.token, 'post', '/session/company-check').send({})).status).toBe(422);
  });
});

describe('departments', () => {
  it('a new company has no visible departments; the owner has full access', async () => {
    const c = await signUp('Empty Start');
    const list = await api(c.token, 'get', '/departments');
    expect(list.status).toBe(200);
    expect(list.body.items).toEqual([]);
    expect(list.body.appCodes).toContain('team');
    const owner = await api(c.token, 'get', `/users/${c.ownerId}`);
    expect(owner.body).toMatchObject({ isOwner: true, departmentIds: [], departments: [], mustChangePassword: false });
    const session = await api(c.token, 'get', '/session');
    expect(session.body.permissions).toEqual(expect.arrayContaining(['users.manage', 'settings.manage', 'gate.approve']));
    expect(session.body.apps).toContain('crm');
  });

  it('creates, renames, refuses duplicate names (any case) and archives only without members', async () => {
    const c = await signUp('Dept Works');
    const sales = await department(c, 'Sales', ['crm']);
    expect(sales.permissions).toEqual(expect.arrayContaining(['company.read', 'customers.read', 'quotations.write', 'hire_agreements.write']));
    expect(sales.permissions).not.toContain('users.manage');
    expect(sales.permissions).not.toContain('gate.read');
    const dup = await create(c.token, '/departments', { name: '  sALES ', appCodes: [] });
    expect(dup.status).toBe(409);
    expect(dup.body.fieldErrors.name).toBe('duplicate');
    const unknown = await create(c.token, '/departments', { name: 'X', appCodes: ['nope'] });
    expect(unknown.status).toBe(422);
    expect(unknown.body.fieldErrors['appCodes.nope']).toBe('unknown_code');
    expect((await create(c.token, '/departments', { name: 'X', appCodes: [], extra: 1 })).status).toBe(422);

    const ops = await department(c, 'Ops', ['gate']);
    expect((await api(c.token, 'patch', `/departments/${ops.id}`).send({ name: 'Operations' })).status).toBe(428);
    const renamed = await api(c.token, 'patch', `/departments/${ops.id}`).set('If-Match', String(ops.rowVersion))
      .send({ name: 'Operations', appCodes: ['gate', 'team'] });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ name: 'Operations', appCodes: ['gate', 'team'] });
    expect(renamed.body.permissions).toEqual(expect.arrayContaining(['gate.write', 'users.manage']));
    const stale = await api(c.token, 'patch', `/departments/${ops.id}`).set('If-Match', String(ops.rowVersion)).send({ name: 'Old' });
    expect(stale.status).toBe(409);
    const clash = await api(c.token, 'patch', `/departments/${ops.id}`).set('If-Match', String(renamed.body.rowVersion)).send({ name: 'sales' });
    expect(clash.status).toBe(409);

    await addMember(c, [sales.id]);
    const busy = await api(c.token, 'delete', `/departments/${sales.id}`).set('If-Match', String(sales.rowVersion));
    expect(busy.status).toBe(422);
    expect(busy.body.fieldErrors.members).toBe('in_use');
    const archived = await api(c.token, 'delete', `/departments/${ops.id}`).set('If-Match', String(renamed.body.rowVersion));
    expect(archived.status).toBe(200);
    expect(archived.body.active).toBe(false);
    const names = (await api(c.token, 'get', '/departments')).body.items.map((d: { name: string }) => d.name);
    expect(names).toEqual(['Sales']);
    expect((await api(c.token, 'get', '/departments?includeArchived=true')).body.items).toHaveLength(2);
    // An archived name can be used again.
    expect((await create(c.token, '/departments', { name: 'Operations', appCodes: [] })).status).toBe(201);
    // Another company never sees or changes these.
    const other = await signUp('Dept Other');
    expect((await api(other.token, 'get', `/departments/${sales.id}`)).status).toBe(404);
    expect((await api(other.token, 'get', '/departments')).body.items).toEqual([]);
  });

  it('a member in two departments gets the union of their permissions and apps', async () => {
    const c = await signUp('Union Rentals');
    const sales = await department(c, 'Sales', ['crm']);
    const gate = await department(c, 'Gate', ['gate']);
    const both = await addMember(c, [sales.id, gate.id], 'Both');
    const onlySales = await addMember(c, [sales.id], 'Only Sales');
    for (const m of [both, onlySales]) {
      expect((await api(m.token, 'post', '/me/password').send({ newPassword: 'Changed12345' })).status).toBe(200);
    }
    expect(both.body).toMatchObject({ roleId: sales.id, departmentIds: [sales.id, gate.id] });
    const session = (await api(both.token, 'get', '/session')).body;
    expect(session.permissions).toEqual(expect.arrayContaining(['quotations.write', 'customers.read', 'gate.write', 'gate.approve']));
    expect(session.permissions).not.toContain('users.manage');
    expect(session.apps).toEqual(expect.arrayContaining(['crm', 'gate']));
    expect(session.departmentIds).toEqual([sales.id, gate.id]);
    expect((await api(both.token, 'get', '/customers')).status).toBe(200);
    expect((await api(both.token, 'get', '/gate-passes')).status).toBe(200);
    expect((await api(onlySales.token, 'get', '/customers')).status).toBe(200);
    expect((await api(onlySales.token, 'get', '/gate-passes')).status).toBe(403);
    expect((await api(onlySales.token, 'get', '/departments')).status).toBe(403);
    // Moving the member out of Gate takes the gate permissions away.
    const user = (await api(c.token, 'get', `/users/${onlySales.id}`)).body;
    const moved = await api(c.token, 'patch', `/users/${onlySales.id}`).set('If-Match', String(user.rowVersion)).send({ departmentIds: [gate.id] });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ roleId: gate.id, departmentIds: [gate.id] });
    expect((await api(onlySales.token, 'get', '/gate-passes')).status).toBe(200);
    expect((await api(onlySales.token, 'get', '/customers')).status).toBe(403);
    expect((await api(c.token, 'get', `/users?departmentId=${sales.id}`)).body.items.map((u: { id: string }) => u.id)).toEqual([both.id]);
  });

  it('the team capability lets a member manage departments and members, but not the owner', async () => {
    const c = await signUp('Team Lead Co');
    const team = await department(c, 'Admin', ['team']);
    const lead = await addMember(c, [team.id], 'Lead');
    expect((await api(lead.token, 'post', '/me/password').send({ newPassword: 'Changed12345' })).status).toBe(200);
    expect((await api(lead.token, 'get', '/departments')).status).toBe(200);
    const made = await create(lead.token, '/departments', { name: 'Yard', appCodes: ['gate'] });
    expect(made.status).toBe(201);
    expect((await create(lead.token, '/users', { email: `m-${unique()}@members.test`, displayName: 'By Lead', departmentIds: [made.body.id] })).status).toBe(201);
    const owner = (await api(c.token, 'get', `/users/${c.ownerId}`)).body;
    expect((await api(lead.token, 'patch', `/users/${c.ownerId}/status`).set('If-Match', String(owner.rowVersion)).send({ status: 'INACTIVE' })).status).toBe(403);
    expect((await api(lead.token, 'patch', `/users/${c.ownerId}`).set('If-Match', String(owner.rowVersion)).send({ displayName: 'Hijack' })).status).toBe(403);
    // Members never join the hidden owner role.
    const ownerRole = owner.roleId as string;
    expect((await create(c.token, '/users', { email: `x-${unique()}@members.test`, displayName: 'X', departmentIds: [ownerRole] })).status).toBe(422);
  });
});

describe('members', () => {
  it('adding a member creates a login with a temporary password and emails the company code', async () => {
    const c = await signUp('Invite Rentals');
    const sales = await department(c, 'Sales', ['crm']);
    expect((await create(c.token, '/users', { email: 'a@members.test', displayName: 'A', departmentIds: [] })).status).toBe(422);
    const email = `Member-${unique()}@Members.test`;
    const res = await create(c.token, '/users', { email, displayName: 'Mia Member', departmentIds: [sales.id], phone: '+971 50 000 0000' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      email: email.toLowerCase(), displayName: 'Mia Member', orgCode: c.code, mustChangePassword: true, isOwner: false,
      departments: [{ id: sales.id, name: 'Sales' }], invite: { emailSent: true },
    });
    const mails = sentMail();
    expect(mails).toHaveLength(1);
    const mail = mails[0];
    expect(mail.to).toBe(email.toLowerCase());
    expect(mail.subject).toBe('Your AxleOps account for Invite Rentals');
    expect(mail.from).toContain('AxleOps');
    expect(mail.text).toContain(`Company code: ${c.code}`);
    expect(mail.text).toContain(`Email: ${email.toLowerCase()}`);
    expect(mail.text).toContain('Sign in: https://app.axleops.test/login');
    expect(mail.text).toContain('The temporary password works only until you set your own.');
    expect(mail.html).toContain('href="https://app.axleops.test/login"');
    const temp = tempPasswordOf(mail);
    expect(temp).toMatch(/^(?=.*[A-Z])(?=.*[a-z])(?=.*\d).{10,}$/);
    expect(JSON.stringify(res.body)).not.toContain(temp);

    // The member signs in with the temporary password and must change it before anything else.
    const login = await signIn(email, temp);
    expect(login.status).toBe(200);
    const token = login.body.token as string;
    const session = await api(token, 'get', '/session');
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({ mustChangePassword: true, organization: { code: c.code }, user: { email: email.toLowerCase(), isOwner: false } });
    expect((await api(token, 'post', '/session/company-check').send({ companyCode: c.code })).status).toBe(200);
    for (const p of ['/customers', '/company', '/apps', '/branches']) {
      const blocked = await api(token, 'get', p);
      expect(blocked.status, p).toBe(403);
      expect(blocked.body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    }
    expect((await api(token, 'post', '/me/password').send({ newPassword: 'short' })).status).toBe(422);
    expect((await api(token, 'post', '/me/password').send({ newPassword: 'alllowercase123' })).status).toBe(422);
    const changed = await api(token, 'post', '/me/password').send({ newPassword: 'MyOwnPass123' });
    expect(changed.status).toBe(200);
    expect(changed.body).toEqual({ ok: true, mustChangePassword: false });
    expect((await api(token, 'get', '/session')).body.mustChangePassword).toBe(false);
    expect((await api(token, 'get', '/customers')).status).toBe(200);
    expect((await signIn(email, temp)).status).toBe(401);
    expect((await signIn(email, 'MyOwnPass123')).status).toBe(200);
    const audits = await sql<{ action: string; after_data: unknown }>(c.orgId, "SELECT action, after_data FROM audit_events WHERE entity_id = $1 ORDER BY occurred_at", [res.body.id]);
    expect(audits.map((a) => a.action)).toEqual(['user.created', 'user.password_changed']);
    expect(JSON.stringify(audits)).not.toContain(temp);
    // Same email again: 409, and no second login was left behind.
    const dup = await create(c.token, '/users', { email, displayName: 'Again', departmentIds: [sales.id] });
    expect(dup.status).toBe(409);
    expect(dup.body.fieldErrors.email).toBe('duplicate');
  });

  it('an idempotent retry returns the same member without a second login or email', async () => {
    const c = await signUp('Retry Rentals');
    const sales = await department(c, 'Sales', ['crm']);
    const key = randomUUID();
    const body = { email: `retry-${unique()}@members.test`, displayName: 'Retry', departmentIds: [sales.id] };
    const first = await api(c.token, 'post', '/users').set('Idempotency-Key', key).send(body);
    expect(first.status).toBe(201);
    const again = await api(c.token, 'post', '/users').set('Idempotency-Key', key).send(body);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.invite.emailSent).toBeNull();
    expect(sentMail()).toHaveLength(1);
    expect((await api(c.token, 'post', '/users').set('Idempotency-Key', key).send({ ...body, displayName: 'Other' })).status).toBe(409);
  });

  it('a failed invitation email keeps the member and says to resend; resend-invite issues a new temporary password', async () => {
    const c = await signUp('Resend Rentals');
    const sales = await department(c, 'Sales', ['crm']);
    const email = `resend-${unique()}@members.test`;
    failNextMail();
    const res = await create(c.token, '/users', { email, displayName: 'Rae', departmentIds: [sales.id] });
    expect(res.status).toBe(201);
    expect(res.body.invite.emailSent).toBe(false);
    expect(res.body.invite.message).toContain('Resend invite');
    expect(sentMail()).toHaveLength(0);

    const resent = await api(c.token, 'post', `/users/${res.body.id}/resend-invite`);
    expect(resent.status).toBe(200);
    expect(resent.body).toMatchObject({ id: res.body.id, mustChangePassword: true, invite: { emailSent: true } });
    const first = tempPasswordOf(lastMailTo(email));
    const login = await signIn(email, first);
    expect(login.status).toBe(200);
    expect((await api(login.body.token, 'post', '/me/password').send({ newPassword: 'Settled12345' })).status).toBe(200);

    // Resend again: the member's own password stops working and they must change the new temporary one.
    clearSentMail();
    expect((await api(c.token, 'post', `/users/${res.body.id}/resend-invite`)).status).toBe(200);
    const second = tempPasswordOf(lastMailTo(email));
    expect(second).not.toBe(first);
    expect((await signIn(email, 'Settled12345')).status).toBe(401);
    const again = await signIn(email, second);
    expect(again.status).toBe(200);
    expect((await api(again.body.token, 'get', '/session')).body.mustChangePassword).toBe(true);
    expect((await api(again.body.token, 'get', '/customers')).body.code).toBe('PASSWORD_CHANGE_REQUIRED');

    expect((await api(c.token, 'post', `/users/${c.ownerId}/resend-invite`)).status).toBe(422); // own account
    const member = await addMember(c, [sales.id]);
    expect((await api(member.token, 'post', `/users/${res.body.id}/resend-invite`)).body.code).toBe('PASSWORD_CHANGE_REQUIRED');
  });
});

describe('deleting members', () => {
  interface DepartmentItem { id: string; memberCount: number; rowVersion: number }
  const departmentOf = async (c: Company, id: string): Promise<DepartmentItem> =>
    ((await api(c.token, 'get', '/departments')).body.items as DepartmentItem[]).find((d) => d.id === id)!;
  const remove = (token: string, id: string, version?: number) => {
    const call = api(token, 'delete', `/users/${id}`);
    return version === undefined ? call : call.set('If-Match', String(version));
  };
  it('deletes a member: gone from the API, cannot sign in, leaves the department and frees the email', async () => {
    const c = await signUp('Delete Rentals');
    const sales = await department(c, 'Sales', ['crm']);
    const ops = await department(c, 'Ops', ['crm']);
    const member = await addMember(c, [sales.id], 'Dee Leted');
    expect((await request(app).post('/api/v1/auth/forgot-password').send({ email: member.email, companyCode: c.code })).status).toBe(200);
    expect((await departmentOf(c, sales.id)).memberCount).toBe(1);
    const user = (await api(c.token, 'get', `/users/${member.id}`)).body;
    expect((await remove(c.token, member.id)).status).toBe(428);
    expect((await remove(c.token, member.id, user.rowVersion + 1)).status).toBe(409);
    const deleted = await remove(c.token, member.id, user.rowVersion);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(204);
    // Gone from the API.
    expect((await api(c.token, 'get', `/users/${member.id}`)).status).toBe(404);
    expect((await remove(c.token, member.id, user.rowVersion + 1)).status).toBe(404);
    expect((await api(c.token, 'patch', `/users/${member.id}`).set('If-Match', String(user.rowVersion + 1)).send({ displayName: 'Back' })).status).toBe(404);
    const list = await api(c.token, 'get', '/users');
    expect(list.body.items.map((u: { id: string }) => u.id)).toEqual([c.ownerId]);
    expect(list.body.total).toBe(1);
    // No longer counts as a department member, so the department can be archived.
    const dept = await departmentOf(c, sales.id);
    expect(dept.memberCount).toBe(0);
    expect((await api(c.token, 'delete', `/departments/${sales.id}`).set('If-Match', String(dept.rowVersion))).status).toBe(200);
    // Cannot sign in, and an existing token stops working.
    expect((await signIn(member.email, member.password)).status).toBe(401);
    expect((await api(member.token, 'get', '/session')).status).toBe(401);
    // The row stays for history with its name; email and sign-in subject are freed; reset codes are spent.
    const [row] = await sql<Record<string, unknown>>(
      c.orgId,
      'SELECT display_name, normalized_email, auth_subject, status, deleted_at, deleted_by FROM users WHERE id = $1',
      [member.id],
    );
    expect(row).toMatchObject({
      display_name: 'Dee Leted', normalized_email: `deleted+${member.id}@deleted.invalid`, auth_subject: `deleted:${member.id}`,
      status: 'INACTIVE', deleted_by: c.ownerId,
    });
    expect(row.deleted_at).toBeInstanceOf(Date);
    expect(await sql(c.orgId, 'SELECT 1 FROM user_departments WHERE user_id = $1', [member.id])).toHaveLength(0);
    expect(await sql(c.orgId, 'SELECT 1 FROM password_reset_codes WHERE user_id = $1 AND consumed_at IS NULL', [member.id])).toHaveLength(0);
    const audits = await sql<{ actor_user_id: string; before_data: { email: string } }>(
      c.orgId, "SELECT actor_user_id, before_data FROM audit_events WHERE action = 'user.deleted' AND entity_id = $1", [member.id],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_user_id: c.ownerId, before_data: { email: member.email } });
    // A deleted user cannot be brought back by editing the row into an inconsistent state.
    await expect(sql(c.orgId, "UPDATE users SET status = 'ACTIVE' WHERE id = $1", [member.id])).rejects.toMatchObject({ code: '23514' });
    // The same person can be invited again (a new user and a new login).
    clearSentMail();
    const again = await create(c.token, '/users', { email: member.email, displayName: 'Dee Again', departmentIds: [ops.id] });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.id).not.toBe(member.id);
    const login = await signIn(member.email, tempPasswordOf(lastMailTo(member.email)));
    expect(login.status).toBe(200);
    expect((await api(login.body.token, 'get', '/session')).status).toBe(200);
  });
  it('refuses the owner and yourself, and needs users.manage', async () => {
    const c = await signUp('Refuse Deletes');
    const team = await department(c, 'Admin', ['team']);
    const sales = await department(c, 'Sales', ['crm']);
    const lead = await addMember(c, [team.id], 'Lead');
    expect((await api(lead.token, 'post', '/me/password').send({ newPassword: 'Changed12345' })).status).toBe(200);
    const plain = await addMember(c, [sales.id], 'Plain');
    expect((await api(plain.token, 'post', '/me/password').send({ newPassword: 'Changed12345' })).status).toBe(200);
    const version = async (id: string): Promise<number> => (await api(c.token, 'get', `/users/${id}`)).body.rowVersion;
    const byLead = await remove(lead.token, c.ownerId, await version(c.ownerId));
    expect(byLead.status).toBe(422);
    expect(byLead.body.fieldErrors).toEqual({ id: 'owner' });
    const ownSelf = await remove(c.token, c.ownerId, await version(c.ownerId));
    expect(ownSelf.status).toBe(422);
    expect(ownSelf.body.fieldErrors).toEqual({ id: 'self' });
    const leadSelf = await remove(lead.token, lead.id, await version(lead.id));
    expect(leadSelf.status).toBe(422);
    expect(leadSelf.body.fieldErrors).toEqual({ id: 'self' });
    const forbidden = await remove(plain.token, lead.id, await version(lead.id));
    expect(forbidden.status).toBe(403);
    expect((await api(c.token, 'get', `/users/${lead.id}`)).status).toBe(200);
    expect((await api(c.token, 'get', `/users/${c.ownerId}`)).status).toBe(200);
    // The team capability is enough to delete another member.
    expect((await remove(lead.token, plain.id, await version(plain.id))).status).toBe(204);
    expect((await signIn(plain.email, 'Changed12345')).status).toBe(401);
  });
});
describe('forgot and reset password', () => {
  const forgot = (email: string, companyCode: string) => request(app).post('/api/v1/auth/forgot-password').send({ email, companyCode });
  const reset = (email: string, companyCode: string, code: string, newPassword = 'Reset12345A') =>
    request(app).post('/api/v1/auth/reset-password').send({ email, companyCode, code, newPassword });

  it('emails a code for a user of that company; the right code sets the password once', async () => {
    const c = await signUp('Reset Rentals');
    const res = await forgot(c.ownerEmail.toUpperCase(), c.code.toLowerCase());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, message: FORGOT_PASSWORD_MESSAGE });
    const mail = lastMailTo(c.ownerEmail);
    expect(mail?.subject).toBe('Your AxleOps password reset code');
    expect(mail?.text).toContain(c.code);
    const code = resetCodeOf(mail);
    const stored = await sql<{ code_hash: string }>(c.orgId, 'SELECT code_hash FROM password_reset_codes WHERE user_id = $1', [c.ownerId]);
    expect(stored).toHaveLength(1);
    expect(stored[0].code_hash).not.toContain(code);

    const wrong = await reset(c.ownerEmail, c.code, code === '000000' ? '111111' : '000000');
    expect(wrong.status).toBe(422);
    expect(wrong.body.message).toBe('The code is wrong or has expired');
    expect((await reset(c.ownerEmail, c.code, code, 'weak')).status).toBe(422);
    const ok = await reset(c.ownerEmail, c.code, code);
    expect(ok.status).toBe(200);
    expect((await signIn(c.ownerEmail, OWNER_PASSWORD)).status).toBe(401);
    expect((await signIn(c.ownerEmail, 'Reset12345A')).status).toBe(200);
    const reused = await reset(c.ownerEmail, c.code, code, 'Another12345');
    expect(reused.status).toBe(422);
    expect(reused.body.message).toBe('The code is wrong or has expired');
  });

  it('answers unknown emails and wrong company codes the same way and sends nothing', async () => {
    const c = await signUp('Quiet Rentals');
    const other = await signUp('Other Quiet');
    for (const [email, code] of [[`nobody-${unique()}@members.test`, c.code], [c.ownerEmail, other.code], [c.ownerEmail, 'NOP-0000']]) {
      const res = await forgot(email, code);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, message: FORGOT_PASSWORD_MESSAGE });
    }
    expect(sentMail()).toHaveLength(0);
    expect((await sql(c.orgId, 'SELECT 1 FROM password_reset_codes WHERE org_id = $1', [c.orgId]))).toHaveLength(0);
    // The right code with the wrong company code does not work either.
    await forgot(c.ownerEmail, c.code);
    const code = resetCodeOf(lastMailTo(c.ownerEmail));
    expect((await reset(c.ownerEmail, other.code, code)).status).toBe(422);
    expect((await reset(c.ownerEmail, 'NOP-0000', code)).status).toBe(422);
    expect((await reset(`nobody-${unique()}@members.test`, c.code, code)).status).toBe(422);
    expect((await reset(c.ownerEmail, c.code, code)).status).toBe(200);
  });

  it('refuses an expired code, stops after 5 wrong attempts, keeps one active code and sends at most 3 codes an hour', async () => {
    const c = await signUp('Limits Rentals');
    await forgot(c.ownerEmail, c.code);
    const expired = resetCodeOf(lastMailTo(c.ownerEmail));
    await sql(c.orgId, "UPDATE password_reset_codes SET expires_at = now() - interval '1 minute' WHERE user_id = $1", [c.ownerId]);
    expect((await reset(c.ownerEmail, c.code, expired)).status).toBe(422);

    await forgot(c.ownerEmail, c.code);
    const code = resetCodeOf(lastMailTo(c.ownerEmail));
    const active = await sql(c.orgId, 'SELECT 1 FROM password_reset_codes WHERE user_id = $1 AND consumed_at IS NULL', [c.ownerId]);
    expect(active).toHaveLength(1);
    const bad = code === '999999' ? '999998' : '999999';
    for (let i = 0; i < 5; i += 1) expect((await reset(c.ownerEmail, c.code, bad)).status).toBe(422);
    expect((await reset(c.ownerEmail, c.code, code)).status).toBe(422); // locked after 5 attempts

    clearSentMail();
    await forgot(c.ownerEmail, c.code); // third code this hour
    expect(sentMail()).toHaveLength(1);
    await forgot(c.ownerEmail, c.code); // fourth: same answer, nothing sent
    expect(sentMail()).toHaveLength(1);
    expect((await signIn(c.ownerEmail, OWNER_PASSWORD)).status).toBe(200);
  });

  it('a reset also clears a pending temporary password', async () => {
    const c = await signUp('Pending Rentals');
    const sales = await department(c, 'Sales', ['crm']);
    const member = await addMember(c, [sales.id]);
    await forgot(member.email, c.code);
    expect((await reset(member.email, c.code, resetCodeOf(lastMailTo(member.email)), 'Fresh12345A')).status).toBe(200);
    const login = await signIn(member.email, 'Fresh12345A');
    expect((await api(login.body.token, 'get', '/session')).body.mustChangePassword).toBe(false);
    expect((await api(login.body.token, 'get', '/customers')).status).toBe(200);
  });
});
