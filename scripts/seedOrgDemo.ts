// Fills an existing company on the RDS database with sample business data, so the screens are not empty.
// Usage: npm run seed:org-demo -- --org-code autonomiq --brand AQ
// Environment: DB_HOST, DB_PORT (5432), MIGRATOR_SECRET_ARN, APP_SECRET_ARN, S3_BUCKET, AWS_REGION, optional
//   DB_NAME (fleet) and DATABASE_CA_FILE (certs/rds-global-bundle.pem).
//
// What it does (the same scenarios as `npm run db:seed:demo`, see seedDemoLib.ts):
//  1. Adds the three sample yards and nine "demo" users (roles such as Finance or Security) to the company. The demo
//     users cannot sign in (their subject is seed:<id>, which no identity provider issues); they only act as the
//     different people the approval steps need.
//  2. Creates every business record through the real API, in-process with the runtime role and row-level security on,
//     so numbering, status rules and audit events are the production code paths. Sample PDFs and photos go to S3.
// The company's owner (your admin) acts as the Managing Director. Refuses a company that already has customers or
// machines, so it never doubles up. Sample files are marked clean without a malware scan (they are generated here).
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { roleCodeFromName } from '../src/auth/principal.js';
import { buildPgSsl, loadConfig } from '../src/config.js';
import { BRANCHES, DEMO_USERS, seedBusiness, setDemoBrand, startApi, type Actor } from './seedDemoLib.js';

// Users the scenarios act as (see seedBusiness). `abc` is the company owner, so it is not created here.
const ACTOR_KEYS = ['ghi', 'jkl', 'mno', 'pqr', 'stu', 'vwx', 'yza', 'bcd', 'efg'];

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') throw new Error(`${name} is not set`);
  return v;
}

