import swagger from '@fastify/swagger';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ServerConfig } from './config.js';

export interface ReadinessChecks {
  postgres?: () => Promise<boolean>;
  redis?: () => Promise<boolean>;
}

export async function buildApp(
  config: ServerConfig,
  checks: ReadinessChecks = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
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

  return app;
}
