import {
  type DatabasePropertyDef,
  type NotionBlockPayload,
  buildNotionCreateDatabaseProperties,
  toNotionRichText,
} from '@dochub/canonical-ast';

const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';

export class NotionApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;

  constructor(message: string, status: number, code?: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'NotionApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface NotionOAuthTokenResponse {
  accessToken: string;
  workspaceId: string;
  workspaceName?: string;
}

export interface NotionSearchItem {
  id: string;
  object: 'page' | 'database';
  title: string;
  url?: string;
  lastEditedTime?: string;
}

export interface NotionDatabaseSchemaInfo {
  databaseId: string;
  titlePropertyName: string;
  properties: Record<string, string>;
  archived: boolean;
}

export interface NotionClient {
  exchangeOAuthCode(params: {
    code: string;
    redirectUri: string;
    clientId: string;
    clientSecret: string;
  }): Promise<NotionOAuthTokenResponse>;

  searchTargets(accessToken: string, query?: string): Promise<NotionSearchItem[]>;

  retrieveDatabase(accessToken: string, databaseId: string): Promise<NotionDatabaseSchemaInfo>;

  createInlineDatabase(params: {
    accessToken: string;
    parentPageId: string;
    title: string;
    titleProperty?: string;
    properties: readonly DatabasePropertyDef[];
  }): Promise<NotionDatabaseSchemaInfo>;

  appendBlockChildren(
    accessToken: string,
    blockId: string,
    children: NotionBlockPayload[],
  ): Promise<{ blockIds: string[] }>;

  createChildPage(params: {
    accessToken: string;
    parentId: string;
    parentType: 'page_id' | 'database_id';
    title: string;
    titlePropertyName?: string;
    properties?: Record<string, unknown>;
    children?: NotionBlockPayload[];
  }): Promise<{ pageId: string }>;
}

