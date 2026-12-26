import swagger from '@fastify/swagger';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ServerConfig } from './config.js';

export async function buildApp(config: ServerConfig): Promise<FastifyInstance> {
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

  app.get('/openapi.json', async () => {
    return app.swagger();
  });

  return app;
}
