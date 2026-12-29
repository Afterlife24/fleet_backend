// Self sign-up: POST /signup/complete with a verified OIDC token (Cognito id token in production), and the local
// development path POST /dev/signup -> /signup/complete -> sign in with the password.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWTVerifyGetKey } from 'jose';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createAuthRuntime } from '../../src/auth/index.js';
import { setTransactionPool } from '../../src/db/tx.js';
import { createLogger } from '../../src/logger.js';
import { appUrl, inTenant, migrateTestDb, migratorUrl } from './testDb.js';

const ISSUER = 'https://idp.signup.example/';
const AUDIENCE = 'fleet-signup-test';
const KID = 'signup-key';
const logger = createLogger({ level: 'silent' });

let pool: pg.Pool;
let jwks: JWTVerifyGetKey;
let key: CryptoKey;
let dir: string;

const oidcApp = () =>
  createApp({
    logger, dbProbe: async () => {}, jsonBodyBytes: 100_000,
    auth: createAuthRuntime(
      { nodeEnv: 'test', host: '127.0.0.1', auth: { mode: 'oidc', allowDevAuth: false, oidc: { issuer: ISSUER, audience: AUDIENCE, jwksUrl: `${ISSUER}jwks.json` } } },
      pool, { oidcKeyResolver: jwks },
    ),
  });

const devApp = () =>
  createApp({
    logger, dbProbe: async () => {}, jsonBodyBytes: 100_000,
    auth: createAuthRuntime(
      {
        nodeEnv: 'test', host: '127.0.0.1',
        auth: { mode: 'development-fixture', allowDevAuth: true, devAuthUserId: randomUUID(), devCredentialsFile: path.join(dir, 'creds.json') },
      },
      pool, { devSecret: new Uint8Array(32).fill(3) },
    ),
  });

/** A Cognito-like id token: subject plus email claims. */
const idToken = (sub: string, email: string, emailVerified = true) =>
  new SignJWT({ email, email_verified: emailVerified })
    .setProtectedHeader({ alg: 'RS256', kid: KID }).setSubject(sub).setIssuer(ISSUER).setAudience(AUDIENCE)
    .setIssuedAt().setExpirationTime('10m').sign(key);

const unique = () => randomUUID().slice(0, 8);
const body = (over: Record<string, unknown> = {}, company: Record<string, unknown> = {}) => ({
  displayName: 'ABC Owner',
  company: {
    name: `ABC Rentals ${unique()} LLC`, tradeLicense: 'TL-12345', taxRegistrationNo: '100000000000003', address: 'Plot 1, Industrial Area 1',
    city: 'Dubai', countryCode: 'ae', phone: '+971 4 000 0000', email: `info-${unique()}@abc.test`, ...company,
  },
  ...over,
});

beforeAll(async () => {
  await migrateTestDb();
  pool = new pg.Pool({ connectionString: appUrl(), max: 4 });
  setTransactionPool(pool);
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' }] });
  dir = mkdtempSync(path.join(tmpdir(), 'fleet-signup-'));
});
afterAll(async () => {
  setTransactionPool(undefined);
  await pool.end();
  rmSync(dir, { recursive: true, force: true });
});

