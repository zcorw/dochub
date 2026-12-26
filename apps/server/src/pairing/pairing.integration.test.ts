import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { signWebSessionToken } from '../auth/jwt.js';
import type { OidcProvider } from '../auth/pocket-id.js';
import { loadServerConfig } from '../config.js';
import { type DatabaseHandle, createDatabase } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { users } from '../db/schema.js';
import { seedDefaultProject } from '../db/seed.js';
import { type RedisHandle, createRedis } from '../redis/client.js';

const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;

describe.skipIf(!DATABASE_URL || !REDIS_URL)(
  'Pocket ID OIDC, Short-Code Pairing & Device Bindings (Integration)',
  () => {
    let dbHandle: DatabaseHandle;
    let redisHandle: RedisHandle;
    let app: FastifyInstance;
    const config = loadServerConfig({
      LOG_LEVEL: 'silent',
      JWT_SIGNING_SECRET: 'test_jwt_secret_key_for_pairing_integration_1234',
      SESSION_SECRET: 'test_session_secret_key_for_pairing_integration_5678',
      PORTAL_PUBLIC_URL: 'http://127.0.0.1:3100',
      API_PUBLIC_URL: 'http://127.0.0.1:4100',
    });

    const mockOidc: OidcProvider = {
      async buildAuthorizationUrl({ state }) {
        return `https://id.example.test/authorize?state=${state}`;
      },
      async exchangeCodeForUser({ code }) {
        return {
          sub: `pocket_sub_${code}`,
          email: `${code}@example.test`,
          displayName: `User ${code}`,
          groups: ['rokid-users'],
        };
      },
    };

    beforeAll(async () => {
      if (!DATABASE_URL || !REDIS_URL) throw new Error('Missing DB/Redis env');
      dbHandle = createDatabase(DATABASE_URL);
      redisHandle = createRedis(REDIS_URL);
      await runMigrations(dbHandle.pool);
      await seedDefaultProject(dbHandle.db);

      app = await buildApp(config, {
        dbHandle,
        redis: redisHandle.client,
        oidcProvider: mockOidc,
      });
    });

    afterAll(async () => {
      await app?.close();
      await redisHandle?.close();
      await dbHandle?.close();
    });

    it('authenticates PC user via Pocket ID OIDC PKCE callback and syncs user record', async () => {
      const startRes = await app.inject({
        method: 'GET',
        url: '/v1/auth/pocket-id/start?returnTo=/bind',
      });
      expect(startRes.statusCode).toBe(302);
      const location = startRes.headers.location ?? '';
      const state = new URL(location).searchParams.get('state');
      expect(state).toBeTruthy();

      const suffix = Date.now().toString(36);
      const cbRes = await app.inject({
        method: 'GET',
        url: `/v1/auth/pocket-id/callback?code=alice_${suffix}&state=${state}`,
      });
      expect(cbRes.statusCode).toBe(302);
      expect(cbRes.headers.location).toBe('http://127.0.0.1:3100/bind');

      const setCookie = cbRes.headers['set-cookie'];
      const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      expect(cookieHeader).toContain('dochub_session=');

      const meRes = await app.inject({
        method: 'GET',
        url: '/v1/auth/me',
        headers: { cookie: cookieHeader ?? '' },
      });
      expect(meRes.statusCode).toBe(200);
      expect(meRes.json()).toMatchObject({
        pocketIdSub: `pocket_sub_alice_${suffix}`,
        email: `alice_${suffix}@example.test`,
        groups: ['rokid-users'],
      });
    });

    it('completes short-code pairing, supports hot-swap article update, refresh rotation, and instant revocation', async () => {
      const suffix = Date.now().toString(36);
      const [userA] = await dbHandle.db
        .insert(users)
        .values({ pocketIdSub: `sub_pair_a_${suffix}`, email: `pa_${suffix}@example.test` })
        .returning();
      const [userB] = await dbHandle.db
        .insert(users)
        .values({ pocketIdSub: `sub_pair_b_${suffix}`, email: `pb_${suffix}@example.test` })
        .returning();

      if (!userA || !userB) throw new Error('User insert failed');

      const tokenA = await signWebSessionToken(
        { sub: userA.id, psub: userA.pocketIdSub, groups: [] },
        config.SESSION_SECRET,
      );
      const tokenB = await signWebSessionToken(
        { sub: userB.id, psub: userB.pocketIdSub, groups: [] },
        config.SESSION_SECRET,
      );

      // 1. Glasses requests short code
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/pairing/start',
        headers: { 'x-project-key': 'rokid-demo-notes' },
        payload: { deviceName: 'Rokid Max #1', slotKey: 'default' },
      });
      expect(startRes.statusCode).toBe(201);
      const { shortCode, pollToken } = startRes.json() as {
        shortCode: string;
        pollToken: string;
      };

      // Security: shortCode cannot be used as pollToken
      const badPoll = await app.inject({
        method: 'POST',
        url: '/v1/pairing/poll',
        headers: { 'x-project-key': 'rokid-demo-notes' },
        payload: { pollToken: `${shortCode}00000000000000000000` },
      });
      expect(badPoll.json()).toEqual({ status: 'expired' });

      // Pending poll before PC confirmation
      const pendingPoll = await app.inject({
        method: 'POST',
        url: '/v1/pairing/poll',
        headers: { 'x-project-key': 'rokid-demo-notes' },
        payload: { pollToken },
      });
      expect(pendingPoll.json()).toEqual({ status: 'pending' });

      // 2. PC user looks up short code (case/dash insensitive)
      const lookupRes = await app.inject({
        method: 'POST',
        url: '/v1/pairing/lookup',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { shortCode: shortCode.toLowerCase().replace('-', ' ') },
      });
      expect(lookupRes.statusCode).toBe(200);
      expect(lookupRes.json()).toMatchObject({
        projectKey: 'rokid-demo-notes',
        deviceName: 'Rokid Max #1',
      });

      // 3. PC user confirms binding to a local document
      const confirmRes = await app.inject({
        method: 'POST',
        url: '/v1/pairing/confirm',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {
          shortCode,
          providerType: 'local_native',
          externalTargetTitle: '我的 Rokid 灵感本',
          writeStrategy: 'daily_subpage',
        },
      });
      expect(confirmRes.statusCode).toBe(201);
      const { bindingId } = confirmRes.json() as { bindingId: string };

      // Single-use enforcement: second confirm must fail with 404
      const replayConfirm = await app.inject({
        method: 'POST',
        url: '/v1/pairing/confirm',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { shortCode, providerType: 'local_native' },
      });
      expect(replayConfirm.statusCode).toBe(404);

      // 4. Glasses polls and receives tokens ONCE
      const confirmedPoll = await app.inject({
        method: 'POST',
        url: '/v1/pairing/poll',
        headers: { 'x-project-key': 'rokid-demo-notes' },
        payload: { pollToken },
      });
      expect(confirmedPoll.statusCode).toBe(200);
      const confirmedBody = confirmedPoll.json() as {
        status: string;
        bindingId: string;
        accessToken: string;
        refreshToken: string;
        targetTitle: string;
      };
      expect(confirmedBody.status).toBe('confirmed');
      expect(confirmedBody.bindingId).toBe(bindingId);
      expect(confirmedBody.targetTitle).toBe('我的 Rokid 灵感本');

      // Second poll after pickup must return expired (no token replay)
      const secondPoll = await app.inject({
        method: 'POST',
        url: '/v1/pairing/poll',
        headers: { 'x-project-key': 'rokid-demo-notes' },
        payload: { pollToken },
      });
      expect(secondPoll.json()).toEqual({ status: 'expired' });

      // 5. PC user hot-swaps target title without glasses re-pairing
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/v1/bindings/${bindingId}`,
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {
          externalTargetTitle: '切换后的旅行日记',
          writeStrategy: 'append_to_page',
        },
      });
      expect(patchRes.statusCode).toBe(200);

      // Existing glasses token immediately reflects new target title!
      const deviceMeRes = await app.inject({
        method: 'GET',
        url: '/v1/device/me',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${confirmedBody.accessToken}`,
        },
      });
      expect(deviceMeRes.statusCode).toBe(200);
      expect(deviceMeRes.json()).toMatchObject({
        bindingId,
        targetTitle: '切换后的旅行日记',
        writeStrategy: 'append_to_page',
      });

      // Cross-user isolation: User B cannot view/patch/delete User A's binding
      const userBList = await app.inject({
        method: 'GET',
        url: '/v1/bindings',
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(userBList.json()).toEqual({ bindings: [] });

      const userBDelete = await app.inject({
        method: 'DELETE',
        url: `/v1/bindings/${bindingId}`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(userBDelete.statusCode).toBe(404);

      // 6. Refresh token rotation
      const refreshRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { 'x-project-key': 'rokid-demo-notes' },
        payload: { refreshToken: confirmedBody.refreshToken },
      });
      expect(refreshRes.statusCode).toBe(200);
      const rotated = refreshRes.json() as { accessToken: string; refreshToken: string };
      expect(rotated.refreshToken).not.toBe(confirmedBody.refreshToken);

      // 7. Instant device revocation from PC Portal
      const delRes = await app.inject({
        method: 'DELETE',
        url: `/v1/bindings/${bindingId}`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(delRes.statusCode).toBe(200);

      // Revoked device receives 401 DEVICE_REVOKED immediately
      const revokedDeviceCall = await app.inject({
        method: 'GET',
        url: '/v1/device/me',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${rotated.accessToken}`,
        },
      });
      expect(revokedDeviceCall.statusCode).toBe(401);
      expect(revokedDeviceCall.json()).toMatchObject({ code: 'DEVICE_REVOKED' });

      const revokedRefresh = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { 'x-project-key': 'rokid-demo-notes' },
        payload: { refreshToken: rotated.refreshToken },
      });
      expect(revokedRefresh.statusCode).toBe(401);
      expect(revokedRefresh.json()).toMatchObject({ code: 'DEVICE_REVOKED' });
    });

    it('rate-limits repeated failed short code lookups with 429', async () => {
      const suffix = Date.now().toString(36);
      const [user] = await dbHandle.db
        .insert(users)
        .values({ pocketIdSub: `sub_rl_${suffix}`, email: `rl_${suffix}@example.test` })
        .returning();
      if (!user) throw new Error('User insert failed');

      const token = await signWebSessionToken(
        { sub: user.id, psub: user.pocketIdSub, groups: [] },
        config.SESSION_SECRET,
      );

      for (let i = 0; i < 5; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/pairing/lookup',
          headers: { authorization: `Bearer ${token}` },
          payload: { shortCode: 'AAA-BBB' },
        });
        expect(res.statusCode).toBe(404);
      }

      const blocked = await app.inject({
        method: 'POST',
        url: '/v1/pairing/lookup',
        headers: { authorization: `Bearer ${token}` },
        payload: { shortCode: 'AAA-BBB' },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    });
  },
);
