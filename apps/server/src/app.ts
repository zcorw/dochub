import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { OidcProvider } from './auth/pocket-id.js';
import { registerAuthRoutes } from './auth/routes.js';
import { registerBindingRoutes } from './bindings/routes.js';
import type { ServerConfig } from './config.js';
import type { DatabaseHandle } from './db/client.js';
import { registerEntriesRoutes } from './entries/routes.js';
import { registerMediaRoutes } from './media/routes.js';
import { registerPairingRoutes } from './pairing/routes.js';
import { type NotionClient, NotionHttpClient } from './providers/notion-client.js';
import { registerNotionRoutes } from './providers/routes.js';
import type { StorageAdapter } from './storage/adapter.js';
import { LocalDiskStorage } from './storage/local-disk.js';
import type { OutboxQueueDispatcher } from './worker/bullmq-worker.js';

export interface ReadinessChecks {
  postgres?: () => Promise<boolean>;
  redis?: () => Promise<boolean>;
}

export interface AppRuntimeDeps {
  checks?: ReadinessChecks;
  dbHandle?: DatabaseHandle;
  redis?: Redis;
  oidcProvider?: OidcProvider;
  notionClient?: NotionClient;
  storage?: StorageAdapter;
  outboxQueue?: OutboxQueueDispatcher;
}

export async function buildApp(
  config: ServerConfig,
  depsOrChecks: AppRuntimeDeps | ReadinessChecks = {},
): Promise<FastifyInstance> {
  const deps: AppRuntimeDeps = isReadinessChecks(depsOrChecks)
    ? { checks: depsOrChecks }
    : (depsOrChecks as AppRuntimeDeps);

  const checks = deps.checks ?? {};

  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
    },
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: [config.PORTAL_PUBLIC_URL],
    credentials: true,
  });
  await app.register(multipart, {
    limits: {
      files: 1,
      fileSize: 20 * 1024 * 1024,
    },
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'DocHub API',
        description: 'Multi-project Notion & local document hub API for Rokid apps/agents',
        version: config.APP_VERSION,
      },
    },
  });

  app.get('/healthz', async () => {
    return {
      status: 'ok',
      service: 'dochub-server',
      runMode: config.RUN_MODE,
      storageDriver: config.STORAGE_DRIVER,
      version: config.APP_VERSION,
      uptimeSeconds: Math.floor(process.uptime()),
    };
  });

  app.get('/readyz', async (_req, reply) => {
    const pgStatus = checks.postgres
      ? (await checks.postgres())
        ? 'ok'
        : 'error'
      : 'unconfigured';
    const redisStatus = checks.redis ? ((await checks.redis()) ? 'ok' : 'error') : 'unconfigured';

    const ready = pgStatus !== 'error' && redisStatus !== 'error';
    const payload = {
      status: ready ? 'ready' : 'not_ready',
      service: 'dochub-server',
      dependencies: {
        postgres: pgStatus,
        redis: redisStatus,
      },
    };

    return reply.code(ready ? 200 : 503).send(payload);
  });

  app.get('/openapi.json', async () => {
    return app.swagger();
  });

  if (deps.dbHandle && deps.redis) {
    const storage =
      deps.storage ??
      new LocalDiskStorage({
        uploadDir: config.LOCAL_UPLOAD_DIR,
        publicBaseUrl: config.MEDIA_PUBLIC_BASE_URL,
      });
    const notionClient = deps.notionClient ?? new NotionHttpClient();

    await registerAuthRoutes(app, {
      config,
      dbHandle: deps.dbHandle,
      redis: deps.redis,
      oidcProvider: deps.oidcProvider,
    });
    await registerPairingRoutes(app, {
      config,
      dbHandle: deps.dbHandle,
      redis: deps.redis,
    });
    await registerBindingRoutes(app, {
      config,
      dbHandle: deps.dbHandle,
    });
    await registerNotionRoutes(app, {
      config,
      dbHandle: deps.dbHandle,
      redis: deps.redis,
      notionClient,
    });
    await registerMediaRoutes(app, {
      config,
      dbHandle: deps.dbHandle,
      storage,
    });
    await registerEntriesRoutes(app, {
      config,
      dbHandle: deps.dbHandle,
      outboxQueue: deps.outboxQueue,
    });
  }

  return app;
}

function isReadinessChecks(val: AppRuntimeDeps | ReadinessChecks): val is ReadinessChecks {
  return (
    typeof (val as ReadinessChecks).postgres === 'function' ||
    typeof (val as ReadinessChecks).redis === 'function'
  );
}