describe('POST /signup/complete (OIDC)', () => {
  it('creates the company, owner, main branch, roles and apps; the same token then has a session and a complete profile', async () => {
    const app = oidcApp();
    const sub = randomUUID();
    const email = `owner-${unique()}@abc.test`;
    const token = await idToken(sub, email.toUpperCase());
    const input = body();
    const res = await request(app).post('/api/v1/signup/complete').set('Authorization', `Bearer ${token}`).send(input);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.user).toMatchObject({ email, displayName: 'ABC Owner' });
    expect(res.body.organization.code).toMatch(/^ABC-\d{4,}$/); // sequential company code (migration 0025)

    const session = await request(app).get('/api/v1/session').set('Authorization', `Bearer ${token}`);
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({
      role: { code: 'owner' }, user: { isOwner: true }, mustChangePassword: false,
      organization: { id: res.body.organization.id, code: res.body.organization.code }, branchScope: { allBranches: true },
    });
    expect(session.body.permissions).toContain('settings.manage');

    const company = await request(app).get('/api/v1/company').set('Authorization', `Bearer ${token}`);
    expect(company.body).toMatchObject({
      name: input.company.name, tradeLicense: 'TL-12345', city: 'Dubai', countryCode: 'AE', currencyCode: 'AED',
      profileComplete: true, missingProfileFields: [],
    });

    const counts = await inTenant(migratorUrl(), res.body.organization.id, async (c) => (await c.query(
      `SELECT (SELECT count(*)::int FROM roles WHERE org_id = $1) AS roles,
              (SELECT count(*)::int FROM organization_apps WHERE org_id = $1 AND active) AS apps,
              (SELECT count(*)::int FROM branches WHERE org_id = $1) AS branches,
              (SELECT count(*)::int FROM users WHERE org_id = $1 AND is_owner) AS owners,
              (SELECT count(*)::int FROM audit_events WHERE org_id = $1 AND action = 'company.signed_up') AS audits`,
      [res.body.organization.id],
    )).rows[0]);
    // Only the owner's hidden role: a new company has no departments.
    expect(counts).toMatchObject({ roles: 1, branches: 1, owners: 1, audits: 1 });
    expect(counts.apps).toBeGreaterThan(10);
  });

  it('refuses no token, an unverified email, missing fields, a second sign-up and a taken email; nothing is created', async () => {
    const app = oidcApp();
    const before = (await inTenant(migratorUrl(), null, async (c) => (await c.query('SELECT count(*)::int AS n FROM organizations')).rows[0].n)) as number;

    expect((await request(app).post('/api/v1/signup/complete').send(body())).status).toBe(401);

    const unverified = await request(app).post('/api/v1/signup/complete')
      .set('Authorization', `Bearer ${await idToken(randomUUID(), `u-${unique()}@abc.test`, false)}`).send(body());
    expect(unverified.status).toBe(403);
    expect(unverified.body.fieldErrors.email).toBe('not_verified');

    const token = await idToken(randomUUID(), `m-${unique()}@abc.test`);
    for (const [label, input] of [
      ['blank trade license', body({}, { tradeLicense: '  ' })],
      ['bad country', body({}, { countryCode: 'UAE' })],
      ['bad company email', body({}, { email: 'nope' })],
      ['no display name', body({ displayName: '' })],
      ['unknown field', body({ plan: 'pro' })],
    ] as const) {
      const res = await request(app).post('/api/v1/signup/complete').set('Authorization', `Bearer ${token}`).send(input);
      expect(res.status, label).toBe(422);
    }
    const after = (await inTenant(migratorUrl(), null, async (c) => (await c.query('SELECT count(*)::int AS n FROM organizations')).rows[0].n)) as number;
    expect(after).toBe(before);

    const ok = await request(app).post('/api/v1/signup/complete').set('Authorization', `Bearer ${token}`).send(body());
    expect(ok.status).toBe(201);
    const again = await request(app).post('/api/v1/signup/complete').set('Authorization', `Bearer ${token}`).send(body());
    expect(again.status).toBe(409);
    expect(again.body.fieldErrors.account).toBe('already_registered');

    const sameEmail = await request(app).post('/api/v1/signup/complete')
      .set('Authorization', `Bearer ${await idToken(randomUUID(), ok.body.user.email)}`).send(body());
    expect(sameEmail.status).toBe(409);
    expect(sameEmail.body.fieldErrors.email).toBe('duplicate');
  });

  it('the runtime role cannot create a company outside the sign-up function context', async () => {
    const client = new pg.Client({ connectionString: appUrl() });
    await client.connect();
    try {
      await expect(client.query("INSERT INTO organizations (code, name, address, timezone, currency_code, vat_rate, gating_rules) VALUES ('x', 'x', 'x', 'Asia/Dubai', 'AED', 0, '{}')"))
        .rejects.toMatchObject({ code: '42501' });
      await expect(client.query(
        "SELECT fleet_create_organization(gen_random_uuid(), 'y', 'tl', 'trn', 'a', 'c', 'AE', 'p', 'e@x.test', 'Asia/Dubai', 'AED', 0.05, '{}'::jsonb)",
      )).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.end();
    }
  });
});

describe('local development sign-up', () => {
  it('POST /dev/signup gives a token for /signup/complete; the new owner then signs in with the password', async () => {
    const app = devApp();
    const email = `dev-${unique()}@abc.test`;
    expect((await request(app).post('/api/v1/dev/signup').send({ email, password: 'short' })).status).toBe(422);
    const started = await request(app).post('/api/v1/dev/signup').send({ email, password: 'Strong12345' });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const done = await request(app).post('/api/v1/signup/complete').set('Authorization', `Bearer ${started.body.token}`).send(body({ email }));
    expect(done.status, JSON.stringify(done.body)).toBe(201);

    const login = await request(app).post('/api/v1/dev/session').send({ email, password: 'Strong12345' });
    expect(login.status).toBe(200);
    expect(login.body.user.id).toBe(done.body.user.id);
    // Same email with another password is refused; the same pair resumes (and the company already exists).
    expect((await request(app).post('/api/v1/dev/signup').send({ email, password: 'Other12345A' })).status).toBe(409);
    const resumed = await request(app).post('/api/v1/dev/signup').send({ email, password: 'Strong12345' });
    expect(resumed.status).toBe(201);
    expect((await request(app).post('/api/v1/signup/complete').set('Authorization', `Bearer ${resumed.body.token}`).send(body({ email }))).status).toBe(409);
  });
});
