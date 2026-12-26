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

  it('reports 200 on GET /readyz when dependencies are healthy and 503 when degraded', async () => {
    const config = loadServerConfig({ LOG_LEVEL: 'silent' });

    const healthyApp = await buildApp(config, {
      postgres: async () => true,
      redis: async () => true,
    });
    const okRes = await healthyApp.inject({ method: 'GET', url: '/readyz' });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toEqual({
      status: 'ready',
      service: 'dochub-server',
      dependencies: { postgres: 'ok', redis: 'ok' },
    });
    await healthyApp.close();

    const degradedApp = await buildApp(config, {
      postgres: async () => false,
      redis: async () => true,
    });
    const badRes = await degradedApp.inject({ method: 'GET', url: '/readyz' });
    expect(badRes.statusCode).toBe(503);
    expect(badRes.json()).toEqual({
      status: 'not_ready',
      service: 'dochub-server',
      dependencies: { postgres: 'error', redis: 'ok' },
    });
    await degradedApp.close();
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
