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
        { id: 'db_1a_blank', object: 'database', title: '空白数据库 1A' },
        { id: 'db_1b_struct', object: 'database', title: '结构化摘录库 1B' },
      ]),
      retrieveDatabase: vi.fn(async (_token, databaseId) => {
        if (databaseId === 'db_1a_blank') {
          return {
            databaseId,
            titlePropertyName: 'Name',
            properties: { Name: 'title' },
            archived: false,
          };
        }
        return {
          databaseId,
          titlePropertyName: '出处',
          properties: {
            出处: 'title',
            经文原文: 'rich_text',
            书卷: 'select',
            摘录日期: 'date',
            标签: 'multi_select',
          },
          archived: false,
        };
      }),
      createInlineDatabase: vi.fn(async ({ titleProperty, properties }) => {
        const titleKey = titleProperty ?? 'Name';
        const propMap: Record<string, string> = { [titleKey]: 'title' };
        for (const p of properties) {
          propMap[p.name] = p.type;
        }
        return {
          databaseId: 'db_inline_auto_1',
          titlePropertyName: titleKey,
          properties: propMap,
          archived: false,
        };
      }),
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
      vi.clearAllMocks();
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

      // Search Notion pages & databases
      const pagesRes = await app.inject({
        method: 'GET',
        url: `/v1/providers/notion/pages?connectionId=${connId}`,
        headers: { authorization: `Bearer ${webToken}` },
      });
      expect(pagesRes.statusCode).toBe(200);
      expect(pagesRes.json()).toMatchObject({
        items: expect.arrayContaining([
          { id: 'page_root_1', object: 'page', title: 'Rokid 每日灵感' },
        ]),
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
          externalTargetType: 'page',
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

    it('supports 1A blank DB, 1B structured DB (with 400 schema-drift retry), and blank page inline DB auto-init + 404 rebuild', async () => {
      vi.clearAllMocks();
      const suffix = `db_${Date.now().toString(36)}`;
      const [user] = await dbHandle.db
        .insert(users)
        .values({ pocketIdSub: `sub_${suffix}`, email: `${suffix}@example.test` })
        .returning();
      if (!user) throw new Error('User insert failed');

      const webToken = await signWebSessionToken(
        { sub: user.id, psub: user.pocketIdSub, groups: [] },
        config.SESSION_SECRET,
      );

      // Authorize Notion for this test user
      const oauthStart = await app.inject({
        method: 'GET',
        url: '/v1/providers/notion/oauth/start',
        headers: { authorization: `Bearer ${webToken}` },
      });
      const state = new URL(oauthStart.headers.location ?? '').searchParams.get('state');
      await app.inject({
        method: 'GET',
        url: `/v1/providers/notion/oauth/callback?code=code_db&state=${state}`,
      });
      const connsRes = await app.inject({
        method: 'GET',
        url: '/v1/providers/notion/connections',
        headers: { authorization: `Bearer ${webToken}` },
      });
      const connId = (connsRes.json() as { connections: Array<{ id: string }> }).connections[0]?.id;
      expect(connId).toBeTruthy();

      const pairWithTarget = async (payload: {
        deviceName: string;
        externalTargetType: 'page' | 'database';
        externalTargetId: string;
        externalTargetTitle: string;
        writeStrategy: 'entry_as_page' | 'daily_subpage' | 'append_to_page';
      }) => {
        const s = await app.inject({
          method: 'POST',
          url: '/v1/pairing/start',
          headers: { 'x-project-key': 'rokid-demo-notes' },
          payload: { deviceName: payload.deviceName },
        });
        const { shortCode, pollToken } = s.json() as { shortCode: string; pollToken: string };
        const c = await app.inject({
          method: 'POST',
          url: '/v1/pairing/confirm',
          headers: { authorization: `Bearer ${webToken}` },
          payload: {
            shortCode,
            providerType: 'notion_oauth',
            providerConnId: connId,
            ...payload,
          },
        });
        expect(c.statusCode).toBe(201);
        const p = await app.inject({
          method: 'POST',
          url: '/v1/pairing/poll',
          headers: { 'x-project-key': 'rokid-demo-notes' },
          payload: { pollToken },
        });
        return p.json() as { accessToken: string; bindingId: string };
      };

      // --- Case 1A: Blank Notion Database (only Name column) ---
      const dev1A = await pairWithTarget({
        deviceName: 'Rokid 1A',
        externalTargetType: 'database',
        externalTargetId: 'db_1a_blank',
        externalTargetTitle: '空白数据库 1A',
        writeStrategy: 'entry_as_page',
      });

      const deviceMe1A = await app.inject({
        method: 'GET',
        url: '/v1/device/me',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${dev1A.accessToken}`,
        },
      });
      expect(deviceMe1A.json()).toMatchObject({ targetType: 'database', targetId: 'db_1a_blank' });

      const entry1ARes = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${dev1A.accessToken}`,
          'idempotency-key': `idem_1a_${suffix}`,
        },
        payload: {
          title: '马太福音 6:33',
          blocks: [{ type: 'quote', text: '[33] 你们要先求他的国和他的义。' }],
          fields: { 书卷: '马太福音', 译本: '和合本' },
        },
      });
      expect(entry1ARes.statusCode).toBe(202);
      const job1A = (entry1ARes.json() as { outboxJobId: string }).outboxJobId;

      const res1A = await processOutboxJob(job1A, {
        config,
        dbHandle,
        notionClient: mockNotion,
      });
      expect(res1A.status).toBe('completed');
      const call1A = vi.mocked(mockNotion.createChildPage).mock.calls.at(-1)?.[0];
      expect(call1A?.parentType).toBe('database_id');
      expect(call1A?.parentId).toBe('db_1a_blank');
      expect(Object.keys(call1A?.properties ?? {})).toEqual(['Name']);

      // --- Case 1B: Structured Notion Database (maps matching columns, skips missing, retries on 400 drift) ---
      const dev1B = await pairWithTarget({
        deviceName: 'Rokid 1B',
        externalTargetType: 'database',
        externalTargetId: 'db_1b_struct',
        externalTargetTitle: '结构化摘录库 1B',
        writeStrategy: 'entry_as_page',
      });

      const entry1BRes = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${dev1B.accessToken}`,
          'idempotency-key': `idem_1b_1_${suffix}`,
        },
        payload: {
          title: '马太福音 6:33–34',
          blocks: [{ type: 'quote', text: '[33] 经文正文' }],
          fields: {
            书卷: '马太福音',
            经文原文: '[33] 经文正文',
            摘录日期: '2026-12-27',
            标签: ['圣经摘录', '和合本'],
            译本: '圣经（和合本）', // missing column in db_1b_struct -> skipped cleanly
          },
        },
      });
      const job1B1 = (entry1BRes.json() as { outboxJobId: string }).outboxJobId;
      const res1B1 = await processOutboxJob(job1B1, { config, dbHandle, notionClient: mockNotion });
      expect(res1B1.status).toBe('completed');
      const call1B = vi.mocked(mockNotion.createChildPage).mock.calls.at(-1)?.[0];
      expect(call1B?.properties).toMatchObject({
        出处: { title: [{ type: 'text', text: { content: '马太福音 6:33–34' } }] },
        书卷: { select: { name: '马太福音' } },
        摘录日期: { date: { start: '2026-12-27' } },
        标签: { multi_select: [{ name: '圣经摘录' }, { name: '和合本' }] },
      });
      expect(call1B?.properties?.译本).toBeUndefined();

      // Second entry on 1B hits 400 due to cached schema drift -> refreshes schema once and succeeds
      const entry1BRes2 = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${dev1B.accessToken}`,
          'idempotency-key': `idem_1b_2_${suffix}`,
        },
        payload: {
          title: '诗篇 23:1',
          blocks: [{ type: 'quote', text: '耶和华是我的牧者' }],
          fields: { 书卷: '诗篇' },
        },
      });
      const job1B2 = (entry1BRes2.json() as { outboxJobId: string }).outboxJobId;
      vi.mocked(mockNotion.createChildPage).mockRejectedValueOnce(
        new NotionApiError('Schema mismatch', 400, 'validation_error'),
      );
      const retrieveCountBefore = vi.mocked(mockNotion.retrieveDatabase).mock.calls.length;
      const res1B2 = await processOutboxJob(job1B2, { config, dbHandle, notionClient: mockNotion });
      expect(res1B2.status).toBe('completed');
      expect(vi.mocked(mockNotion.retrieveDatabase).mock.calls.length).toBe(
        retrieveCountBefore + 1,
      );

      // --- Case Branch B: Blank Notion Page + entry_as_page + databaseSchema -> auto-init inline DB ---
      const devInline = await pairWithTarget({
        deviceName: 'Rokid Blank Page Auto Inline',
        externalTargetType: 'page',
        externalTargetId: 'page_blank_scripture',
        externalTargetTitle: '我的空白摘录页',
        writeStrategy: 'entry_as_page',
      });

      const scriptureSchema = {
        title: '圣经摘录',
        titleProperty: '出处',
        properties: [
          { name: '经文原文', type: 'rich_text' as const },
          { name: '书卷', type: 'select' as const },
          { name: '译本', type: 'select' as const },
          { name: '摘录日期', type: 'date' as const },
          { name: '标签', type: 'multi_select' as const },
        ],
      };

      const inlineRes1 = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${devInline.accessToken}`,
          'idempotency-key': `idem_inline_1_${suffix}`,
        },
        payload: {
          title: '约翰福音 3:16',
          blocks: [{ type: 'quote', text: '[16] 神爱世人...' }],
          fields: { 书卷: '约翰福音', 译本: '圣经（和合本）', 摘录日期: '2026-12-27' },
          databaseSchema: scriptureSchema,
        },
      });
      const inlineJob1 = (inlineRes1.json() as { outboxJobId: string }).outboxJobId;
      const inlineOut1 = await processOutboxJob(inlineJob1, {
        config,
        dbHandle,
        notionClient: mockNotion,
      });
      expect(inlineOut1.status).toBe('completed');
      expect(mockNotion.createInlineDatabase).toHaveBeenCalledTimes(1);

      // Second write reuses cached managedDatabaseId without calling createInlineDatabase again!
      const inlineRes2 = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${devInline.accessToken}`,
          'idempotency-key': `idem_inline_2_${suffix}`,
        },
        payload: {
          title: '罗马书 8:28',
          blocks: [{ type: 'quote', text: '[28] 万事都互相效力...' }],
          fields: { 书卷: '罗马书' },
          databaseSchema: scriptureSchema,
        },
      });
      const inlineJob2 = (inlineRes2.json() as { outboxJobId: string }).outboxJobId;
      const inlineOut2 = await processOutboxJob(inlineJob2, {
        config,
        dbHandle,
        notionClient: mockNotion,
      });
      expect(inlineOut2.status).toBe('completed');
      expect(mockNotion.createInlineDatabase).toHaveBeenCalledTimes(1);

      // Third write simulates user deleted/archived the inline DB (404) -> auto recreates inline DB!
      const inlineRes3 = await app.inject({
        method: 'POST',
        url: '/v1/entries',
        headers: {
          'x-project-key': 'rokid-demo-notes',
          authorization: `Bearer ${devInline.accessToken}`,
          'idempotency-key': `idem_inline_3_${suffix}`,
        },
        payload: {
          title: '腓立比书 4:13',
          blocks: [{ type: 'quote', text: '[13] 我靠着那加给我力量的...' }],
          fields: { 书卷: '腓立比书' },
          databaseSchema: scriptureSchema,
        },
      });
      const inlineJob3 = (inlineRes3.json() as { outboxJobId: string }).outboxJobId;
      vi.mocked(mockNotion.createChildPage).mockRejectedValueOnce(
        new NotionApiError('Could not find database', 404, 'object_not_found'),
      );
      const inlineOut3 = await processOutboxJob(inlineJob3, {
        config,
        dbHandle,
        notionClient: mockNotion,
      });
      expect(inlineOut3.status).toBe('completed');
      expect(mockNotion.createInlineDatabase).toHaveBeenCalledTimes(2);
    });
  },
);
