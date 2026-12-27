import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from './common/config';
import { BillingService } from './billing/billing.service';
import { pace } from './common/pace';

// One failed background promise must not stop the whole server.
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

async function bootstrap() {
  // rawBody is required to verify Razorpay webhook signatures byte-for-byte.
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.setGlobalPrefix('api');
  // Proxy hops in front of the API: 1 behind Caddy; 2 on Render (Render edge → web proxy → Render edge → API).
  app.getHttpAdapter().getInstance().set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  // Any request except the health check means a person or a webhook is active; background timers follow (common/pace.ts).
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/api/health') return next();
    if (pace.frozen) return res.status(503).json({ statusCode: 503, message: 'SOLLUNA is being updated. Please try again in a few minutes.' });
    pace.touch();
    next();
  });
  app.enableShutdownHooks();
  await app.listen(config.port);
  Logger.log(`SOLLUNA API listening on :${config.port}`, 'Bootstrap');
  // Free-hosting previews only: an inbound request through the public URL every 10 minutes keeps the service awake.
  const keepAlive = process.env.KEEP_ALIVE_URL;
  if (keepAlive) setInterval(() => { fetch(`${keepAlive.replace(/\/$/, '')}/api/health`).catch(() => undefined); }, 10 * 60_000).unref();

  if (config.sweepIntervalMs > 0) {
    const billing = app.get(BillingService);
    pace.every(config.sweepIntervalMs, () => billing.sweep().catch((e) => Logger.error(e, 'Sweep')));
  }
}
bootstrap();
