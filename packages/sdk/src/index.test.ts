import { describe, expect, it, vi } from 'vitest';
import { DocHubClient, DocHubError } from './index.js';

describe('@dochub/sdk', () => {
  it('sends project key and bearer token with auto-generated Idempotency-Key', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ entryId: 'ent_1', syncStatus: 'queued' }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const client = new DocHubClient({
      baseUrl: 'https://api.example.com/',
      projectKey: 'proj_rokid_notes',
      accessToken: 'tok_abc',
      fetchImpl: mockFetch,
    });

    const res = await client.entries.append({
      blocks: [{ type: 'paragraph', text: 'hello rokid' }],
    });

    expect(res).toEqual({ entryId: 'ent_1', syncStatus: 'queued' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe('https://api.example.com/v1/entries');
    const headers = init?.headers as Record<string, string>;
    expect(headers['X-Project-Key']).toBe('proj_rokid_notes');
    expect(headers.Authorization).toBe('Bearer tok_abc');
    expect(headers['Idempotency-Key']).toBeTruthy();
  });

  it('throws typed DocHubError on non-2xx responses', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ code: 'DEVICE_REVOKED', message: 'Device revoked' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const client = new DocHubClient({
      baseUrl: 'https://api.example.com',
      projectKey: 'proj_test',
      fetchImpl: mockFetch,
    });

    await expect(client.health()).rejects.toMatchObject({
      name: 'DocHubError',
      status: 401,
      code: 'DEVICE_REVOKED',
    });
    await expect(client.health()).rejects.toBeInstanceOf(DocHubError);
  });
});
