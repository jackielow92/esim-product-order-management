/**
 * Points every e2e test at the schema created for this run by global-setup (never the dev
 * database). Loaded in each test file before anything constructs a PrismaClient.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const envFile = join(__dirname, '../../.env');
if (existsSync(envFile) && typeof (process as any).loadEnvFile === 'function') (process as any).loadEnvFile(envFile);

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/esim_test?schema=public';

/** The base URL with its schema replaced. */
export function withSchema(url: string, schema: string): string {
  const u = new URL(url);
  u.searchParams.set('schema', schema);
  return u.toString();
}

if (process.env.E2E_DATABASE_URL) process.env.DATABASE_URL = process.env.E2E_DATABASE_URL;
process.env.WORKERS_ENABLED = 'false';
process.env.PROVIDER_MODE = 'mock';
process.env.CHANNEL_MODE = 'stub';
process.env.PROVIDER_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.SHOPEE_PARTNER_KEY = 'shopee-test-key';
process.env.LAZADA_APP_KEY = '100100';
process.env.LAZADA_APP_SECRET = 'lazada-test-secret';
delete process.env.ADMIN_API_KEY;
