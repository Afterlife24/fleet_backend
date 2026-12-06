// Creates a sign-in user in Amazon Cognito and the matching row in the RDS database.
// With --company, the company, its roles and its apps are created first when they do not exist yet; the first
// user of a company becomes its owner. Safe to rerun: existing records are reused.
//
// Usage (PowerShell, with AWS credentials for the target account):
//   $env:USER_PASSWORD = '<password, 10+ chars with upper, lower and a digit>'
//   npm run user:add -- --email jane@example.com --name "Jane Doe" --company "Example Rentals LLC"
//   npm run user:add -- --email sam@example.com --name "Sam Lee" --role "Sales Manager"   (company already exists)
// Environment: USER_PASSWORD, USER_POOL_ID, DB_HOST, DB_PORT (5432), MIGRATOR_SECRET_ARN, AWS_REGION,
//   optional DB_NAME (fleet) and DATABASE_CA_FILE (certs/rds-global-bundle.pem).
// Company defaults (editable later in the app): timezone Asia/Dubai, currency AED, VAT 5 %.
import {
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  UsernameExistsException,
} from '@aws-sdk/client-cognito-identity-provider';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { defaultActionsForRole, roleCodeFromName } from '../src/auth/principal.js';
import { withDependencies } from '../src/constants/appCatalog.js';
import { buildPgSsl } from '../src/config.js';

// Same role names as the frontend (UserRole) and the server permission table (principal.ts).
const ROLE_NAMES = [
  'Security', 'Site Supervisor', 'Field Technician', 'PHI/PDI Checker', 'Workshop Coordinator', 'Workshop Manager',
  'Procurement', 'Ops Executive', 'Operations Manager', 'Sales Executive', 'Sales Manager', 'Finance',
  'Executive Manager', 'Managing Director', 'Driver', 'Operator',
];
// Apps backed by the API (same set the development seed activates).
const ACTIVE_APPS = [...new Set([
  'dashboard', 'fleet', 'quotation', 'lpo', 'crm', 'customer_ani', 'invoice',
  'planner', 'transport', 'gate', 'delivery_note', 'collection_note', 'mqd', 'third_party_services', 'phi',
].flatMap(withDependencies))];
const GATING_RULES = {
  requireQuote: true, requireHaSent: true, requireHaReceived: true, requireLpo: false,
  blockCreditHold: true, requireTpcValid: true, warnOverdueInspection: true,
};

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') throw new Error(`${name} is not set`);
  return v;
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

