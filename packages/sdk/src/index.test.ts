import { describe, expect, it, vi } from 'vitest';
import { DocHubClient, DocHubError } from './index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('@zcorw/dochub-sdk', () => {
  it('completes pairing.waitForConfirmation, stores tokens, and calls onTokensUpdated', async () => {
    const onTokensUpdated = vi.fn();
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ status: 'pending' }))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'confirmed',
          bindingId: 'bind_1',
          accessToken: 'acc_1',
          refreshToken: 'ref_1',
          targetTitle: '我的 Notion 日记',
        }),
      );

    const client = new DocHubClient({
      baseUrl: 'https://api.example.com/',
      projectKey: 'rokid-demo-notes',
      fetchImpl: mockFetch,
      onTokensUpdated,
    });

    const confirmed = await client.pairing.waitForConfirmation('poll_tok_123', {
      intervalMs: 1,
      timeoutMs: 5000,
    });

    expect(confirmed.targetTitle).toBe('我的 Notion 日记');
    expect(client.getTokens()).toEqual({ accessToken: 'acc_1', refreshToken: 'ref_1' });
    expect(onTokensUpdated).toHaveBeenCalledWith({ accessToken: 'acc_1', refreshToken: 'ref_1' });
  });

  it('uploads media via multipart FormData and appends entries with Idempotency-Key', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            assetId: 'ast_1',
            publicUrl: 'https://api.example.com/media/ast_1.jpg',
            mimeType: 'image/jpeg',
            sizeBytes: 4,
            sha256: 'abc',
          },
          201,
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ entryId: 'ent_1', syncStatus: 'queued' }, 202));

    const client = new DocHubClient({
      baseUrl: 'https://api.example.com',
      projectKey: 'rokid-demo-notes',
      accessToken: 'tok_abc',
      fetchImpl: mockFetch,
    });

    const media = await client.media.upload({
      file: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      mimeType: 'image/jpeg',
    });
    expect(media.assetId).toBe('ast_1');
    const [, uploadInit] = mockFetch.mock.calls[0] ?? [];
    expect(uploadInit?.body).toBeInstanceOf(FormData);

    const entry = await client.entries.append({
      title: '展台记录',
      blocks: [
        { type: 'paragraph', text: 'hello rokid' },
        { type: 'image', assetId: media.assetId },
      ],
      fields: {
        分类: '灵感',
        日期: '2026-12-27',
        标签: ['rokid'],
      },
      databaseSchema: {
        title: '灵感库',
        titleProperty: '标题',
        properties: [
          { name: '分类', type: 'select' },
          { name: '日期', type: 'date' },
          { name: '标签', type: 'multi_select' },
        ],
      },
    });
    expect(entry).toEqual({ entryId: 'ent_1', syncStatus: 'queued' });
    const [, appendInit] = mockFetch.mock.calls[1] ?? [];
    const headers = appendInit?.headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toBeTruthy();
    const sentPayload = JSON.parse(String(appendInit?.body)) as Record<string, unknown>;
    expect(sentPayload.fields).toEqual({ 分类: '灵感', 日期: '2026-12-27', 标签: ['rokid'] });
    expect(sentPayload.databaseSchema).toMatchObject({ title: '灵感库', titleProperty: '标题' });
  });

  it('automatically refreshes expired access token on 401 and retries request transparently', async () => {
    const onTokensUpdated = vi.fn();
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ code: 'INVALID_TOKEN', message: 'Expired access token' }, 401),
      )
      .mockResolvedValueOnce(jsonResponse({ accessToken: 'acc_new', refreshToken: 'ref_new' }, 200))
      .mockResolvedValueOnce(jsonResponse({ entries: [{ id: 'e1' }] }, 200));

    const client = new DocHubClient({
      baseUrl: 'https://api.example.com',
      projectKey: 'rokid-demo-notes',
      accessToken: 'acc_expired',
      refreshToken: 'ref_old',
      fetchImpl: mockFetch,
      onTokensUpdated,
    });

    const res = await client.entries.list({ limit: 5 });
    expect(res.entries).toHaveLength(1);
    expect(client.getTokens()).toEqual({ accessToken: 'acc_new', refreshToken: 'ref_new' });
    expect(onTokensUpdated).toHaveBeenCalledWith({
      accessToken: 'acc_new',
      refreshToken: 'ref_new',
    });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('surfaces DEVICE_REVOKED immediately without attempting refresh loop', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ code: 'DEVICE_REVOKED', message: 'Device revoked' }, 401),
      );

    const client = new DocHubClient({
      baseUrl: 'https://api.example.com',
      projectKey: 'rokid-demo-notes',
      accessToken: 'acc_revoked',
      refreshToken: 'ref_revoked',
      fetchImpl: mockFetch,
    });

    try {
      await client.device.me();
      expect.unreachable('Should throw DocHubError');
    } catch (err) {
      expect(err).toBeInstanceOf(DocHubError);
      expect((err as DocHubError).isDeviceRevoked).toBe(true);
      expect((err as DocHubError).status).toBe(401);
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
