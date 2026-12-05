// Demo seed CLI. Usage: npm run db:seed:demo
// Creates XYZ Rentals LLC with linked demo data in all 37 tables and writes the demo logins
// (scrypt hashes) to DEV_CREDENTIALS_FILE (default .dev-credentials.json). Never run at API startup.
import { existsSync } from 'node:fs';
import { ConfigError, loadConfig } from '../src/config.js';
import { DEFAULT_DEV_CREDENTIALS_FILE } from '../src/auth/devCredentials.js';
import { SeedError } from './seedDevLib.js';
import { DEMO_ORG_NAME, DEMO_PASSWORD, runDemoSeed } from './seedDemoLib.js';

async function main(): Promise<void> {
  if (existsSync('.env')) process.loadEnvFile('.env'); // does not override variables already set
  const config = loadConfig(process.env);
  const credentialsFile = config.auth.devCredentialsFile ?? process.env.DEV_CREDENTIALS_FILE ?? DEFAULT_DEV_CREDENTIALS_FILE;
  const result = await runDemoSeed({ config, credentialsFile, log: (m) => console.log(m) });
  console.log('');
  for (const [table, n] of Object.entries(result.counts)) console.log(`${table.padEnd(28)} ${n}`);
  console.log(`\n${DEMO_ORG_NAME} logins (password for all: ${DEMO_PASSWORD})`);
  for (const u of result.users) console.log(`  ${u.email.padEnd(26)} ${u.name}  ${u.role}`);
  console.log(`\nCredentials file: ${credentialsFile}`);
}

main().catch((err: unknown) => {
  if (err instanceof SeedError) console.error(`seed:demo: ${err.message}`);
  else if (err instanceof ConfigError) console.error(`seed:demo: invalid configuration: ${err.safeIssues.join(', ')}`);
  else console.error('seed:demo: unexpected failure.', err instanceof Error ? err.message : '');
  process.exit(1);
});
