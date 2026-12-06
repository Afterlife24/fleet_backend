import serverless from 'serverless-http';
import { createApp } from './app.js';
import { createAuthRuntime } from './auth/index.js';
import { loadConfig } from './config.js';
import { createDbProbe, createPool } from './db/pool.js';
import { setTransactionPool } from './db/tx.js';
import { createLogger } from './logger.js';
import { createFileStorage } from './storage/index.js';
import { createVerificationAdapter } from './storage/verificationAdapter.js';

// AWS Lambda entry point (API Gateway HTTP API). Same app as src/index.ts, without app.listen().
// Configuration comes from the function's environment variables (see serverless.yml).
const logger = createLogger({ level: process.env.LOG_LEVEL });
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
});

export const handler = serverless(app);
