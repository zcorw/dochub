import type { CanonicalBlock } from './index.js';

const NOTION_MAX_TEXT_CHUNK = 1900;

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
