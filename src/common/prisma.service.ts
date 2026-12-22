import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(url?: string) {
    super(url ? { datasources: { db: { url } } } : undefined);
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}

/** A client or an interactive transaction: services accept either so they compose in one tx. */
export type Db = PrismaClient | Prisma.TransactionClient;

export function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
}
