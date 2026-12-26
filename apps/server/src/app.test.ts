import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { loadServerConfig } from './config.js';

describe('@dochub/server', () => {
  it('responds ok on GET /healthz with runtime metadata', async () => {
    const config = loadServerConfig({
      LOG_LEVEL: 'silent',
      RUN_MODE: 'all',
      STORAGE_DRIVER: 'local',
      APP_VERSION: '0.1.0-test',
    });
    const app = await buildApp(config);

    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'ok',
      service: 'dochub-server',
      runMode: 'all',
      storageDriver: 'local',
      version: '0.1.0-test',
    });

    await app.close();
  });

  it('serves OpenAPI 3.1 document at GET /openapi.json', async () => {
    const config = loadServerConfig({ LOG_LEVEL: 'silent' });
    const app = await buildApp(config);

    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { openapi: string; info: { title: string } };
    expect(body.openapi).toBe('3.1.0');
    expect(body.info.title).toBe('DocHub API');

    await app.close();
  });
});
