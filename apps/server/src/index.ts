import { buildApp } from './app.js';
import { PocketIdOidcProvider } from './auth/pocket-id.js';
import { loadServerConfig } from './config.js';
import { checkPostgresHealth, createDatabase } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { checkRedisHealth, createRedis } from './redis/client.js';

async function main() {
  const config = loadServerConfig();

  const dbHandle = config.DATABASE_URL ? createDatabase(config.DATABASE_URL) : undefined;
  const redisHandle = config.REDIS_URL ? createRedis(config.REDIS_URL) : undefined;

  if (dbHandle) {
    await runMigrations(dbHandle.pool);
  }

  if (config.RUN_MODE === 'worker') {
    console.log(
      JSON.stringify({
        level: 'info',
        msg: 'dochub-server started in standalone worker mode (no worker queues registered yet)',
        runMode: config.RUN_MODE,
      }),
    );
    return;
  }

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
  });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down dochub-server');
    await app.close();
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
