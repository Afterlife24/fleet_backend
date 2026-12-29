// Demo seed: one company (XYZ Rentals LLC) with letter-named users, customers and suppliers, and linked records in
// all 37 tables of doc/DATABASE_DESIGN.md (phases 1-8). CLI: server/scripts/seedDemo.ts (`npm run db:seed:demo`).
//
// 1. Company, branches, roles, users and app activation are inserted with the migration role (there is no API to
//    create a company or a user's login). Users get auth_subject = dev-fixture:<id>.
// 2. Every business record is created through the real Express app (in-process, runtime role fleet_app, RLS on),
//    so numbering, status rules, idempotency keys, audit events and file checks are the production code paths.
// 3. Demo logins are written to the dev credentials file as scrypt hashes.
//
// Refuses production and any database other than fleet_local / fleet_test*. Rerunning when the company already
// exists changes no data; it only rewrites the credentials file.
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { hashDevPassword, type DevCredentialFile } from '../src/auth/devCredentials.js';
import { devFixtureSubject } from '../src/auth/devFixtureAuth.js';
import { createAuthRuntime } from '../src/auth/index.js';
import { defaultActionsForRole, roleCodeFromName } from '../src/auth/principal.js';
import { buildPgSsl, type ServerConfig } from '../src/config.js';
import { withDependencies } from '../src/constants/appCatalog.js';
import { setTransactionPool } from '../src/db/tx.js';
import { createLogger } from '../src/logger.js';
import { createFileStorage } from '../src/storage/index.js';
import { createVerificationAdapter } from '../src/storage/verificationAdapter.js';
import { assertSeedDatabaseName, SeedError } from './seedDevLib.js';
import { databaseNameFromUrl } from './migrateLib.js';

/** Code of demo companies seeded before migration 0025; newer ones get a sequential code (e.g. XYZ-0002) on insert. */
export const DEMO_ORG_CODE = 'xyz-rentals';
export const DEMO_ORG_NAME = 'XYZ Rentals LLC';
export const DEMO_EMAIL_DOMAIN = 'xyzrentals.test';
/** One shared password for every demo login (development only). */
export const DEMO_PASSWORD = 'Xyz@12345';

export interface DemoUser {
  key: string;
  name: string;
  role: string;
  owner?: boolean;
  color: string;
}

export const DEMO_USERS: DemoUser[] = [
  { key: 'abc', name: 'ABC', role: 'Managing Director', owner: true, color: '#0ea5e9' },
  { key: 'def', name: 'DEF', role: 'Executive Manager', color: '#6366f1' },
  { key: 'ghi', name: 'GHI', role: 'Operations Manager', color: '#10b981' },
  { key: 'jkl', name: 'JKL', role: 'Ops Executive', color: '#f97316' },
  { key: 'mno', name: 'MNO', role: 'Sales Manager', color: '#a855f7' },
  { key: 'pqr', name: 'PQR', role: 'Sales Executive', color: '#ec4899' },
  { key: 'stu', name: 'STU', role: 'Finance', color: '#eab308' },
  { key: 'vwx', name: 'VWX', role: 'Security', color: '#64748b' },
  { key: 'yza', name: 'YZA', role: 'Site Supervisor', color: '#84cc16' },
  { key: 'bcd', name: 'BCD', role: 'PHI/PDI Checker', color: '#14b8a6' },
  { key: 'efg', name: 'EFG', role: 'Workshop Manager', color: '#f59e0b' },
  { key: 'hij', name: 'HIJ', role: 'Driver', color: '#06b6d4' },
];

export const demoEmail = (u: Pick<DemoUser, 'key'>): string => `${u.key}@${DEMO_EMAIL_DOMAIN}`;

const GATING_RULES = {
  requireQuote: true, requireHaSent: true, requireHaReceived: true, requireLpo: false,
  blockCreditHold: true, requireTpcValid: true, warnOverdueInspection: true,
};

export const BRANCHES = [
  { code: 'DXB', name: 'XYZ Dubai Yard', city: 'Dubai', address: 'Plot A-1, Industrial Area 1, Dubai' },
  { code: 'AUH', name: 'XYZ Abu Dhabi Yard', city: 'Abu Dhabi', address: 'Plot B-2, Industrial Area 2, Abu Dhabi' },
  { code: 'SHJ', name: 'XYZ Sharjah Yard', city: 'Sharjah', address: 'Plot C-3, Industrial Area 3, Sharjah' },
];

const APPS = [...new Set([
  'dashboard', 'fleet', 'quotation', 'lpo', 'crm', 'customer_ani', 'invoice', 'planner', 'transport', 'gate',
  'delivery_note', 'collection_note', 'mqd', 'phi', 'branches', 'machine_models',
].flatMap(withDependencies))];

/** Point-of-contact names for the demo customers (letter-style, like every demo name). */
const CONTACTS = ['Mr KLM', 'Ms NOP', 'Mr QRS', 'Ms TUV', 'Mr WXY', 'Ms ZAB', 'Mr CDE', 'Ms FGH', 'Mr IJK', 'Ms LMN'];

const CUSTOMERS = [
  'ABC Company LLC', 'DEF Trading LLC', 'GHI Contracting LLC', 'JKL Builders LLC', 'MNO Properties LLC',
  'PQR Engineering LLC', 'STU Facilities LLC', 'VWX Logistics LLC', 'YZA Construction LLC', 'BCD Interiors LLC',
];