export class NotionHttpClient implements NotionClient {
  async exchangeOAuthCode(params: {
    code: string;
    redirectUri: string;
    clientId: string;
    clientSecret: string;
  }): Promise<NotionOAuthTokenResponse> {
    const basic = Buffer.from(`${params.clientId}:${params.clientSecret}`).toString('base64');
    const res = await fetch(`${NOTION_API_BASE}/oauth/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/json',
        'Notion-Version': NOTION_VERSION,
      },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: params.redirectUri,
      }),
    });

    if (!res.ok) {
      await throwNotionError(res);
    }

    const data = (await res.json()) as {
      access_token: string;
      workspace_id: string;
      workspace_name?: string;
    };

    return {
      accessToken: data.access_token,
      workspaceId: data.workspace_id,
      workspaceName: data.workspace_name,
    };
  }

  async searchTargets(accessToken: string, query?: string): Promise<NotionSearchItem[]> {
    const res = await fetch(`${NOTION_API_BASE}/search`, {
      method: 'POST',
      headers: notionHeaders(accessToken),
      body: JSON.stringify({
        ...(query ? { query } : {}),
        page_size: 30,
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
      }),
    });
    if (!res.ok) {
      await throwNotionError(res);
    }

    const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
    const items: NotionSearchItem[] = [];

    for (const raw of data.results ?? []) {
      const obj = raw.object;
      if (obj !== 'page' && obj !== 'database') continue;
      if (typeof raw.id !== 'string') continue;

      items.push({
        id: raw.id,
        object: obj,
        title: extractNotionTitle(raw) || 'Untitled',
        url: typeof raw.url === 'string' ? raw.url : undefined,
        lastEditedTime: typeof raw.last_edited_time === 'string' ? raw.last_edited_time : undefined,
      });
    }

    return items;
  }

  async retrieveDatabase(
    accessToken: string,
    databaseId: string,
  ): Promise<NotionDatabaseSchemaInfo> {
    const res = await fetch(`${NOTION_API_BASE}/databases/${encodeURIComponent(databaseId)}`, {
      method: 'GET',
      headers: notionHeaders(accessToken),
    });
    if (!res.ok) {
      await throwNotionError(res);
    }

    const data = (await res.json()) as {
      id?: string;
      archived?: boolean;
      in_trash?: boolean;
      properties?: Record<string, { type?: string }>;
    };

    return parseDatabaseSchemaInfo(data.id ?? databaseId, data);
  }

  async createInlineDatabase(params: {
    accessToken: string;
    parentPageId: string;
    title: string;
    titleProperty?: string;
    properties: readonly DatabasePropertyDef[];
  }): Promise<NotionDatabaseSchemaInfo> {
    const titleProp = params.titleProperty?.trim() || 'Name';
    const res = await fetch(`${NOTION_API_BASE}/databases`, {
      method: 'POST',
      headers: notionHeaders(params.accessToken),
      body: JSON.stringify({
        parent: { type: 'page_id', page_id: params.parentPageId },
        is_inline: true,
        title: toNotionRichText(params.title),
        properties: buildNotionCreateDatabaseProperties(titleProp, params.properties),
      }),
    });

    if (!res.ok) {
      await throwNotionError(res);
    }

    const data = (await res.json()) as {
      id: string;
      archived?: boolean;
      in_trash?: boolean;
      properties?: Record<string, { type?: string }>;
    };

    return parseDatabaseSchemaInfo(data.id, data, titleProp);
  }

  async appendBlockChildren(
    accessToken: string,
    blockId: string,
    children: NotionBlockPayload[],
  ): Promise<{ blockIds: string[] }> {
    const blockIds: string[] = [];
    // Notion allows max 100 children per append call
    for (let i = 0; i < children.length; i += 100) {
      const batch = children.slice(i, i + 100);
      const res = await fetch(`${NOTION_API_BASE}/blocks/${encodeURIComponent(blockId)}/children`, {
        method: 'PATCH',
        headers: notionHeaders(accessToken),
        body: JSON.stringify({ children: batch }),
      });
      if (!res.ok) {
        await throwNotionError(res);
      }
      const data = (await res.json()) as { results?: Array<{ id?: string }> };
      for (const b of data.results ?? []) {
        if (typeof b.id === 'string') blockIds.push(b.id);
      }
    }
    return { blockIds };
  }

  async createChildPage(params: {
    accessToken: string;
    parentId: string;
    parentType: 'page_id' | 'database_id';
    title: string;
    titlePropertyName?: string;
    properties?: Record<string, unknown>;
    children?: NotionBlockPayload[];
  }): Promise<{ pageId: string }> {
    const initialChildren = params.children?.slice(0, 100) ?? [];
    const remainingChildren = params.children?.slice(100) ?? [];

    const parent =
      params.parentType === 'database_id'
        ? { database_id: params.parentId }
        : { page_id: params.parentId };

    const titlePropKey = params.titlePropertyName ?? 'title';
    const properties = params.properties ?? {
      [titlePropKey]: {
        title: toNotionRichText(params.title),
      },
    };

    const res = await fetch(`${NOTION_API_BASE}/pages`, {
      method: 'POST',
      headers: notionHeaders(params.accessToken),
      body: JSON.stringify({
        parent,
        properties,
        ...(initialChildren.length > 0 ? { children: initialChildren } : {}),
      }),
    });

    if (!res.ok) {
      await throwNotionError(res);
    }

    const data = (await res.json()) as { id: string };
    if (remainingChildren.length > 0) {
      await this.appendBlockChildren(params.accessToken, data.id, remainingChildren);
    }
    return { pageId: data.id };
  }
}

function parseDatabaseSchemaInfo(
  databaseId: string,
  data: {
    archived?: boolean;
    in_trash?: boolean;
    properties?: Record<string, { type?: string }>;
  },
  fallbackTitleProp = 'Name',
): NotionDatabaseSchemaInfo {
  const properties: Record<string, string> = {};
  let titlePropertyName = fallbackTitleProp;

  for (const [name, prop] of Object.entries(data.properties ?? {})) {
    if (typeof prop?.type === 'string') {
      properties[name] = prop.type;
      if (prop.type === 'title') {
        titlePropertyName = name;
      }
    }
  }

  return {
    databaseId,
    titlePropertyName,
    properties,
    archived: Boolean(data.archived || data.in_trash),
  };
}

function notionHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'Notion-Version': NOTION_VERSION,
  };
}

async function throwNotionError(res: Response): Promise<never> {
  const retryHeader = res.headers.get('retry-after');
  const retryAfterSeconds = retryHeader ? Number.parseInt(retryHeader, 10) : undefined;
  let code: string | undefined;
  let message = `Notion API returned HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { code?: string; message?: string };
    if (body.code) code = body.code;
    if (body.message) message = body.message;
  } catch {
    // ignore non-JSON body
  }
  throw new NotionApiError(
    message,
    res.status,
    code,
    Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : undefined,
  );
}

function extractNotionTitle(raw: Record<string, unknown>): string {
  // Database title array
  if (Array.isArray(raw.title)) {
    return raw.title
      .map((t) =>
        typeof (t as { plain_text?: unknown })?.plain_text === 'string'
          ? (t as { plain_text: string }).plain_text
          : '',
      )
      .join('')
      .trim();
  }
  // Page properties title
  if (raw.properties && typeof raw.properties === 'object') {
    for (const val of Object.values(raw.properties as Record<string, unknown>)) {
      if (val && typeof val === 'object' && (val as { type?: string }).type === 'title') {
        const titleArr = (val as { title?: unknown[] }).title;
        if (Array.isArray(titleArr)) {
          return titleArr
            .map((t) =>
              typeof (t as { plain_text?: unknown })?.plain_text === 'string'
                ? (t as { plain_text: string }).plain_text
                : '',
            )
            .join('')
            .trim();
        }
      }
    }
  }
  return '';
}
