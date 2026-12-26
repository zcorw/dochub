import { buildApp } from './app.js';
import { loadServerConfig } from './config.js';

async function main() {
  const config = loadServerConfig();

  if (config.RUN_MODE === 'worker') {
    // Dedicated worker mode reserved for future horizontal scaling (Issue #4)
    console.log(
      JSON.stringify({
        level: 'info',
        msg: 'dochub-server started in standalone worker mode (no worker queues registered yet)',
        runMode: config.RUN_MODE,
      }),
    );
    return;
  }

  const app = await buildApp(config);

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down dochub-server');
    await app.close();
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