const MODELS = [
  { make: 'ABC Lifts', model: 'AB-19E', category: 'Scissor Lift' },
  { make: 'DEF Access', model: 'DF-32E', category: 'Scissor Lift' },
  { make: 'GHI Booms', model: 'GH-60D', category: 'Boom Lift' },
  { make: 'JKL Booms', model: 'JK-45A', category: 'Boom Lift' },
];

// fleet no, model index, branch
const MACHINES: Array<[string, number, string]> = [
  ['XYZ-001', 0, 'DXB'], ['XYZ-002', 0, 'DXB'], ['XYZ-003', 1, 'DXB'], ['XYZ-004', 1, 'DXB'],
  ['XYZ-005', 2, 'DXB'], ['XYZ-006', 2, 'DXB'], ['XYZ-007', 3, 'DXB'], ['XYZ-008', 3, 'DXB'],
  ['XYZ-009', 0, 'AUH'], ['XYZ-010', 2, 'AUH'], ['XYZ-011', 1, 'SHJ'], ['XYZ-012', 3, 'SHJ'],
];

/** Names put on the sample yards, fleet numbers, number plates and PDFs. XYZ for the development demo company. */
export const demoBrand = { code: 'XYZ', orgName: DEMO_ORG_NAME };

/** Re-brands the sample data (yard names, fleet numbers, PDF header) before seeding another company. */
export function setDemoBrand(code: string, orgName: string): void {
  for (const b of BRANCHES) b.name = b.name.replace(demoBrand.code, code);
  for (const m of MACHINES) m[0] = m[0].replace(demoBrand.code, code);
  demoBrand.code = code;
  demoBrand.orgName = orgName;
}

export interface DemoSeedOptions {
  config: ServerConfig;
  /** Where the demo logins are written (the server reads the same file). */
  credentialsFile: string;
  log?: (message: string) => void;
}

export interface DemoSeedResult {
  created: boolean;
  orgId: string;
  users: Array<{ email: string; name: string; role: string; userId: string }>;
  counts: Record<string, number>;
}

// --------------------------------------------------------------------------------------------- small helpers

