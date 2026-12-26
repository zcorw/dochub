import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadServerConfig } from '../config.js';
import { TokenCipher } from '../crypto/token-cipher.js';
import { type RedisHandle, checkRedisHealth, createRedis } from '../redis/client.js';
import {
  type DatabaseHandle,
  checkPostgresHealth,
  createDatabase,
  withUserContext,
} from './client.js';
import { runMigrations } from './migrate.js';
import { mediaAssets, userProviderConns, users } from './schema.js';
import { seedDefaultProject } from './seed.js';

const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;

describe.skipIf(!DATABASE_URL)('PostgreSQL migrations, RLS isolation, and /readyz', () => {
  let dbHandle: DatabaseHandle;
  let redisHandle: RedisHandle | undefined;
  let userAId: string;
  let userBId: string;

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL is required');
    }
    dbHandle = createDatabase(DATABASE_URL);
    await runMigrations(dbHandle.pool);
    // Re-running migrations must be idempotent
    const secondRun = await runMigrations(dbHandle.pool);
    expect(secondRun).toEqual([]);

    if (REDIS_URL) {
      redisHandle = createRedis(REDIS_URL);
    }

    const suffix = Date.now().toString(36);
    const [uA] = await dbHandle.db
      .insert(users)
      .values({ pocketIdSub: `sub_a_${suffix}`, email: `a_${suffix}@example.com` })
      .returning();
    const [uB] = await dbHandle.db
      .insert(users)
      .values({ pocketIdSub: `sub_b_${suffix}`, email: `b_${suffix}@example.com` })
      .returning();

    if (!uA || !uB) {
      throw new Error('Failed to create test users');
    }
    userAId = uA.id;
    userBId = uB.id;
  });

  afterAll(async () => {
    if (redisHandle) await redisHandle.close();
    if (dbHandle) await dbHandle.close();
  });

  it('isolates user-owned rows across users via PostgreSQL RLS', async () => {
    const cipher = new TokenCipher(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    );
    const wsSuffix = Date.now().toString(36);

    await withUserContext(dbHandle.pool, userAId, async (txDb) => {
      await txDb.insert(userProviderConns).values({
        ownerUserId: userAId,
        providerType: 'notion_oauth',
        externalWorkspaceId: `ws_a_${wsSuffix}`,
        externalWorkspaceName: 'Alice Workspace',
        encryptedAccessToken: cipher.encrypt('ntn_alice_secret'),
      });
      await txDb.insert(mediaAssets).values({
        ownerUserId: userAId,
        sha256: `sha_a_${wsSuffix}`,
        storageDriver: 'local',
        storageKey: `a_${wsSuffix}.jpg`,
        publicUrl: `https://api.example.com/media/a_${wsSuffix}.jpg`,
        mimeType: 'image/jpeg',
        sizeBytes: 1024,
      });
    });

    // User A sees their own rows
    const aliceRows = await withUserContext(dbHandle.pool, userAId, async (txDb) => {
      return txDb.select().from(userProviderConns);
    });
    expect(aliceRows.length).toBeGreaterThanOrEqual(1);
    expect(aliceRows.every((r) => r.ownerUserId === userAId)).toBe(true);

    // User B sees ZERO of User A's rows
    const bobRows = await withUserContext(dbHandle.pool, userBId, async (txDb) => {
      return txDb.select().from(userProviderConns);
    });
    expect(bobRows).toEqual([]);

    const bobAssets = await withUserContext(dbHandle.pool, userBId, async (txDb) => {
      return txDb.select().from(mediaAssets);
    });
    expect(bobAssets).toEqual([]);

    // User B cannot forge an INSERT claiming ownerUserId = User A
    await expect(
      withUserContext(dbHandle.pool, userBId, async (txDb) => {
        await txDb.insert(mediaAssets).values({
          ownerUserId: userAId,
          sha256: `forged_${wsSuffix}`,
          storageDriver: 'local',
          storageKey: `forged_${wsSuffix}.jpg`,
          publicUrl: `https://api.example.com/media/forged_${wsSuffix}.jpg`,
          mimeType: 'image/jpeg',
          sizeBytes: 100,
        });
      }),
    ).rejects.toThrow(/row-level security/i);
  });

  it('seeds default project idempotently', async () => {
    const first = await seedDefaultProject(dbHandle.db);
    const second = await seedDefaultProject(dbHandle.db);
    expect(first.projectKey).toBe('rokid-demo-notes');
    expect(second.created).toBe(false);
  });

  it('reports /readyz ok against live PostgreSQL and Redis', async () => {
    const config = loadServerConfig({ LOG_LEVEL: 'silent' });
    const app = await buildApp(config, {
      postgres: () => checkPostgresHealth(dbHandle.pool),
      redis: redisHandle ? () => checkRedisHealth(redisHandle.client) : undefined,
    });

    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'ready',
      dependencies: {
        postgres: 'ok',
        redis: redisHandle ? 'ok' : 'unconfigured',
      },
    });
    await app.close();
  });
});
