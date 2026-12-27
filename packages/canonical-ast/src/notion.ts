import type { CanonicalBlock, DatabasePropertyDef, EntryFieldValue, EntryFields } from './index.js';

const NOTION_MAX_TEXT_CHUNK = 1900;
const ISO_DATE_PREFIX_REGEX =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

export interface NotionRichText {
  type: 'text';
  text: { content: string };
}

export type NotionBlockPayload = Record<string, unknown>;

export function toNotionRichText(text: string): NotionRichText[] {
  if (text.length <= NOTION_MAX_TEXT_CHUNK) {
    return [{ type: 'text', text: { content: text } }];
  }
  const chunks: NotionRichText[] = [];
  for (let i = 0; i < text.length; i += NOTION_MAX_TEXT_CHUNK) {
    chunks.push({
      type: 'text',
      text: { content: text.slice(i, i + NOTION_MAX_TEXT_CHUNK) },
    });
  }
  return chunks;
}

export interface ConvertEntryToNotionOptions {
  title?: string | null;
  occurredAt?: Date | string;
  tags?: readonly string[];
  blocks: readonly CanonicalBlock[];
  assetUrlMap: Readonly<Record<string, string>>;
  includeHeader?: boolean;
}

export function convertEntryToNotionBlocks(
  options: ConvertEntryToNotionOptions,
): NotionBlockPayload[] {
  const result: NotionBlockPayload[] = [];
  const includeHeader = options.includeHeader ?? true;

  if (includeHeader) {
    const timestamp = options.occurredAt
      ? new Date(options.occurredAt).toISOString().replace('T', ' ').slice(0, 16)
      : '';
    const headerParts: string[] = [];
    if (options.title) headerParts.push(options.title);
    if (timestamp) headerParts.push(`[${timestamp} UTC]`);
    if (options.tags && options.tags.length > 0) {
      headerParts.push(options.tags.map((t) => `#${t}`).join(' '));
    }

    if (headerParts.length > 0) {
      result.push({
        object: 'block',
        type: 'heading_3',
        heading_3: {
          rich_text: toNotionRichText(headerParts.join(' · ')),
        },
      });
    }
  }

  for (const block of options.blocks) {
    switch (block.type) {
      case 'paragraph':
        result.push({
          object: 'block',
          type: 'paragraph',
          paragraph: { rich_text: toNotionRichText(block.text) },
        });
        break;
      case 'heading': {
        const key = block.level === 1 ? 'heading_1' : block.level === 3 ? 'heading_3' : 'heading_2';
        result.push({
          object: 'block',
          type: key,
          [key]: { rich_text: toNotionRichText(block.text) },
        });
        break;
      }
      case 'todo':
        result.push({
          object: 'block',
          type: 'to_do',
          to_do: {
            rich_text: toNotionRichText(block.text),
            checked: block.checked ?? false,
          },
        });
        break;
      case 'image': {
        const url = options.assetUrlMap[block.assetId];
        if (url) {
          result.push({
            object: 'block',
            type: 'image',
            image: {
              type: 'external',
              external: { url },
              ...(block.caption ? { caption: toNotionRichText(block.caption) } : {}),
            },
          });
        } else {
          result.push({
            object: 'block',
            type: 'paragraph',
            paragraph: {
              rich_text: toNotionRichText(`[Missing image asset: ${block.assetId}]`),
            },
          });
        }
        break;
      }
      case 'callout':
        result.push({
          object: 'block',
          type: 'callout',
          callout: {
            rich_text: toNotionRichText(block.text),
            ...(block.icon ? { icon: { type: 'emoji', emoji: block.icon } } : {}),
          },
        });
        break;
      case 'quote':
        result.push({
          object: 'block',
          type: 'quote',
          quote: { rich_text: toNotionRichText(block.text) },
        });
        break;
      case 'code':
        result.push({
          object: 'block',
          type: 'code',
          code: {
            rich_text: toNotionRichText(block.code),
            language: block.language || 'plain text',
          },
        });
        break;
      case 'divider':
        result.push({
          object: 'block',
          type: 'divider',
          divider: {},
        });
        break;
    }
  }

  return result;
}

export interface BuildNotionDatabasePropertiesOptions {
  title: string;
  titlePropertyName: string;
  schemaProperties: Readonly<Record<string, string>>;
  fields?: EntryFields;
}

/**
 * Maps source-agnostic entry fields onto an existing Notion Database's real property schema.
 * Any field absent from `schemaProperties` or incompatible with the column type is silently skipped
 * so blank databases (1A) and partial-schema databases degrade gracefully without 400 errors.
 */
export function buildNotionDatabaseProperties(
  options: BuildNotionDatabasePropertiesOptions,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    [options.titlePropertyName]: {
      title: toNotionRichText(options.title),
    },
  };

  if (!options.fields) {
    return properties;
  }

  for (const [fieldName, rawValue] of Object.entries(options.fields)) {
    if (fieldName === options.titlePropertyName) {
      continue;
    }
    const targetType = options.schemaProperties[fieldName];
    if (!targetType) {
      continue;
    }
    const mapped = mapFieldValueToNotionProperty(targetType, rawValue);
    if (mapped !== undefined) {
      properties[fieldName] = mapped;
    }
  }

  return properties;
}

export function buildNotionCreateDatabaseProperties(
  titleProperty: string,
  properties: readonly DatabasePropertyDef[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    [titleProperty]: { title: {} },
  };

  for (const prop of properties) {
    if (prop.name === titleProperty) {
      continue;
    }
    result[prop.name] = { [prop.type]: {} };
  }

  return result;
}

function sanitizeSelectOptionName(raw: string): string {
  // Notion forbids commas inside select / multi_select option names
  return raw.trim().replace(/,/g, ' ').replace(/\s+/g, ' ').slice(0, 100);
}

function mapFieldValueToNotionProperty(
  targetType: string,
  value: EntryFieldValue,
): Record<string, unknown> | undefined {
  switch (targetType) {
    case 'rich_text': {
      const text = Array.isArray(value) ? value.join(', ') : String(value);
      return { rich_text: toNotionRichText(text) };
    }
    case 'select': {
      if (typeof value !== 'string') return undefined;
      const name = sanitizeSelectOptionName(value);
      if (!name) return undefined;
      return { select: { name } };
    }
    case 'multi_select': {
      const rawItems = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
      const items = rawItems
        .map((item) => sanitizeSelectOptionName(item))
        .filter((name) => name.length > 0);
      if (items.length === 0) return undefined;
      const unique = Array.from(new Set(items));
      return { multi_select: unique.map((name) => ({ name })) };
    }
    case 'date': {
      if (typeof value !== 'string') return undefined;
      const trimmed = value.trim();
      if (!ISO_DATE_PREFIX_REGEX.test(trimmed)) return undefined;
      return { date: { start: trimmed } };
    }
    case 'number': {
      const num =
        typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
      if (!Number.isFinite(num)) return undefined;
      return { number: num };
    }
    case 'checkbox': {
      if (typeof value !== 'boolean') return undefined;
      return { checkbox: value };
    }
    case 'url': {
      if (typeof value !== 'string') return undefined;
      const trimmed = value.trim();
      if (!/^https?:\/\/\S+$/i.test(trimmed)) return undefined;
      return { url: trimmed };
    }
    default:
      return undefined;
  }
}
