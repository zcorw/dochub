import { z } from 'zod';

export const WriteStrategySchema = z.enum(['append_to_page', 'daily_subpage', 'entry_as_page']);
export type WriteStrategy = z.infer<typeof WriteStrategySchema>;

export const ProviderTypeSchema = z.enum(['notion_oauth', 'local_native']);
export type ProviderType = z.infer<typeof ProviderTypeSchema>;

export const ParagraphBlockSchema = z.object({
  type: z.literal('paragraph'),
  text: z.string().min(1),
});

export const HeadingBlockSchema = z.object({
  type: z.literal('heading'),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
  text: z.string().min(1),
});

export const TodoBlockSchema = z.object({
  type: z.literal('todo'),
  text: z.string().min(1),
  checked: z.boolean().default(false),
});

export const ImageBlockSchema = z.object({
  type: z.literal('image'),
  assetId: z.string().min(1),
  caption: z.string().optional(),
});

export const CalloutBlockSchema = z.object({
  type: z.literal('callout'),
  text: z.string().min(1),
  icon: z.string().optional(),
});

export const QuoteBlockSchema = z.object({
  type: z.literal('quote'),
  text: z.string().min(1),
});

export const CodeBlockSchema = z.object({
  type: z.literal('code'),
  code: z.string(),
  language: z.string().default('plain text'),
});

export const DividerBlockSchema = z.object({
  type: z.literal('divider'),
});

export const CanonicalBlockSchema = z.discriminatedUnion('type', [
  ParagraphBlockSchema,
  HeadingBlockSchema,
  TodoBlockSchema,
  ImageBlockSchema,
  CalloutBlockSchema,
  QuoteBlockSchema,
  CodeBlockSchema,
  DividerBlockSchema,
]);
export type CanonicalBlock = z.infer<typeof CanonicalBlockSchema>;

export const CanonicalEntryInputSchema = z.object({
  title: z.string().max(200).optional(),
  occurredAt: z.string().datetime().optional(),
  tags: z.array(z.string().min(1).max(50)).max(20).optional(),
  slotKey: z.string().min(1).max(64).default('default'),
  blocks: z.array(CanonicalBlockSchema).min(1).max(100),
});
export type CanonicalEntryInput = z.infer<typeof CanonicalEntryInputSchema>;

export function extractAssetIds(blocks: readonly CanonicalBlock[]): string[] {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (block.type === 'image') {
      ids.add(block.assetId);
    }
  }
  return Array.from(ids);
}

export {
  type ConvertEntryToNotionOptions,
  type NotionBlockPayload,
  type NotionRichText,
  convertEntryToNotionBlocks,
  toNotionRichText,
} from './notion.js';
