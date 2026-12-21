import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import express from 'express';
import { ensureDataLayout, isLocalOrigin, loadRootEnv, resolveApiPort, resolveDataDir } from '@osmium/config';
import { AppModule } from './app.module';
import { APP_VERSION, type RuntimeConfig } from './runtime/runtime.config';

async function bootstrap(): Promise<void> {
  loadRootEnv(process.cwd());
  const dataDir = resolveDataDir(process.env);
  const layout = ensureDataLayout(dataDir);
  const port = resolveApiPort(process.env);

  const runtime: RuntimeConfig = {
    dataDir,
    backupDir: layout.databaseBackups,
    layout,
    appVersion: APP_VERSION,
    env: process.env,
    schedulerDisabled: process.env.OSMIUM_DISABLE_SCHEDULER === '1' || process.env.OSMIUM_DISABLE_SCHEDULER === 'true',
    startedAt: Date.now(),
  };

  const app = await NestFactory.create(AppModule.forRoot(runtime), {
    bodyParser: false,
    logger: ['error', 'warn', 'log'],
  });

  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ extended: true, limit: '15mb' }));

  app.enableCors({
    origin(origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) {
      // Allow non-browser local callers (curl, Electron main, tests) and localhost origins only.
      if (!origin || isLocalOrigin(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error(`Origin '${origin}' is not allowed by OSMIUM CORS policy.`), false);
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
  });

  app.enableShutdownHooks();

  await app.listen(port, '127.0.0.1');
  const logger = new Logger('Bootstrap');
  logger.log(`OSMIUM API listening on http://127.0.0.1:${port} (dataDir: ${dataDir})`);
}

bootstrap().catch((error) => {
  console.error('Failed to start OSMIUM API:', error);
  process.exit(1);
});
