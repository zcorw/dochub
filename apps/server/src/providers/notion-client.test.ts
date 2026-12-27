import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotionHttpClient } from './notion-client.js';

describe('NotionHttpClient database methods', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('retrieves database schema and locates unique title property name', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'db_123',
          archived: false,
          properties: {
            出处: { id: 'title', type: 'title' },
            经文原文: { id: 'rt', type: 'rich_text' },
            书卷: { id: 'sel', type: 'select' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    globalThis.fetch = mockFetch;

    const client = new NotionHttpClient();
    const schema = await client.retrieveDatabase('ntn_tok', 'db_123');

    expect(schema).toEqual({
      databaseId: 'db_123',
      titlePropertyName: '出处',
      properties: {
        出处: 'title',
        经文原文: 'rich_text',
        书卷: 'select',
      },
      archived: false,
    });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.notion.com/v1/databases/db_123',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('creates an inline database inside a page with is_inline: true', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'db_inline_001',
          archived: false,
          properties: {
            出处: { type: 'title' },
            经文原文: { type: 'rich_text' },
            摘录日期: { type: 'date' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    globalThis.fetch = mockFetch;

    const client = new NotionHttpClient();
    const created = await client.createInlineDatabase({
      accessToken: 'ntn_tok',
      parentPageId: 'page_blank_1',
      title: '圣经摘录',
      titleProperty: '出处',
      properties: [
        { name: '经文原文', type: 'rich_text' },
        { name: '摘录日期', type: 'date' },
      ],
    });

    expect(created.databaseId).toBe('db_inline_001');
    expect(created.titlePropertyName).toBe('出处');
    const [, init] = mockFetch.mock.calls[0] ?? [];
    const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(sentBody).toMatchObject({
      parent: { type: 'page_id', page_id: 'page_blank_1' },
      is_inline: true,
      properties: {
        出处: { title: {} },
        经文原文: { rich_text: {} },
        摘录日期: { date: {} },
      },
    });
  });

  it('creates a database child page with dynamic properties payload', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: 'page_row_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    globalThis.fetch = mockFetch;

    const client = new NotionHttpClient();
    const res = await client.createChildPage({
      accessToken: 'ntn_tok',
      parentId: 'db_123',
      parentType: 'database_id',
      title: '马太福音 6:33',
      titlePropertyName: '出处',
      properties: {
        出处: { title: [{ type: 'text', text: { content: '马太福音 6:33' } }] },
        书卷: { select: { name: '马太福音' } },
      },
      children: [{ object: 'block', type: 'quote', quote: { rich_text: [] } }],
    });

    expect(res.pageId).toBe('page_row_1');
    const [, init] = mockFetch.mock.calls[0] ?? [];
    const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(sentBody).toMatchObject({
      parent: { database_id: 'db_123' },
      properties: {
        出处: { title: [{ type: 'text', text: { content: '马太福音 6:33' } }] },
        书卷: { select: { name: '马太福音' } },
      },
    });
  });
});
