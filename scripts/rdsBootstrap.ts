// Idempotent first-time setup of the RDS PostgreSQL server: the two application roles and the `fleet` database.
// Usage: npm run db:bootstrap:rds
// Environment (set by the deploy pipeline; see .github/workflows/deploy.yml):
//   DB_HOST, DB_PORT (default 5432), MASTER_SECRET_ARN, APP_SECRET_ARN, MIGRATOR_SECRET_ARN,
//   AWS_REGION, optional DB_NAME (default fleet) and DATABASE_CA_FILE (default certs/rds-global-bundle.pem).
// The secrets are the source of truth: each run sets the roles' passwords to the stored values. Secret values are
// never printed.
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import path from 'node:path';
import pg from 'pg';
import { buildPgSsl } from '../src/config.js';
import { quoteIdent, quoteLiteral } from './dbSetupGuards.js';

interface Credentials {
  username: string;
  password: string;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') throw new Error(`${name} is not set`);
  return v;
}

async function readSecret(client: SecretsManagerClient, arn: string): Promise<Credentials> {
  const res = await client.send(new GetSecretValueCommand({ SecretId: arn }));
  const parsed = JSON.parse(res.SecretString ?? '{}') as Partial<Credentials>;
  if (!parsed.username || !parsed.password) throw new Error('A database secret has no username or password');
  // Generated without punctuation; reject anything else so it is always safe to quote and to place in a URL.
  if (!/^[A-Za-z0-9]+$/.test(parsed.password)) throw new Error('A database secret has an unexpected password format');
  return { username: parsed.username, password: parsed.password };
}

async function main(): Promise<void> {
  const host = required('DB_HOST');
  const port = Number(process.env.DB_PORT || 5432);
  const dbName = process.env.DB_NAME || 'fleet';
  const caFile = process.env.DATABASE_CA_FILE || path.resolve(import.meta.dirname, '..', 'certs', 'rds-global-bundle.pem');

  const sm = new SecretsManagerClient({});
  const master = await readSecret(sm, required('MASTER_SECRET_ARN'));
  const app = await readSecret(sm, required('APP_SECRET_ARN'));
  const migrator = await readSecret(sm, required('MIGRATOR_SECRET_ARN'));
  if (app.username !== 'fleet_app' || migrator.username !== 'fleet_migrator') {
    throw new Error('The application secrets must be for fleet_app and fleet_migrator');
  }

  const client = new pg.Client({
    host,
    port,
    user: master.username,
    password: master.password,
    database: 'postgres',
    ssl: buildPgSsl('verify-full', caFile),
    connectionTimeoutMillis: 15000,
  });
  await client.connect();
  try {
    for (const role of [migrator, app]) {
      const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role.username]);
      if (exists.rowCount === 0) {
        await client.query(
          `CREATE ROLE ${quoteIdent(role.username)} LOGIN PASSWORD ${quoteLiteral(role.password)} ` +
            'NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS',
        );
      } else {
        // Only the password is changed on a rerun. PostgreSQL 16 lets only roles that have BYPASSRLS change that
        // attribute, and the RDS master user does not, so the attributes are not re-applied here.
        await client.query(`ALTER ROLE ${quoteIdent(role.username)} PASSWORD ${quoteLiteral(role.password)}`);
      }
      console.log(`role ${role.username}: ${exists.rowCount === 0 ? 'created' : 'updated'}`);
    }

    // RDS's master user may only create a database owned by a role it can SET ROLE to.
    await client.query(`GRANT ${quoteIdent(migrator.username)} TO CURRENT_USER`);

    const db = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (db.rowCount === 0) {
      await client.query(`CREATE DATABASE ${quoteIdent(dbName)} OWNER ${quoteIdent(migrator.username)}`);
      console.log(`database ${dbName}: created`);
    } else {
      console.log(`database ${dbName}: exists`);
    }
    await client.query(`REVOKE CONNECT ON DATABASE ${quoteIdent(dbName)} FROM PUBLIC`);
    await client.query(`GRANT CONNECT ON DATABASE ${quoteIdent(dbName)} TO ${quoteIdent(app.username)}`);
    await client.query(`GRANT CONNECT ON DATABASE ${quoteIdent(dbName)} TO ${quoteIdent(migrator.username)}`);
  } finally {
    await client.end();
  }
  console.log('RDS bootstrap complete.');
}

main().catch((err: unknown) => {
  // pg errors do not include the password.
  console.error(`db:bootstrap:rds failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
