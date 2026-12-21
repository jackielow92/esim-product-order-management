/** Drops the schema this e2e run created (set KEEP_E2E_SCHEMA=1 to inspect it afterwards). */
import { PrismaClient } from '@prisma/client';

export default async function globalTeardown() {
  const schema = process.env.E2E_SCHEMA;
  if (!schema || !/^e2e_\d+_\d+$/.test(schema) || process.env.KEEP_E2E_SCHEMA) return;
  const prisma = new PrismaClient({ datasources: { db: { url: process.env.E2E_DATABASE_URL } } });
  try {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await prisma.$disconnect();
  }
}
