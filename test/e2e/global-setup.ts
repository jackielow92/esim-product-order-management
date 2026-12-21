/**
 * Once per e2e run: create a fresh schema just for this run (non-destructive
 * `prisma migrate deploy`), then seed the catalogue and listings into it.
 * Nothing that existed before the run is touched; global-teardown drops this run's schema only.
 */
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { TEST_DATABASE_URL, withSchema } from './env';
import { PrismaService } from '../../src/common/prisma.service';
import { loadConfig } from '../../src/config';
import { seedDatabase } from '../../src/seed/seed';

export default async function globalSetup() {
  const schema = `e2e_${Date.now()}_${process.pid}`;
  const url = withSchema(TEST_DATABASE_URL, schema);
  process.env.E2E_SCHEMA = schema;
  process.env.E2E_DATABASE_URL = url;
  execSync('npx prisma migrate deploy', {
    cwd: join(__dirname, '../..'),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
  const prisma = new PrismaService(url);
  try {
    await seedDatabase(prisma, loadConfig(), { log: () => undefined } as any);
  } finally {
    await prisma.$disconnect();
  }
}
