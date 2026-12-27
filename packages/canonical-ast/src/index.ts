import { z } from 'zod';

export const WriteStrategySchema = z.enum(['append_to_page', 'daily_subpage', 'entry_as_page']);
export type WriteStrategy = z.infer<typeof WriteStrategySchema>;

export const ProviderTypeSchema = z.enum(['notion_oauth', 'local_native']);
export type ProviderType = z.infer<typeof ProviderTypeSchema>;

export const ExternalTargetTypeSchema = z.enum(['page', 'database']);
export type ExternalTargetType = z.infer<typeof ExternalTargetTypeSchema>;

export const DatabasePropertyTypeSchema = z.enum([
  'rich_text',
  'select',
  'multi_select',
  'date',
  'number',
  'checkbox',
  'url',
]);
export type DatabasePropertyType = z.infer<typeof DatabasePropertyTypeSchema>;

export const DatabasePropertyDefSchema = z.object({
  name: z.string().trim().min(1).max(100),
  type: DatabasePropertyTypeSchema,
});
export type DatabasePropertyDef = z.infer<typeof DatabasePropertyDefSchema>;

export const DatabaseSchemaDefSchema = z.object({
  title: z.string().trim().min(1).max(200),
  titleProperty: z.string().trim().min(1).max(100).optional(),
  properties: z.array(DatabasePropertyDefSchema).max(30),
});
export type DatabaseSchemaDef = z.infer<typeof DatabaseSchemaDefSchema>;

export const EntryFieldValueSchema = z.union([
  z.string().max(10_000),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().trim().min(1).max(100)).max(30),
]);
export type EntryFieldValue = z.infer<typeof EntryFieldValueSchema>;

export const EntryFieldsSchema = z
  .record(z.string().trim().min(1).max(100), EntryFieldValueSchema)
  .refine((obj) => Object.keys(obj).length <= 30, {
    message: 'fields cannot contain more than 30 keys',
  });
export type EntryFields = z.infer<typeof EntryFieldsSchema>;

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
  fields: EntryFieldsSchema.optional(),
  databaseSchema: DatabaseSchemaDefSchema.optional(),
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
  type BuildNotionDatabasePropertiesOptions,
  type ConvertEntryToNotionOptions,
  type NotionBlockPayload,
  type NotionRichText,
  buildNotionCreateDatabaseProperties,
  buildNotionDatabaseProperties,
  convertEntryToNotionBlocks,
  toNotionRichText,
} from './notion.js';
