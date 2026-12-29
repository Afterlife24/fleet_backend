import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import serverless from 'serverless-http';
import { createApp } from './app.js';
import { createAuthRuntime } from './auth/index.js';
import { loadConfig } from './config.js';
import { isBinaryResponse } from './lambdaBinary.js';
import { createDbProbe, createPool } from './db/pool.js';
import { setTransactionPool } from './db/tx.js';
import { createLogger } from './logger.js';
import { createFileStorage } from './storage/index.js';
import { createVerificationAdapter } from './storage/verificationAdapter.js';

// AWS Lambda entry point (API Gateway HTTP API). Same app as src/index.ts, without app.listen().
// Configuration comes from the function's environment variables (see serverless.yml).

/**
 * Builds DATABASE_URL from the runtime role's secret. The password stays in Secrets Manager; it is read once
 * per cold start and never written to the function's environment. A DATABASE_URL that is already set wins.
 */
async function resolveDatabaseUrl(): Promise<void> {
  const secretId = process.env.DB_SECRET_ARN;
  if (!secretId || process.env.DATABASE_URL) return;
  const { DB_HOST: host, DB_PORT: port = '5432', DB_NAME: name } = process.env;
  if (!host || !name) throw new Error('DB_HOST and DB_NAME are required when DB_SECRET_ARN is set');
  const res = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: secretId }));
  const { username, password } = JSON.parse(res.SecretString ?? '{}') as { username?: string; password?: string };
  if (!username || !password) throw new Error('The database secret has no username or password');
  process.env.DATABASE_URL =
    `postgres://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(name)}`;
}

const logger = createLogger({ level: process.env.LOG_LEVEL });
await resolveDatabaseUrl();
const config = loadConfig(process.env);

const pool = createPool(config.database, logger);
setTransactionPool(pool);

const app = createApp({
  logger,
  dbProbe: createDbProbe(pool),
  jsonBodyBytes: config.limits.jsonBodyBytes,
  auth: createAuthRuntime(config, pool),
  files: {
    storage: createFileStorage(config),
    verifier: createVerificationAdapter(config),
    maxUploadBytes: config.storage.maxUploadBytes,
    environment: config.nodeEnv,
  },
  appPublicUrl: config.appPublicUrl,
});

// PDFs and images (for example /files/:id/content) must go back base64-encoded, or their bytes are corrupted.
export const handler = serverless(app, { binary: (headers: Record<string, unknown>) => isBinaryResponse(headers) });
