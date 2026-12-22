import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { existsSync } from 'node:fs';
import { loadConfig } from './config';

// Settings in .env apply to the server too (variables already set in the shell win).
if (existsSync('.env')) process.loadEnvFile('.env');

async function bootstrap() {
  // rawBody: Shopee and Lazada sign the exact bytes of their push bodies.
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.enableShutdownHooks();
  const { port } = loadConfig();
  await app.listen(port);
  Logger.log(`eSIM order management listening on http://localhost:${port}`, 'Bootstrap');
}
void bootstrap();