async function cognitoSub(email: string, password: string): Promise<string> {
  const client = new CognitoIdentityProviderClient({});
  const pool = required('USER_POOL_ID');
  try {
    await client.send(new AdminCreateUserCommand({
      UserPoolId: pool,
      Username: email,
      UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }],
      MessageAction: 'SUPPRESS',
    }));
    console.log('cognito: user created');
  } catch (err) {
    if (!(err instanceof UsernameExistsException)) throw err;
    console.log('cognito: user exists');
  }
  await client.send(new AdminSetUserPasswordCommand({ UserPoolId: pool, Username: email, Password: password, Permanent: true }));
  const user = await client.send(new AdminGetUserCommand({ UserPoolId: pool, Username: email }));
  const sub = user.UserAttributes?.find((a) => a.Name === 'sub')?.Value;
  if (!sub) throw new Error('Cognito returned no subject for the user');
  return sub;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' }, company: { type: 'string' },
      'org-code': { type: 'string' }, timezone: { type: 'string' }, currency: { type: 'string' }, vat: { type: 'string' },
    },
  });
  const email = values.email?.trim().toLowerCase();
  const displayName = values.name?.trim();
  if (!email || !displayName) throw new Error('--email and --name are required');
  const roleName = values.role?.trim() ?? 'Managing Director';
  if (!ROLE_NAMES.includes(roleName)) throw new Error(`--role must be one of: ${ROLE_NAMES.join(', ')}`);
  const company = values.company?.trim();
  const orgCode = values['org-code']?.trim() || (company ? slug(company) : undefined);
  if (!orgCode) throw new Error('--company (or --org-code for an existing company) is required');
  const password = required('USER_PASSWORD');

  const dbName = process.env.DB_NAME || 'fleet';
  const caFile = process.env.DATABASE_CA_FILE || path.resolve(import.meta.dirname, '..', 'certs', 'rds-global-bundle.pem');
  const secret = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: required('MIGRATOR_SECRET_ARN') }));
  const creds = JSON.parse(secret.SecretString ?? '{}') as { username?: string; password?: string };
  if (creds.username !== 'fleet_migrator' || !creds.password) throw new Error('The migrator secret is not for fleet_migrator');

  const subject = await cognitoSub(email, password);

  const db = new pg.Client({
    host: required('DB_HOST'), port: Number(process.env.DB_PORT || 5432), user: creds.username, password: creds.password,
    database: dbName, ssl: buildPgSsl('verify-full', caFile), connectionTimeoutMillis: 15000,
  });
  await db.connect();
  try {
    await db.query('BEGIN');
    // The migration role may look an organization up by code before any tenant context (identity_resolver_read policy).
    let orgId = (await db.query<{ id: string }>('SELECT id FROM organizations WHERE code = $1', [orgCode])).rows[0]?.id;
    if (!orgId) {
      if (!company) throw new Error(`Company "${orgCode}" does not exist; pass --company "<name>" to create it`);
      orgId = (await db.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0].id;
      await db.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      await db.query(
        `INSERT INTO organizations (id, code, name, address, timezone, currency_code, vat_rate, gating_rules)
         VALUES ($1, $2, $3, 'Not set', $4, $5, $6, $7::jsonb)`,
        [orgId, orgCode, company, values.timezone ?? 'Asia/Dubai', (values.currency ?? 'AED').toUpperCase(), values.vat ?? '0.05',
          JSON.stringify(GATING_RULES)],
      );
      for (const name of ROLE_NAMES) {
        const code = roleCodeFromName(name);
        await db.query(
          'INSERT INTO roles (org_id, code, name, permissions, app_codes) VALUES ($1, $2, $3, $4, $5)',
          [orgId, code, name, defaultActionsForRole(code), ACTIVE_APPS],
        );
      }
      for (const app of ACTIVE_APPS) {
        await db.query('INSERT INTO organization_apps (org_id, app_code, active, onboarded) VALUES ($1, $2, true, true)', [orgId, app]);
      }
      console.log(`company "${company}" created (code ${orgCode})`);
    } else {
      await db.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      console.log(`company ${orgCode}: exists`);
    }

    const roleId = (await db.query<{ id: string }>('SELECT id FROM roles WHERE org_id = $1 AND code = $2', [orgId, roleCodeFromName(roleName)])).rows[0]?.id;
    if (!roleId) throw new Error(`Role "${roleName}" does not exist in company ${orgCode}`);
    const hasOwner = (await db.query('SELECT 1 FROM users WHERE org_id = $1 AND is_owner', [orgId])).rowCount! > 0;
    const inserted = await db.query(
      `INSERT INTO users (org_id, role_id, normalized_email, display_name, auth_provider, auth_subject, is_owner, all_branches, avatar_color)
       VALUES ($1, $2, $3, $4, 'oidc', $5, $6, true, '#2563eb')
       ON CONFLICT (auth_subject) DO NOTHING`,
      [orgId, roleId, email, displayName, subject, !hasOwner],
    );
    await db.query('COMMIT');
    console.log(inserted.rowCount === 0 ? `user ${email}: already exists` : `user ${email}: created as ${roleName}${hasOwner ? '' : ' (owner)'}`);
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await db.end();
  }
}

main().catch((err: unknown) => {
  console.error(`user:add failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