async function secret(client: SecretsManagerClient, arn: string): Promise<{ username: string; password: string }> {
  const res = await client.send(new GetSecretValueCommand({ SecretId: arn }));
  const parsed = JSON.parse(res.SecretString ?? '{}') as { username?: string; password?: string };
  if (!parsed.username || !parsed.password) throw new Error('A database secret has no username or password');
  return { username: parsed.username, password: parsed.password };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'org-code': { type: 'string' }, brand: { type: 'string' } } });
  const orgCode = values['org-code'] ?? 'autonomiq';
  const brand = (values.brand ?? 'AQ').toUpperCase();
  if (!/^[A-Z0-9]{2,4}$/.test(brand)) throw new Error('--brand must be 2 to 4 letters or digits');

  const host = required('DB_HOST');
  const port = process.env.DB_PORT || '5432';
  const dbName = process.env.DB_NAME || 'fleet';
  const caFile = process.env.DATABASE_CA_FILE || path.resolve(import.meta.dirname, '..', 'certs', 'rds-global-bundle.pem');
  const sm = new SecretsManagerClient({});
  const migrator = await secret(sm, required('MIGRATOR_SECRET_ARN'));
  const app = await secret(sm, required('APP_SECRET_ARN'));
  const url = (c: { username: string; password: string }): string =>
    `postgres://${encodeURIComponent(c.username)}:${encodeURIComponent(c.password)}@${host}:${port}/${encodeURIComponent(dbName)}`;

  // Not production on purpose: the in-process app marks the generated sample files clean (development-stub scanner).
  // It talks to the real database and S3 bucket, and signs its own tokens, so nothing here is reachable from outside.
  const config = loadConfig({
    NODE_ENV: 'development',
    APP_PUBLIC_URL: 'https://seed.invalid',
    DATABASE_URL: url(app),
    MIGRATION_DATABASE_URL: url(migrator),
    DATABASE_SSL_MODE: 'verify-full',
    DATABASE_CA_FILE: caFile,
    STORAGE_DRIVER: 's3',
    AWS_REGION: required('AWS_REGION'),
    S3_BUCKET: required('S3_BUCKET'),
    S3_KEY_PREFIX: 'uploads/',
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: 'https://seed.invalid/',
    OIDC_AUDIENCE: 'seed',
    OIDC_JWKS_URL: 'https://seed.invalid/jwks.json',
    FILE_SCAN_DRIVER: 'development-stub',
  } as NodeJS.ProcessEnv);

  const db = new pg.Client({ connectionString: url(migrator), ssl: buildPgSsl('verify-full', caFile), connectionTimeoutMillis: 15000 });
  await db.connect();
  const log = (m: string): void => console.log(m);
  const actors: Record<string, Actor> = {};
  const branchIds = new Map<string, string>();
  const subjects = new Map<string, { id: string; subject: string }>();
  let orgId: string;

  try {
    await db.query('BEGIN');
    const org = (await db.query<{ id: string; name: string }>('SELECT id, name FROM organizations WHERE code = $1', [orgCode])).rows[0];
    if (!org) throw new Error(`Company "${orgCode}" does not exist`);
    orgId = org.id;
    await db.query("SELECT set_config('app.org_id', $1, true)", [orgId]);

    const existing = await db.query(
      'SELECT (SELECT count(*) FROM customers WHERE org_id = $1) + (SELECT count(*) FROM machines WHERE org_id = $1) AS n',
      [orgId],
    );
    if (Number(existing.rows[0].n) > 0) throw new Error(`${org.name} already has customers or machines; nothing was changed`);

    setDemoBrand(brand, org.name);

    const owner = (await db.query<{ id: string; auth_subject: string }>('SELECT id, auth_subject FROM users WHERE org_id = $1 AND is_owner LIMIT 1', [orgId])).rows[0];
    if (!owner) throw new Error(`${org.name} has no owner user; create one with npm run user:add first`);
    subjects.set('abc', { id: owner.id, subject: owner.auth_subject });

    for (const b of BRANCHES) {
      await db.query(
        `INSERT INTO branches (org_id, code, name, country_code, city, address, timezone)
         VALUES ($1, $2, $3, 'AE', $4, $5, 'Asia/Dubai') ON CONFLICT (org_id, code) DO NOTHING`,
        [orgId, b.code, b.name, b.city, b.address],
      );
      branchIds.set(b.code, (await db.query<{ id: string }>('SELECT id FROM branches WHERE org_id = $1 AND code = $2', [orgId, b.code])).rows[0].id);
    }

    for (const key of ACTOR_KEYS) {
      const u = DEMO_USERS.find((d) => d.key === key)!;
      const role = (await db.query<{ id: string }>('SELECT id FROM roles WHERE org_id = $1 AND code = $2', [orgId, roleCodeFromName(u.role)])).rows[0];
      if (!role) throw new Error(`Role "${u.role}" does not exist in ${org.name}`);
      const id = randomUUID();
      const email = `demo.${key}@${orgCode}-demo.test`;
      await db.query(
        `INSERT INTO users (id, org_id, role_id, branch_id, normalized_email, display_name, auth_provider, auth_subject, all_branches, avatar_color)
         VALUES ($1, $2, $3, $4, $5, $6, 'seed', $7, true, $8) ON CONFLICT (normalized_email) DO NOTHING`,
        [id, orgId, role.id, branchIds.get('DXB'), email, `Demo ${u.role}`, `seed:${id}`, u.color],
      );
      const row = (await db.query<{ id: string; auth_subject: string }>('SELECT id, auth_subject FROM users WHERE normalized_email = $1', [email])).rows[0];
      subjects.set(key, { id: row.id, subject: row.auth_subject });
    }
    await db.query('COMMIT');
    log(`${org.name}: ${BRANCHES.length} yards and ${ACTOR_KEYS.length} demo users ready.`);
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
    throw err;
  }

  const runtime = await startApi(config);
  try {
    for (const [key, s] of subjects) actors[key] = { name: key, token: await runtime.tokenFor(s.id, s.subject) };
    await seedBusiness(runtime.api, actors, branchIds, log);
  } catch (err) {
    log('Sample data failed part-way. Records created so far remain; tell the developer before rerunning.');
    throw err;
  } finally {
    await runtime.close();
  }

  await db.query('BEGIN');
  await db.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
  for (const t of ['customers', 'machines', 'quotations', 'hire_agreements', 'bookings', 'invoices', 'transport_jobs', 'gate_passes', 'inspections', 'documents']) {
    const n = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`, [orgId])).rows[0].n;
    log(`${t.padEnd(18)} ${n}`);
  }
  await db.query('COMMIT');
  await db.end();
}

main().catch((err: unknown) => {
  console.error(`seed:org-demo failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
