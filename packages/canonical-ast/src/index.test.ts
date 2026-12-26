import { describe, expect, it } from 'vitest';
import {
  CanonicalEntryInputSchema,
  convertEntryToNotionBlocks,
  extractAssetIds,
  toNotionRichText,
} from './index.js';

describe('@dochub/canonical-ast', () => {
  it('validates a mixed text and image entry and extracts unique asset IDs', () => {
    const parsed = CanonicalEntryInputSchema.parse({
      title: '展台灵感记录',
      tags: ['rokid', 'idea'],
      blocks: [
        { type: 'paragraph', text: '波导镜片方案很轻。' },
        { type: 'image', assetId: 'ast_01', caption: '现场拍照' },
        { type: 'image', assetId: 'ast_01' },
        { type: 'todo', text: '跟进供应商' },
      ],
    });

    expect(parsed.slotKey).toBe('default');
    expect(parsed.blocks).toHaveLength(4);
    expect(extractAssetIds(parsed.blocks)).toEqual(['ast_01']);
  });

  it('rejects empty block lists', () => {
    const result = CanonicalEntryInputSchema.safeParse({ blocks: [] });
    expect(result.success).toBe(false);
  });

  it('converts canonical blocks to Notion payloads and chunks text over 1900 chars', () => {
    const longText = 'A'.repeat(4000);
    expect(toNotionRichText(longText)).toHaveLength(3);

    const blocks = convertEntryToNotionBlocks({
      title: '测试笔记',
      occurredAt: '2026-12-26T10:00:00Z',
      tags: ['rokid'],
      blocks: [
        { type: 'paragraph', text: '正文内容' },
        { type: 'image', assetId: 'ast_1', caption: '图1' },
        { type: 'todo', text: '待办项', checked: true },
      ],
      assetUrlMap: { ast_1: 'https://api.example.com/media/ast_1.jpg' },
    });

    expect(blocks).toHaveLength(4);
    expect(blocks[0]?.type).toBe('heading_3');
    expect(blocks[2]).toMatchObject({
      type: 'image',
      image: {
        type: 'external',
        external: { url: 'https://api.example.com/media/ast_1.jpg' },
      },
    });
    expect(blocks[3]).toMatchObject({
      type: 'to_do',
      to_do: { checked: true },
    });
  });
});
