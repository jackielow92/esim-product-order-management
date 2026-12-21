import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { loadConfig } from './config';

async function bootstrap() {
  // rawBody: Shopee and Lazada sign the exact bytes of their push bodies.
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.enableShutdownHooks();
  const { port } = loadConfig();
  await app.listen(port);
  Logger.log(`eSIM order management listening on http://localhost:${port}`, 'Bootstrap');
}
void bootstrap();
