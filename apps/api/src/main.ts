import 'reflect-metadata';
import * as Sentry from '@sentry/node';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module.js';
import { DomainErrorFilter } from './common/filters/domain-error.filter.js';
import { JsonLogger } from './common/logging/json-logger.service.js';
import { createRateLimitMiddleware } from './common/security/rate-limit.js';
import { securityHeadersMiddleware } from './common/security/security-headers.js';

async function bootstrap(): Promise<void> {
  if (process.env['SENTRY_DSN']) {
    Sentry.init({
      dsn: process.env['SENTRY_DSN'],
      environment: process.env['NODE_ENV'] ?? 'development',
    });
  }

  const logger = new JsonLogger();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger, rawBody: true });
  app.useBodyParser('json', { limit: '16mb' });
  app.useBodyParser('urlencoded', { limit: '16mb', extended: true });
  // Behind Cloud Run's front end: trust N proxy hops so req.ip is the real client IP
  // (rightmost untrusted X-Forwarded-For entry; a client-forged XFF prefix is ignored).
  const trustHops = Number(process.env['TRUST_PROXY_HOPS'] ?? (process.env['NODE_ENV'] === 'production' ? 1 : 0));
  const express = app.getHttpAdapter().getInstance() as { set(k: string, v: unknown): void; disable(k: string): void };
  express.disable('x-powered-by');
  if (trustHops > 0) {
    express.set('trust proxy', trustHops);
  }
  app.use(securityHeadersMiddleware(process.env['NODE_ENV'] === 'production'));
  app.use(createRateLimitMiddleware());
  app.use(cookieParser());
  const corsOrigins = (process.env['WEB_URL'] ?? 'http://localhost:3000')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  app.enableCors({
    origin: corsOrigins.length === 1 ? corsOrigins[0] : corsOrigins,
    credentials: true,
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
  app.useGlobalFilters(new DomainErrorFilter());
  app.enableShutdownHooks();

  const port = Number(process.env['PORT'] ?? process.env['API_PORT'] ?? 4000);
  await app.listen(port, '0.0.0.0');
  logger.log(`API listening on port ${port}`, 'Bootstrap');
}

bootstrap().catch((err: unknown) => {
  process.stderr.write(
    `${JSON.stringify({ severity: 'ERROR', context: 'Bootstrap', error: String(err) })}\n`,
  );
  process.exit(1);
});
