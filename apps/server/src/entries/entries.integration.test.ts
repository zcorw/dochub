import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { signWebSessionToken } from '../auth/jwt.js';
import { loadServerConfig } from '../config.js';
import { type DatabaseHandle, createDatabase } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { userProviderConns, users } from '../db/schema.js';
import { seedDefaultProject } from '../db/seed.js';
import { NotionApiError, type NotionClient } from '../providers/notion-client.js';
import { type RedisHandle, createRedis } from '../redis/client.js';
import { LocalDiskStorage } from '../storage/local-disk.js';
import { RetryableSyncError, processOutboxJob } from '../worker/sync-processor.js';

const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;

describe.skipIf(!DATABASE_URL || !REDIS_URL)(
  'Notion OAuth, Media Upload, Entries Idempotency & Outbox Worker (Integration)',
  () => {
    let dbHandle: DatabaseHandle;
    let redisHandle: RedisHandle;
    let app: FastifyInstance;
    let tmpUploadDir: string;
    const enqueuedJobs: string[] = [];

    const mockNotion: NotionClient = {
      exchangeOAuthCode: vi.fn(async () => ({
        accessToken: 'ntn_mock_user_secret_token',
        workspaceId: 'ws_mock_001',
        workspaceName: 'My Rokid Notion',
      })),
      searchTargets: vi.fn(async () => [
        { id: 'page_root_1', object: 'page', title: 'Rokid 每日灵感' },
      ]),
      appendBlockChildren: vi.fn(async () => ({ blockIds: ['blk_1'] })),
      createChildPage: vi.fn(async () => ({ pageId: 'page_daily_2026_12_26' })),
    };

    const config = loadServerConfig({
      LOG_LEVEL: 'silent',
      JWT_SIGNING_SECRET: 'test_jwt_secret_key_for_entries_integration_1234',
      SESSION_SECRET: 'test_session_secret_key_for_entries_integration_5678',
      TOKEN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      PORTAL_PUBLIC_URL: 'http://127.0.0.1:3100',
      API_PUBLIC_URL: 'http://127.0.0.1:4100',
      MEDIA_PUBLIC_BASE_URL: 'https://api.example.test/media',
      NOTION_OAUTH_CLIENT_ID: 'notion_cid',
      NOTION_OAUTH_CLIENT_SECRET: 'notion_csec',
    });

    beforeAll(async () => {
      if (!DATABASE_URL || !REDIS_URL) throw new Error('Missing DB/Redis env');
      tmpUploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dochub-entries-media-'));
      dbHandle = createDatabase(DATABASE_URL);
      redisHandle = createRedis(REDIS_URL);
      await runMigrations(dbHandle.pool);
      await seedDefaultProject(dbHandle.db);

      app = await buildApp(config, {
        dbHandle,
        redis: redisHandle.client,
        notionClient: mockNotion,
        storage: new LocalDiskStorage({
          uploadDir: tmpUploadDir,
          publicBaseUrl: config.MEDIA_PUBLIC_BASE_URL,
        }),
        outboxQueue: {
          enqueue: async ({ outboxJobId }) => {
            enqueuedJobs.push(outboxJobId);
          },
          close: async () => undefined,
        },
      });
    });

    afterAll(async () => {
      await app?.close();
      await redisHandle?.close();
      await dbHandle?.close();
      if (tmpUploadDir) await fs.rm(tmpUploadDir, { recursive: true, force: true });
    });

    it('runs Notion OAuth, media upload, idempotent entry append, daily_subpage caching, 429 retry, and 401 reauth', async () => {
      const suffix = Date.now().toString(36);
      const [user] = await dbHandle.db
        .insert(users)
        .values({ pocketIdSub: `sub_ent_${suffix}`, email: `ent_${suffix}@example.test` })
        .returning();
      if (!user) throw new Error('User insert failed');

      const webToken = await signWebSessionToken(
        { sub: user.id, psub: user.pocketIdSub, groups: [] },
        config.SESSION_SECRET,
      );

      // 1. Notion OAuth start & callback
      const oauthStart = await app.inject({
        method: 'GET',
        url: '/v1/providers/notion/oauth/start?returnTo=/bind',
        headers: { authorization: `Bearer ${webToken}` },
      });
      expect(oauthStart.statusCode).toBe(302);
      const state = new URL(oauthStart.headers.location ?? '').searchParams.get('state');
      expect(state).toBeTruthy();

      const oauthCb = await app.inject({
        method: 'GET',
        url: `/v1/providers/notion/oauth/callback?code=code_123&state=${state}`,
      });
      expect(oauthCb.statusCode).toBe(302);
      expect(oauthCb.headers.location).toBe('http://127.0.0.1:3100/bind?notion=connected');

      // List connections (must NOT expose raw token)
      const connsRes = await app.inject({
        method: 'GET',
        url: '/v1/providers/notion/connections',
        headers: { authorization: `Bearer ${webToken}` },
      });
      expect(connsRes.statusCode).toBe(200);
      const connsBody = connsRes.json() as {
        connections: Array<{ id: string; workspaceName: string; encryptedAccessToken?: string }>;
      };
      expect(connsBody.connections).toHaveLength(1);
      expect(connsBody.connections[0]?.encryptedAccessToken).toBeUndefined();
      const connId = connsBody.connections[0]?.id;
      expect(connId).toBeTruthy();

      // Search Notion pages
      const pagesRes = await app.inject({
        method: 'GET',
        url: `/v1/providers/notion/pages?connectionId=${connId}`,
        headers: { authorization: `Bearer ${webToken}` },
      });
      expect(pagesRes.statusCode).toBe(200);
      expect(pagesRes.json()).toMatchObject({
        items: [{ id: 'page_root_1', title: 'Rokid 每日灵感' }],
      });

      // 2. Pair a device bound to Notion with daily_subpage strategy
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/pairing/start',
        headers: { 'x-project-key': 'rokid-demo-notes' },
        payload: { deviceName: 'Rokid Photo Glass' },
      });
      const { shortCode, pollToken } = startRes.json() as {
        shortCode: string;
        pollToken: string;
      };

      const confirmRes = await app.inject({
        method: 'POST',
        url: '/v1/pairing/confirm',
        headers: { authorization: `Bearer ${webToken}` },
        payload: {
          shortCode,
          providerType: 'notion_oauth',
          providerConnId: connId,
          externalTargetId: 'page_root_1',
          externalTargetTitle: 'Rokid 每日灵感',
          writeStrategy: 'daily_subpage',
        },
      });
      expect(confirmRes.statusCode).toBe(201);

      const pollRes = await app.inject({
        method: 'POST',
        url: '/v1/pairing/poll',
        headers: { 'x-project-key': 'rokid-demo-notes' },
        payload: { pollToken },
      });
      const { accessToken } = pollRes.json() as { accessToken: string };

      // 3. Upload an image via multipart form-data
      const boundary = '----DocHubTestBoundary123';
      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const multipartBody = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="shot.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`,
        ),
        jpegBytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);

      const uploadRes = await app.inject({
        method: 'POST',
        url: '/v1/media/upload',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${accessToken}`,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: multipartBody,
      });
      expect(uploadRes.statusCode).toBe(201);
      const { assetId, publicUrl } = uploadRes.json() as {
        assetId: string;
        publicUrl: string;
      };
      expect(publicUrl.startsWith('https://api.example.test/media/')).toBe(true);

      // 4. Append entry with Idempotency-Key + replay test
      const appendRes1 = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${accessToken}`,
          'idempotency-key': `idem_${suffix}_1`,
        },
        payload: {
          title: '早间记录',
          occurredAt: '2026-12-26T08:00:00Z',
          blocks: [
            { type: 'paragraph', text: '测试第一条图文' },
            { type: 'image', assetId, caption: '实拍图' },
          ],
        },
      });
      expect(appendRes1.statusCode).toBe(202);
      const firstBody = appendRes1.json() as {
        entryId: string;
        syncStatus: string;
        outboxJobId: string;
      };
      expect(firstBody.syncStatus).toBe('queued');

      // Duplicate Idempotency-Key must replay existing entryId without enqueuing twice
      const appendReplay = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${accessToken}`,
          'idempotency-key': `idem_${suffix}_1`,
        },
        payload: {
          title: '早间记录',
          blocks: [{ type: 'paragraph', text: '测试第一条图文' }],
        },
      });
      expect(appendReplay.statusCode).toBe(200);
      expect(appendReplay.json()).toMatchObject({ entryId: firstBody.entryId });

      // 5. Process 1st outbox job -> creates daily subpage
      const job1Result = await processOutboxJob(firstBody.outboxJobId, {
        config,
        dbHandle,
        notionClient: mockNotion,
      });
      expect(job1Result).toEqual({
        status: 'completed',
        externalPageId: 'page_daily_2026_12_26',
      });
      expect(mockNotion.createChildPage).toHaveBeenCalledTimes(1);

      // 6. Append 2nd entry on same day -> reuses cached daily subpage via appendBlockChildren!
      const appendRes2 = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${accessToken}`,
          'idempotency-key': `idem_${suffix}_2`,
        },
        payload: {
          title: '午间补充',
          occurredAt: '2026-12-26T12:00:00Z',
          blocks: [{ type: 'paragraph', text: '同一天第二条' }],
        },
      });
      const secondBody = appendRes2.json() as { outboxJobId: string };
      const job2Result = await processOutboxJob(secondBody.outboxJobId, {
        config,
        dbHandle,
        notionClient: mockNotion,
      });
      expect(job2Result).toEqual({
        status: 'completed',
        externalPageId: 'page_daily_2026_12_26',
      });
      expect(mockNotion.createChildPage).toHaveBeenCalledTimes(1);
      expect(mockNotion.appendBlockChildren).toHaveBeenCalledTimes(1);

      // 7. Simulate Notion 429 rate limit -> throws RetryableSyncError
      const appendRes3 = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${accessToken}`,
          'idempotency-key': `idem_${suffix}_3`,
        },
        payload: {
          occurredAt: '2026-12-26T14:00:00Z',
          blocks: [{ type: 'paragraph', text: '触发限流重试' }],
        },
      });
      const thirdBody = appendRes3.json() as { outboxJobId: string };
      vi.mocked(mockNotion.appendBlockChildren).mockRejectedValueOnce(
        new NotionApiError('Rate limited', 429, 'rate_limited', 3),
      );
      await expect(
        processOutboxJob(thirdBody.outboxJobId, {
          config,
          dbHandle,
          notionClient: mockNotion,
        }),
      ).rejects.toBeInstanceOf(RetryableSyncError);

      // 8. Simulate Notion 401 unauthorized -> marks connection reauth_required
      vi.mocked(mockNotion.appendBlockChildren).mockRejectedValueOnce(
        new NotionApiError('Token revoked', 401, 'unauthorized'),
      );
      const authFailResult = await processOutboxJob(thirdBody.outboxJobId, {
        config,
        dbHandle,
        notionClient: mockNotion,
      });
      expect(authFailResult).toEqual({ status: 'failed', error: 'NOTION_REAUTH_REQUIRED' });

      if (connId) {
        const [connRow] = await dbHandle.db
          .select({ status: userProviderConns.status })
          .from(userProviderConns)
          .where(eq(userProviderConns.id, connId))
          .limit(1);
        expect(connRow?.status).toBe('reauth_required');
      }
    });
  },
);