const pad = (n: number, w = 3): string => String(n).padStart(w, '0');

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Today's date in Asia/Dubai (the company timezone), as YYYY-MM-DD. */
function todayDubai(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

/** Last day of the month that starts at `date` (period end for a one-month invoice). */
function monthEnd(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(d.getUTCDate() - 1);
  return isoDate(d);
}

/** A valid one-page A4 PDF (Helvetica) with a title and lines of text. */
function pdf(title: string, lines: string[]): Buffer {
  const esc = (t: string) => t.replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, '?');
  const text = (size: number, y: number, t: string) => `BT /F1 ${size} Tf 56 ${y} Td (${esc(t)}) Tj ET`;
  const stream = [
    text(18, 790, demoBrand.orgName), text(14, 765, title),
    ...lines.map((l, i) => text(11, 735 - i * 18, l)),
    text(8, 40, 'Demo document generated by npm run db:seed:demo'),
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A small solid-colour PNG photo placeholder. */
function png(r: number, g: number, b: number, size = 64): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --------------------------------------------------------------------------------------------- API client

export interface Actor {
  name: string;
  token: string;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

class Api {
  constructor(private readonly base: string) {}

  private async send(a: Actor, method: string, path: string, opts: { body?: unknown; key?: boolean; version?: number; raw?: Buffer; type?: string } = {}) {
    const headers: Record<string, string> = { Authorization: `Bearer ${a.token}` };
    let body: Uint8Array | string | undefined;
    if (opts.raw) {
      headers['Content-Type'] = opts.type ?? 'application/octet-stream';
      headers['Content-Length'] = String(opts.raw.length);
      body = new Uint8Array(opts.raw);
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    if (opts.key) headers['Idempotency-Key'] = randomUUID();
    if (opts.version !== undefined) headers['If-Match'] = String(opts.version);
    const res = await fetch(`${this.base}/api/v1${path}`, { method, headers, body });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Json) : {};
    return { status: res.status, body: json };
  }

  private async expect(status: number[], label: string, p: Promise<{ status: number; body: Json }>): Promise<Json> {
    const res = await p;
    if (!status.includes(res.status)) {
      throw new SeedError(`${label} failed with HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 600)}`);
    }
    return res.body;
  }

  get(a: Actor, path: string): Promise<Json> {
    return this.expect([200], `GET ${path}`, this.send(a, 'GET', path));
  }

  /** POST with an Idempotency-Key (create commands). */
  create(a: Actor, path: string, body: object, ok = [201]): Promise<Json> {
    return this.expect(ok, `POST ${path} as ${a.name}`, this.send(a, 'POST', path, { body, key: true }));
  }

  /** A command or update on an existing record: If-Match, plus an Idempotency-Key (accepted or required). */
  change(a: Actor, method: 'POST' | 'PATCH', path: string, version: number, body: object = {}): Promise<Json> {
    return this.expect([200], `${method} ${path} as ${a.name}`, this.send(a, method, path, { body, key: true, version }));
  }

  /** POST with an Idempotency-Key and no If-Match (start-hire style commands that take no version). */
  command(a: Actor, path: string, body: object = {}, ok = [200, 201]): Promise<Json> {
    return this.expect(ok, `POST ${path} as ${a.name}`, this.send(a, 'POST', path, { body, key: true }));
  }

  async upload(a: Actor, bytes: Buffer, filename: string, type: string): Promise<string> {
    const body = await this.expect([201], `upload ${filename}`, this.send(a, 'POST', `/files?filename=${encodeURIComponent(filename)}`, { raw: bytes, type }));
    return body.id as string;
  }
}

// --------------------------------------------------------------------------------------------- seed

async function one<T extends pg.QueryResultRow>(c: pg.Client, sql: string, params: unknown[]): Promise<T> {
  const r = await c.query<T>(sql, params);
  if (!r.rows[0]) throw new SeedError(`Seed lookup returned no row: ${sql.slice(0, 60)}`);
  return r.rows[0];
}

interface Foundation {
  orgId: string;
  created: boolean;
  userIds: Map<string, string>;
  branchIds: Map<string, string>;
}

/** Company, branches, roles, users and app activation (migration role, tenant context). */
async function seedFoundation(client: pg.Client): Promise<Foundation> {
  await client.query('BEGIN');
  try {
    // Found by its old code or by the demo owner's email (migration 0025 renumbered company codes).
    const existing = await client.query<{ id: string }>(
      'SELECT id FROM organizations WHERE code = $1 OR id IN (SELECT org_id FROM users WHERE normalized_email = $2)',
      [DEMO_ORG_CODE, demoEmail(DEMO_USERS[0])],
    );
    const orgId = existing.rows[0]?.id ?? randomUUID();
    const created = existing.rowCount === 0;
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const userIds = new Map<string, string>();
    const branchIds = new Map<string, string>();
    if (!created) {
      for (const u of (await client.query<{ id: string; normalized_email: string }>('SELECT id, normalized_email FROM users WHERE org_id = $1', [orgId])).rows) {
        userIds.set(u.normalized_email, u.id);
      }
      await client.query('COMMIT');
      return { orgId, created, userIds, branchIds };
    }
    await client.query(
      `INSERT INTO organizations (id, code, name, trade_license, tax_registration_no, address, city, country_code, phone, email,
                                  timezone, currency_code, vat_rate, gating_rules)
       VALUES ($1, $2, $3, 'XYZ-TL-0001', '100000000000003', 'Plot A-1, Industrial Area 1', 'Dubai', 'AE', '+971 4 000 1000',
               'info@${DEMO_EMAIL_DOMAIN}', 'Asia/Dubai', 'AED', 0.05, $4::jsonb)`,
      [orgId, null, DEMO_ORG_NAME, JSON.stringify(GATING_RULES)], // code NULL: the next sequential company code (0025)
    );
    for (const b of BRANCHES) {
      const r = await one<{ id: string }>(
        client,
        `INSERT INTO branches (org_id, code, name, country_code, city, address, timezone)
         VALUES ($1, $2, $3, 'AE', $4, $5, 'Asia/Dubai') RETURNING id`,
        [orgId, b.code, b.name, b.city, b.address],
      );
      branchIds.set(b.code, r.id);
    }
    const roleIds = new Map<string, string>();
    for (const roleName of [...new Set(DEMO_USERS.map((u) => u.role))]) {
      const code = roleCodeFromName(roleName);
      const r = await one<{ id: string }>(
        client,
        'INSERT INTO roles (org_id, code, name, permissions, app_codes) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [orgId, code, roleName, defaultActionsForRole(code), APPS],
      );
      roleIds.set(roleName, r.id);
    }
    for (const u of DEMO_USERS) {
      const id = randomUUID();
      await client.query(
        `INSERT INTO users (id, org_id, role_id, branch_id, normalized_email, display_name, auth_provider, auth_subject,
                            is_owner, all_branches, avatar_color)
         VALUES ($1, $2, $3, $4, $5, $6, 'development-fixture', $7, $8, true, $9)`,
        [id, orgId, roleIds.get(u.role), branchIds.get('DXB'), demoEmail(u), u.name, devFixtureSubject(id), !!u.owner, u.color],
      );
      userIds.set(demoEmail(u), id);
    }
    const ownerId = userIds.get(demoEmail(DEMO_USERS[0]));
    for (const app of APPS) {
      await client.query(
        `INSERT INTO organization_apps (org_id, app_code, active, onboarded, created_by, updated_by)
         VALUES ($1, $2, true, true, $3, $3)`,
        [orgId, app, ownerId],
      );
    }
    await client.query('COMMIT');
    return { orgId, created, userIds, branchIds };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/** Starts the real app on an ephemeral loopback port with locally signed tokens for the demo users. */
export async function startApi(config: ServerConfig) {
  const pool = new pg.Pool({ connectionString: config.database.url, ssl: buildPgSsl(config.database.sslMode, config.database.caFile), max: 4 });
  setTransactionPool(pool);
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const kid = 'demo-seed';
  const issuer = 'https://demo-seed.invalid/';
  const audience = 'fleet-demo-seed';
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' }] });
  const auth = createAuthRuntime(
    { nodeEnv: 'development', host: '127.0.0.1', auth: { mode: 'oidc', allowDevAuth: false, oidc: { issuer, audience, jwksUrl: `${issuer}jwks.json` } } },
    pool,
    { oidcKeyResolver: jwks },
  );
  const app = createApp({
    logger: createLogger({ level: 'silent' }),
    dbProbe: async () => {},
    jsonBodyBytes: config.limits.jsonBodyBytes,
    auth,
    files: {
      storage: createFileStorage(config),
      verifier: createVerificationAdapter(config),
      maxUploadBytes: config.storage.maxUploadBytes,
      environment: config.nodeEnv,
    },
  });
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  /** `subject` must equal the user's auth_subject; it defaults to the development fixture's. */
  const tokenFor = (userId: string, subject: string = devFixtureSubject(userId)): Promise<string> =>
    new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid }).setSubject(subject)
      .setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime('1h').sign(privateKey);
  return {
    api: new Api(`http://127.0.0.1:${port}`),
    tokenFor,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      setTransactionPool(undefined);
      await pool.end();
    },
  };
}

/** The business data, all through the API. */
export async function seedBusiness(api: Api, users: Record<string, Actor>, branchIds: Map<string, string>, log: (m: string) => void) {
  const { abc, ghi, jkl, mno, pqr, stu, vwx, yza, bcd, efg } = users;
  const today = todayDubai();

  // Company settings (custom fields for the Customer and Fleet forms).
  await api.create(abc, '/custom-fields', { appCode: 'customer_ani', entityType: 'customer', fieldKey: 'region', label: 'Region', fieldType: 'SELECT', options: ['North', 'South', 'East', 'West'] });
  await api.create(abc, '/custom-fields', { appCode: 'customer_ani', entityType: 'customer', fieldKey: 'industry', label: 'Industry', fieldType: 'TEXT' });

  // Customers (phase 1).
  const customers: Json[] = [];
  for (const [i, name] of CUSTOMERS.entries()) {
    const letters = name.slice(0, 3);
    customers.push(await api.create(pqr, '/customers', {
      // Every customer has a company name and email, and a point of contact (name, phone, email); the code is allocated.
      name, attn: CONTACTS[i % CONTACTS.length], phone: `+971 50 200 ${pad(i + 1, 4)}`,
      address: `Office ${i + 1}, ${letters} Tower, Business Bay, Dubai`, email: `accounts@${letters.toLowerCase()}.test`,
      companyEmail: `info@${letters.toLowerCase()}.test`,
    }));
  }
  log(`customers: ${customers.length}`);

  // Fleet: models, machines and machine documents.
  const models: Json[] = [];
  for (const m of MODELS) models.push(await api.create(ghi, '/machine-models', m));
  const machines: Json[] = [];
  // TPC certificates uploaded while creating the fleet (days until expiry). One expiring soon, one expired, and the
  // last two machines without a certificate, so the Fleet screen shows every TPC state.
  const tpcDays = [150, 165, 120, 20, 175, 140, 90, -5, 160, 130];
  const certificatePdf = (fleetNo: string, tpcId: string, expiresOn: string) =>
    pdf(`TPC certificate ${tpcId}`, [`Fleet no: ${fleetNo}`, `TPC ID: ${tpcId}`, `Valid until: ${expiresOn}`, 'Issued by: ABC Inspection Services LLC']);
  for (const [i, [fleetNo, model, branch]] of MACHINES.entries()) {
    const n = fleetNo.slice(-3);
    let tpcCertificate: Json | undefined;
    if (i < tpcDays.length) {
      const tpcId = `TPC-${fleetNo}-A`;
      const expiresOn = addDays(today, tpcDays[i]);
      const fileId = await api.upload(ghi, certificatePdf(fleetNo, tpcId, expiresOn), `${fleetNo}-TPC.pdf`, 'application/pdf');
      tpcCertificate = { tpcId, expiresOn, fileId };
    }
    machines.push(await api.create(ghi, '/machines', {
      branchId: branchIds.get(branch), modelId: models[model].id, assetNo: `AST-${n}`, fleetNo, serialNo: `SN-${MODELS[model].model}-${n}`,
      currentLocation: BRANCHES.find((b) => b.code === branch)?.name ?? 'Yard', tpcSupplier: tpcCertificate ? 'ABC Inspection Services LLC' : null,
      ...(tpcCertificate ? { tpcCertificate } : {}),
    }));
  }
  // A renewal on the first machine: it lists two certificates and the newer one is current.
  {
    const m = machines[0];
    const tpcId = `TPC-${m.fleetNo}-B`;
    const expiresOn = addDays(today, 330);
    const fileId = await api.upload(ghi, certificatePdf(String(m.fleetNo), tpcId, expiresOn), `${m.fleetNo}-TPC-renewal.pdf`, 'application/pdf');
    await api.create(ghi, '/licenses', { machineId: m.id, tpcId, expiresOn, fileId });
  }
  for (const m of machines.slice(0, 4)) {
    const file = await api.upload(ghi, pdf(`Registration certificate ${m.fleetNo}`, [`Fleet no: ${m.fleetNo}`, `Asset no: ${m.assetNo}`, `Serial no: ${m.serialNo}`]), `${m.fleetNo}-registration.pdf`, 'application/pdf');
    await api.create(ghi, `/machines/${m.id}/documents`, { fileId: file, name: `${m.fleetNo} registration`, documentType: 'Registration' });
  }
  log(`machines: ${machines.length}`);

  // Transport resources.
  const drivers: Json[] = [];
  for (const [i, name] of ['KLM', 'NOP', 'QRS'].entries()) {
    drivers.push(await api.create(jkl, '/drivers', { branchId: branchIds.get('DXB'), name, phone: `+971 50 300 ${pad(i + 1, 4)}`, licenseNo: `LIC-${name}-${i + 1}`, licenseExpiresOn: addDays(today, 700) }));
  }
  const vehicles: Json[] = [];
  for (const [i, type] of ['Lowboy', 'Flatbed', 'Lowboy'].entries()) {
    vehicles.push(await api.create(jkl, '/transport-vehicles', { branchId: branchIds.get('DXB'), registrationNo: `DXB-${demoBrand.code}-${pad(i + 1)}`, vehicleType: type, capacityKg: '9000' }));
  }

  // Quotation helpers (phase 2).
  // No opportunity name: the POC (contact person, phone, email) is taken from the customer by the server.
  const quote = (customer: Json, amount: string) =>
    api.create(pqr, '/quotations', { customerId: customer.id, amount });
  const phase = async (q: Json, path: string[], reason = 'Customer decision') => {
    let cur = q;
    for (const toPhase of path) cur = await api.change(mno, 'POST', `/quotations/${q.id}/phase`, cur.rowVersion, { toPhase, reason });
    return cur;
  };
  const modelOf = (m: Json) => MODELS[MACHINES.find((x) => x[0] === m.fleetNo)![1]];
  const agreement = (q: Json, m: Json, start: string, end: string, monthly: string, transport = '500') =>
    api.create(pqr, '/hire-agreements', {
      quotationId: q.id, customerId: q.customerId, equipmentName: modelOf(m).category, equipmentModel: `${modelOf(m).make} ${modelOf(m).model}`,
      serialNumber: m.serialNo, deliveryLocation: 'Customer site, Dubai', hireStartDate: start, hireEndDate: end, monthlyRental: monthly,
      transportationCharges: transport, paymentTerms: '30 days from invoice', paymentMethod: 'Bank transfer',
    });
  const sendAndReceive = async (ha: Json) => {
    const sent = await api.change(pqr, 'POST', `/hire-agreements/${ha.id}/sent`, ha.rowVersion, {});
    return api.change(pqr, 'POST', `/hire-agreements/${ha.id}/received`, sent.rowVersion, { reason: 'Signed copy received from customer' });
  };
  // Every LPO has the customer's LPO document attached (downloadable from the LPO list).
  const lpo = async (q: Json, ha: Json, no: string, receivedOn: string) => {
    const fileId = await api.upload(pqr, pdf(`Local Purchase Order ${no}`, [
      `LPO No: ${no}`, `Quotation: ${q.quotationNo}`, `Hire agreement: ${ha.agreementNo}`, `Received: ${receivedOn}`, `Issued to: ${demoBrand.orgName}`,
    ]), `${no}.pdf`, 'application/pdf');
    return api.create(pqr, '/customer-lpos', { quotationId: q.id, customerId: q.customerId, hireAgreementId: ha.id, lpoNo: no, receivedOn, fileId });
  };
  const booking = (m: Json, q: Json, ha: Json, lpoRow: Json | null, start: string, end: string, rate: string) =>
    api.create(jkl, '/bookings', {
      machineId: m.id, customerId: q.customerId, hireAgreementId: ha.id, ...(lpoRow ? { lpoId: lpoRow.id } : {}),
      status: 'Allocated', startDate: start, endDate: end, deliveryAddress: 'Customer site, Dubai', contactPhone: '+971 50 400 0001',
      dailyRate: rate, quoted: true, haSent: true, haReceived: true, reserved: true,
    });
  const job = (m: Json, b: Json, q: Json, driver: Json, vehicle: Json, date: string, typeCode: 'D' | 'C', origin: string, destination: string, serial: number) =>
    api.create(jkl, '/transport-jobs', {
      machineId: m.id, bookingId: b.id, quotationId: q.id, driverId: driver.id, vehicleId: vehicle.id, plannerName: 'JKL',
      scheduleDate: date, shift: 'Morning', transportTeam: 'Team A', scheduleSerial: serial, origin, destination,
      transportText: `${typeCode === 'D' ? 'Delivery' : 'Collection'} of ${m.fleetNo}`, typeCode, contactText: '+971 50 400 0001',
      salespersonCode: 'PQR', clientText: CUSTOMERS[customers.findIndex((c) => c.id === q.customerId)], scheduledAt: `${date}T08:00:00+04:00`,
      chargeToCustomer: '500', internalCost: '200',
    });
  const moveJob = async (j: Json, statuses: string[]) => {
    let cur = j;
    for (const status of statuses) cur = await api.change(jkl, 'POST', `/transport-jobs/${j.id}/status`, cur.rowVersion, { status });
    return cur;
  };
  const gatePass = (m: Json, b: Json, direction: 'OUT' | 'IN', extra: object = {}) =>
    api.create(vwx, '/gate-passes', {
      machineId: m.id, captureMethod: 'Manual', driverName: 'KLM', truckPlate: `DXB-${demoBrand.code}-001`, bookingId: b.id, direction,
      movementPurpose: direction === 'OUT' ? 'CUSTOMER_HIRE' : 'CUSTOMER_RETURN',
      destination: direction === 'OUT' ? 'Customer site, Dubai' : BRANCHES[0].name, ...extra,
    });
  const passThroughGate = async (m: Json, b: Json, direction: 'OUT' | 'IN', extra: object = {}) => {
    const pass = await gatePass(m, b, direction, extra);
    await api.change(yza, 'POST', `/gate-passes/${pass.id}/approve`, pass.rowVersion, {});
    return api.command(vwx, `/gate-passes/${pass.id}/complete`, {}, [200]);
  };
  const hireDocs = async (b: Json, m: Json, q: Json) => {
    // The fleet is already out (Gate OUT); the delivery is then confirmed with "Mark as delivered".
    const raised = await api.create(jkl, '/delivery-notes', { quotationId: q.id, driverName: 'KLM' });
    const dn = await api.change(jkl, 'POST', `/delivery-notes/${raised.id}/deliver`, raised.rowVersion);
    // MQD step 1, On Hire: details, sign-off and photos, then Save (On Hire is locked; it waits for the Off Hire set).
    const hirerName = CUSTOMERS[customers.findIndex((c) => c.id === b.customerId)];
    const onHire = {
      hourMeter: '120', fuelLevel: 'Full', batteryCondition: 'Good', damages: 'None', fleetNo: m.fleetNo,
      leaserNote: 'Machine delivered clean, fully charged, no damage.', hirerNote: 'Received in good condition.',
      onHireJA: 'YZA', onHireHirer: CONTACTS[customers.findIndex((c) => c.id === b.customerId) % CONTACTS.length],
      onHireDate: b.startDate, onHireHirerSign: 'true',
    };
    const draft = await api.create(yza, '/mqd-reports', { bookingId: b.id, phase: 'HIRE', hirerName, formSchemaVersion: 'v1', fields: onHire });
    for (const [i, [role, rgb]] of ([['photoBodyLeft', [37, 99, 235]], ['photoHourMeter', [22, 163, 74]], ['photoFleetSerialReg', [217, 119, 6]]] as const).entries()) {
      const fileId = await api.upload(yza, png(rgb[0], rgb[1], rgb[2]), `${m.fleetNo}-${role}.png`, 'image/png');
      await api.create(yza, '/evidence', { fileId, mqdReportId: draft.id, photoRole: role, displayOrder: i });
    }
    const mqd = await api.change(yza, 'PATCH', `/mqd-reports/${draft.id}`, draft.rowVersion, { fields: { ...onHire, onHireSaved: 'true' } });
    const tps = await api.create(jkl, '/service-reports', {
      bookingId: b.id, phase: 'HIRE', lines: [
        { provider: 'NOP Cranes LLC', serviceType: 'Crane', description: `Offload ${m.fleetNo} at site`, serviceDate: b.startDate, quantity: '1', rate: '750' },
        { provider: 'QRS Safety LLC', serviceType: 'Other', description: 'Banksman for offloading', serviceDate: b.startDate, quantity: '2', rate: '150' },
      ],
    });
    return { dn, mqd, tps };
  };
  const generateDoc = async (actor: Actor, documentType: string, ownerId: string, title: string, lines: string[], snapshot: object) => {
    const fileId = await api.upload(actor, pdf(title, lines), `${title.replace(/[^A-Za-z0-9]+/g, '-')}.pdf`, 'application/pdf');
    return api.create(actor, '/documents/generate', {
      documentType, ownerId, templateVersion: `${documentType.toLowerCase()}-v1`, snapshotSchemaVersion: 's1', dataSnapshot: snapshot, fileId,
    });
  };
  const attachSigned = async (actor: Actor, doc: Json, title: string) => {
    const fileId = await api.upload(actor, pdf(`${title} (signed)`, ['Signed by customer representative']), `${title.replace(/[^A-Za-z0-9]+/g, '-')}-signed.pdf`, 'application/pdf');
    return api.create(actor, `/documents/${doc.id}/versions/${doc.versions[0].id}/files`, { fileId, fileRole: 'Signed Copy' });
  };
  const invoice = async (q: Json, ha: Json, start: string, monthly: string, withTransport: boolean) => {
    const inv = await api.create(stu, '/invoices', {
      quotationId: q.id, hireAgreementId: ha.id, invoiceType: 'Continuous Hire', periodStart: start, periodEnd: monthEnd(start),
      equipment: { quantity: '1', unitRate: monthly, amount: monthly }, ...(withTransport ? { transport: { amount: '500' } } : {}),
      periodChargeConfirmed: true,
    });
    const issued = await api.change(stu, 'POST', `/invoices/${inv.id}/issue`, inv.rowVersion, {});
    const doc = await generateDoc(stu, 'INVOICE', inv.id, `Tax invoice ${inv.invoiceNo}`, [
      `Invoice no: ${inv.invoiceNo}`, `Period: ${start} to ${monthEnd(start)}`, `Total: AED ${inv.totalAmount}`,
    ], { invoiceNo: inv.invoiceNo, total: inv.totalAmount });
    return { inv: issued, doc };
  };
  const answer = async (actor: Actor, inspectionId: string, fail: number[] = []) => {
    const detail = await api.get(actor, `/inspections/${inspectionId}`);
    const results = (detail.results as Json[])
      .filter((r) => r.required || r.critical)
      .map((r, i) => ({ itemKey: r.itemKey, result: fail.includes(i) ? 'Fail' : 'Pass', ...(fail.includes(i) ? { notes: 'Hydraulic hose leaking' } : {}) }));
    return api.change(actor, 'PATCH', `/inspections/${inspectionId}/results`, detail.rowVersion, { results });
  };

  const [cAbc, cDef, cGhi, cJkl, cMno, cPqr, cStu, cVwx, cYza, cBcd] = customers;
  const m = machines;

  // S1 ABC Company: new quotation, Awaiting.
  await quote(cAbc, '18000');
  // S2 DEF Trading: in Tender.
  await phase(await quote(cDef, '26500'), ['TENDER']);
  // S3 GHI Contracting: Lost.
  await phase(await quote(cGhi, '41000'), ['TENDER', 'LOST'], 'Customer chose another supplier on price');
  // S4 JKL Builders: Awaiting with a draft hire agreement.
  const q4 = await quote(cJkl, '12500');
  await agreement(q4, m[7], addDays(today, 14), addDays(today, 104), '9000');
  log('quotations: awaiting, tender, lost, draft agreement');

  // S5 MNO Properties: agreement sent + received, LPO, booking Allocated, delivery scheduled, DN prepared.
  const q5 = await quote(cMno, '9500');
  const ha5 = await sendAndReceive(await agreement(q5, m[0], addDays(today, 3), addDays(today, 93), '6000'));
  const lpo5 = await lpo(q5, ha5, 'LPO-MNO-001', today);
  const b5 = await booking(m[0], q5, ha5, lpo5, addDays(today, 3), addDays(today, 93), '200');
  await job(m[0], b5, q5, drivers[1], vehicles[1], addDays(today, 3), 'D', BRANCHES[0].name, 'MNO villa project, Dubai', 1);
  await api.create(jkl, '/delivery-notes', { quotationId: q5.id, driverName: 'NOP' });
  log('S5 allocated booking with scheduled delivery');

  // On-hire chain used by S6-S9: quotation -> HA -> LPO -> booking -> delivery job -> Gate OUT (On Hire, auto Won).
  const onHire = async (customer: Json, machine: Json, monthly: string, startOffset: number, serial: number) => {
    const start = addDays(today, startOffset);
    const end = addDays(start, 180);
    const q = await quote(customer, String(Number(monthly) * 6));
    const ha = await sendAndReceive(await agreement(q, machine, start, end, monthly));
    const l = await lpo(q, ha, `LPO-${customer.name.slice(0, 3)}-001`, start);
    const b = await booking(machine, q, ha, l, start, end, String(Math.round(Number(monthly) / 30)));
    const j = await job(machine, b, q, drivers[0], vehicles[0], start, 'D', BRANCHES[0].name, `${customer.name.slice(0, 3)} site, Dubai`, serial);
    await moveJob(j, ['Loading', 'In Transit']);
    const out = await passThroughGate(machine, b, 'OUT');
    await moveJob(await api.get(jkl, `/transport-jobs/${j.id}`), ['Delivered', 'Returning', 'Completed']);
    const docs = await hireDocs(out.booking, machine, q);
    return { q, ha, l, b: out.booking as Json, docs, start };
  };

  // S6 PQR Engineering: on hire, first invoice issued with PDF and signed copy, DN document signed.
  const s6 = await onHire(cPqr, m[1], '7500', 0, 2);
  const inv6 = await invoice(s6.q, s6.ha, s6.start, '7500', true);
  await attachSigned(stu, inv6.doc, `Tax invoice ${inv6.inv.invoiceNo}`);
  const dn6 = await generateDoc(jkl, 'DN', s6.docs.dn.id, `Delivery note ${s6.docs.dn.number}`, [`Delivery note: ${s6.docs.dn.number}`, `Machine: ${m[1].fleetNo}`], { number: s6.docs.dn.number });
  await attachSigned(jkl, dn6, `Delivery note ${s6.docs.dn.number}`);
  log('S6 on hire with invoice and signed documents');

  // S7 STU Facilities: on hire, invoiced, collection requested (CN + collection MQD/TPS + collection job), not yet back.
  const s7 = await onHire(cStu, m[4], '12000', 0, 3);
  const inv7 = await invoice(s7.q, s7.ha, s7.start, '12000', true);
  await api.command(jkl, `/bookings/${s7.b.id}/collection`, { relatedInvoiceId: inv7.inv.id, collectionAddress: 'STU warehouse, Dubai' }, [201]);
  log('S7 collection requested');

  // S8 VWX Logistics: full cycle. Paid invoice, collection, Gate IN, intake passed and released to READY.
  const s8 = await onHire(cVwx, m[2], '6500', 0, 4);
  const inv8 = await invoice(s8.q, s8.ha, s8.start, '6500', true);
  await api.change(stu, 'POST', `/invoices/${inv8.inv.id}/payment-status`, inv8.inv.rowVersion, { status: 'Paid', amountDue: '0', reason: 'Bank transfer received' });
  const col8 = await api.command(jkl, `/bookings/${s8.b.id}/collection`, { relatedInvoiceId: inv8.inv.id, collectionAddress: 'VWX distribution centre, Dubai' }, [201]);
  await api.change(yza, 'PATCH', `/mqd-reports/${col8.mqdReport.id}`, col8.mqdReport.rowVersion, {
    fields: { hourMeter: '310', fuelLevel: 'Half', batteryCondition: 'Good', damages: 'None', fleetNo: m[2].fleetNo },
  });
  const back8 = await passThroughGate(m[2], s8.b, 'IN', { collectionNoteId: col8.collectionNote.id, arrivingFrom: 'VWX distribution centre, Dubai' });
  const insp8 = back8.inspection as Json;
  const answered8 = await answer(bcd, insp8.id);
  const submitted8 = await api.change(bcd, 'POST', `/inspections/${insp8.id}/submit`, answered8.rowVersion, {});
  const photo8 = await api.upload(bcd, png(46, 160, 67), `${m[2].fleetNo}-return.png`, 'image/png');
  await api.create(bcd, '/evidence', { fileId: photo8, inspectionId: insp8.id, photoRole: 'General', caption: 'Returned in good condition' });
  const fresh8 = await api.get(efg, `/inspections/${insp8.id}`);
  await api.change(efg, 'POST', `/inspections/${insp8.id}/release-hold`, fresh8.rowVersion ?? submitted8.rowVersion, { reason: 'Passed return intake' });
  // MQD step 2, Off Hire: the return photos and details, then Complete (locks the MQD).
  {
    let mqd8 = await api.get(yza, `/mqd-reports/${s8.docs.mqd.id}`);
    for (const [i, [role, rgb]] of ([['off_photoBodyLeft', [37, 99, 235]], ['off_photoHourMeter', [22, 163, 74]]] as const).entries()) {
      const fileId = await api.upload(yza, png(rgb[0], rgb[1], rgb[2]), `${m[2].fleetNo}-${role}.png`, 'image/png');
      await api.create(yza, '/evidence', { fileId, mqdReportId: mqd8.id, photoRole: role, displayOrder: 10 + i });
    }
    mqd8 = await api.change(yza, 'PATCH', `/mqd-reports/${mqd8.id}`, mqd8.rowVersion, {
      fields: { ...mqd8.fields, offHireJA: 'YZA', offHireHirer: 'Mr WXY', offHireDate: back8.booking?.returnedAt?.slice(0, 10) ?? today, offHireHirerSign: 'true' },
    });
    await api.change(yza, 'POST', `/mqd-reports/${mqd8.id}/complete`, mqd8.rowVersion);
  }
  log('S8 returned, inspected and released');

  // S9 YZA Construction: returned with a failed intake (photo evidence), machine stays on hold.
  const s9 = await onHire(cYza, m[5], '11000', 0, 5);
  const col9 = await api.command(jkl, `/bookings/${s9.b.id}/collection`, { collectionAddress: 'YZA bridge site, Dubai' }, [201]);
  const back9 = await passThroughGate(m[5], s9.b, 'IN', { collectionNoteId: col9.collectionNote.id, arrivingFrom: 'YZA bridge site, Dubai' });
  const insp9 = back9.inspection as Json;
  const answered9 = await answer(bcd, insp9.id, [0]);
  const photo9 = await api.upload(bcd, png(200, 40, 40), `${m[5].fleetNo}-damage.png`, 'image/png');
  await api.create(bcd, '/evidence', { fileId: photo9, inspectionId: insp9.id, photoRole: 'Damage' });
  await api.change(bcd, 'POST', `/inspections/${insp9.id}/submit`, (await api.get(bcd, `/inspections/${insp9.id}`)).rowVersion ?? answered9.rowVersion, {});
  log('S9 returned with failed intake (on hold)');

  // Two more customers with open quotations so every customer has activity.
  await quote(cBcd, '8000');
  await phase(await quote(cGhi, '15000'), ['TENDER']);
  void cDef; void cAbc;
}

const COUNT_TABLES = [
  'organizations', 'branches', 'roles', 'users', 'organization_apps', 'custom_field_definitions', 'customers',
  'machine_models', 'machines', 'machine_documents', 'licenses', 'quotations', 'quotation_phase_history', 'hire_agreements',
  'customer_lpos', 'bookings', 'invoices', 'invoice_lines', 'drivers', 'transport_vehicles', 'transport_jobs',
  'delivery_notes', 'collection_notes', 'mqd_reports', 'third_party_service_reports', 'third_party_service_lines',
  'gate_passes', 'gate_movements', 'inspections', 'inspection_results', 'evidence_attachments', 'files', 'documents',
  'document_versions', 'document_files', 'number_sequences', 'idempotency_keys', 'audit_events',
];

async function countRows(client: pg.Client, orgId: string): Promise<Record<string, number>> {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const counts: Record<string, number> = {};
    for (const t of COUNT_TABLES) {
      const sql = t === 'organizations' ? 'SELECT count(*)::int AS n FROM organizations WHERE id = $1' : `SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`;
      counts[t] = (await one<{ n: number }>(client, sql, [orgId])).n;
    }
    await client.query('COMMIT');
    return counts;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

export async function runDemoSeed(opts: DemoSeedOptions): Promise<DemoSeedResult> {
  const log = opts.log ?? (() => undefined);
  const { config } = opts;
  if (config.nodeEnv === 'production') throw new SeedError('Refusing to seed: NODE_ENV is production.');
  const migrationUrl = config.database.migrationUrl;
  if (!migrationUrl) throw new SeedError('MIGRATION_DATABASE_URL is required.');
  assertSeedDatabaseName(databaseNameFromUrl(migrationUrl));
  assertSeedDatabaseName(databaseNameFromUrl(config.database.url));

  const client = new pg.Client({ connectionString: migrationUrl, ssl: buildPgSsl(config.database.sslMode, config.database.caFile) });
  await client.connect();
  try {
    assertSeedDatabaseName((await one<{ db: string }>(client, 'SELECT current_database() AS db', [])).db);
    const foundation = await seedFoundation(client);
    if (foundation.created) {
      log(`Created ${DEMO_ORG_NAME} with ${DEMO_USERS.length} users.`);
      const runtime = await startApi(config);
      try {
        const actors: Record<string, Actor> = {};
        for (const u of DEMO_USERS) {
          actors[u.key] = { name: u.name, token: await runtime.tokenFor(foundation.userIds.get(demoEmail(u))!) };
        }
        await seedBusiness(runtime.api, actors, foundation.branchIds, log);
      } catch (err) {
        log('Business data failed part-way. Fix the error, then reset fleet_local and seed again.');
        throw err;
      } finally {
        await runtime.close();
      }
    } else {
      log(`${DEMO_ORG_NAME} already exists; data left unchanged.`);
    }

    const users = DEMO_USERS.map((u) => ({ email: demoEmail(u), name: u.name, role: u.role, userId: foundation.userIds.get(demoEmail(u)) }))
      .filter((u): u is { email: string; name: string; role: string; userId: string } => !!u.userId);
    const file: DevCredentialFile = {
      users: users.map((u) => ({ email: u.email, userId: u.userId, ...hashDevPassword(DEMO_PASSWORD) })),
    };
    writeFileSync(opts.credentialsFile, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    return { created: foundation.created, orgId: foundation.orgId, users, counts: await countRows(client, foundation.orgId) };
  } finally {
    await client.end();
  }
}
