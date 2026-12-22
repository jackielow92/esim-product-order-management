import 'reflect-metadata';
import { PrismaService } from '../src/common/prisma.service';
import { loadConfig } from '../src/config';
import { seedDatabase } from '../src/seed/seed';

async function main() {
  const prisma = new PrismaService();
  try {
    await seedDatabase(prisma, loadConfig());
  } finally {
    await prisma.$disconnect();
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
