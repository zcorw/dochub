import { describe, expect, it } from 'vitest';
import {
  CanonicalEntryInputSchema,
  buildNotionCreateDatabaseProperties,
  buildNotionDatabaseProperties,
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

  it('validates optional fields and databaseSchema cleanly', () => {
    const parsed = CanonicalEntryInputSchema.parse({
      title: '马太福音 6:33–34',
      blocks: [{ type: 'quote', text: '[33] 你们要先求他的国和他的义。' }],
      fields: {
        书卷: '马太福音',
        经文原文: '[33] 你们要先求他的国和他的义。',
        摘录日期: '2026-12-27',
        标签: ['圣经摘录', '和合本'],
        权重: 10,
        已复盘: true,
      },
      databaseSchema: {
        title: '圣经摘录',
        titleProperty: '出处',
        properties: [
          { name: '经文原文', type: 'rich_text' },
          { name: '书卷', type: 'select' },
          { name: '摘录日期', type: 'date' },
          { name: '标签', type: 'multi_select' },
        ],
      },
    });

    expect(parsed.fields?.书卷).toBe('马太福音');
    expect(parsed.databaseSchema?.titleProperty).toBe('出处');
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

  it('maps 1A blank database and 1B structured database properties adaptively', () => {
    // 1A: Blank database with only Name title column -> skips all extra fields cleanly
    const props1A = buildNotionDatabaseProperties({
      title: '马太福音 6:33',
      titlePropertyName: 'Name',
      schemaProperties: { Name: 'title' },
      fields: { 书卷: '马太福音', 摘录日期: '2026-12-27' },
    });
    expect(Object.keys(props1A)).toEqual(['Name']);

    // 1B: Structured database -> maps all 7 supported types and skips missing/incompatible fields
    const longQuote = '经'.repeat(2100);
    const props1B = buildNotionDatabaseProperties({
      title: '马太福音 6:33',
      titlePropertyName: '出处',
      schemaProperties: {
        出处: 'title',
        经文原文: 'rich_text',
        书卷: 'select',
        标签: 'multi_select',
        摘录日期: 'date',
        节数: 'number',
        已背诵: 'checkbox',
        来源链接: 'url',
      },
      fields: {
        经文原文: longQuote,
        书卷: '马太,福音',
        标签: ['圣经摘录', '和合本', '和合本'],
        摘录日期: '2026-12-27',
        节数: 2,
        已背诵: true,
        来源链接: 'https://example.com/bible',
        不存在的列: 'ignored',
      },
    });

    expect(props1B).toMatchObject({
      出处: { title: [{ type: 'text', text: { content: '马太福音 6:33' } }] },
      书卷: { select: { name: '马太 福音' } },
      标签: { multi_select: [{ name: '圣经摘录' }, { name: '和合本' }] },
      摘录日期: { date: { start: '2026-12-27' } },
      节数: { number: 2 },
      已背诵: { checkbox: true },
      来源链接: { url: 'https://example.com/bible' },
    });
    expect(((props1B.经文原文 as { rich_text: unknown[] })?.rich_text ?? []).length).toBe(2);
    expect(props1B.不存在的列).toBeUndefined();

    // Schema creation payload
    const createProps = buildNotionCreateDatabaseProperties('出处', [
      { name: '经文原文', type: 'rich_text' },
      { name: '书卷', type: 'select' },
    ]);
    expect(createProps).toEqual({
      出处: { title: {} },
      经文原文: { rich_text: {} },
      书卷: { select: {} },
    });
  });
});
