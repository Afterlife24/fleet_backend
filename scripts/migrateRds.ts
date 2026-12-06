// Runs the SQL migrations against the RDS database as fleet_migrator. Usage: npm run db:migrate:rds
// Environment: DB_HOST, DB_PORT (default 5432), MIGRATOR_SECRET_ARN, AWS_REGION, optional DB_NAME (default fleet)
// and DATABASE_CA_FILE (default certs/rds-global-bundle.pem). Same ledger and rules as `npm run db:migrate`.
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import path from 'node:path';
import { DEFAULT_TARGET_CONFIG, MigrationError, runMigrations } from './migrateLib.js';

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') throw new MigrationError(`${name} is not set`);
  return v;
}

async function main(): Promise<void> {
  const host = required('DB_HOST');
  const port = process.env.DB_PORT || '5432';
  const dbName = process.env.DB_NAME || 'fleet';
  const caFile = process.env.DATABASE_CA_FILE || path.resolve(import.meta.dirname, '..', 'certs', 'rds-global-bundle.pem');

  const res = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: required('MIGRATOR_SECRET_ARN') }));
  const { username, password } = JSON.parse(res.SecretString ?? '{}') as { username?: string; password?: string };
  if (username !== 'fleet_migrator' || !password) throw new MigrationError('The migrator secret is not for fleet_migrator.');

  const url = `postgres://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(dbName)}`;
  const result = await runMigrations({
    url,
    dir: path.resolve(import.meta.dirname, '..', 'migrations'),
    sslMode: 'verify-full',
    caFile,
    target: { ...DEFAULT_TARGET_CONFIG, applicationDatabases: [...DEFAULT_TARGET_CONFIG.applicationDatabases, dbName] },
    log: (m) => console.log(m),
  });
  console.log(result.applied.length === 0 ? 'No migrations to apply.' : `Applied ${result.applied.length} migration(s).`);
}

main().catch((err: unknown) => {
  if (err instanceof MigrationError) {
    console.error(`migrate:rds: ${err.message}`);
    process.exit(err.exitCode);
  }
  console.error('migrate:rds: unexpected failure.', err instanceof Error ? err.message : '');
  process.exit(1);
});
