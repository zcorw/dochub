import { buildApp } from './app.js';
import { PocketIdOidcProvider } from './auth/pocket-id.js';
import { loadServerConfig } from './config.js';
import { checkPostgresHealth, createDatabase } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { seedDefaultProject } from './db/seed.js';
import { NotionHttpClient } from './providers/notion-client.js';
import { checkRedisHealth, createRedis } from './redis/client.js';
import { createOutboxQueue, startInlineOutboxWorker } from './worker/bullmq-worker.js';

async function main() {
  const config = loadServerConfig();

  const dbHandle = config.DATABASE_URL ? createDatabase(config.DATABASE_URL) : undefined;
  const redisHandle = config.REDIS_URL ? createRedis(config.REDIS_URL) : undefined;
  const notionClient = new NotionHttpClient();

  if (dbHandle) {
    await runMigrations(dbHandle.pool);
    await seedDefaultProject(dbHandle.db);
  }

  const inlineWorker =
    (config.RUN_MODE === 'all' || config.RUN_MODE === 'worker') && config.REDIS_URL && dbHandle
      ? startInlineOutboxWorker({
          redisUrl: config.REDIS_URL,
          config,
          dbHandle,
          notionClient,
        })
      : undefined;

  if (config.RUN_MODE === 'worker') {
    const shutdownWorker = async (signal: string) => {
      console.log(JSON.stringify({ level: 'info', signal, msg: 'Shutting down worker' }));
      if (inlineWorker) await inlineWorker.close();
      if (redisHandle) await redisHandle.close();
      if (dbHandle) await dbHandle.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdownWorker('SIGINT'));
    process.on('SIGTERM', () => void shutdownWorker('SIGTERM'));
    console.log(JSON.stringify({ level: 'info', msg: 'dochub-server worker started' }));
    return;
  }

  const outboxQueue = config.REDIS_URL ? createOutboxQueue(config.REDIS_URL) : undefined;
  const oidcProvider =
    config.POCKET_ID_ISSUER_URL && config.POCKET_ID_CLIENT_ID && config.POCKET_ID_CLIENT_SECRET
      ? new PocketIdOidcProvider({
          issuerUrl: config.POCKET_ID_ISSUER_URL,
          clientId: config.POCKET_ID_CLIENT_ID,
          clientSecret: config.POCKET_ID_CLIENT_SECRET,
        })
      : undefined;

  const app = await buildApp(config, {
    checks: {
      postgres: dbHandle ? () => checkPostgresHealth(dbHandle.pool) : undefined,
      redis: redisHandle ? () => checkRedisHealth(redisHandle.client) : undefined,
    },
    dbHandle,
    redis: redisHandle?.client,
    oidcProvider,
    notionClient,
    outboxQueue,
  });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down dochub-server');
    await app.close();
    if (inlineWorker) await inlineWorker.close();
    if (outboxQueue) await outboxQueue.close();
    if (redisHandle) await redisHandle.close();
    if (dbHandle) await dbHandle.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
