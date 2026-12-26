import { describe, expect, it } from 'vitest';
import { CanonicalEntryInputSchema, extractAssetIds } from './index.js';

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
});
