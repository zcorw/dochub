import {
  type DatabaseSchemaDef,
  type EntryFields,
  type NotionBlockPayload,
  buildNotionDatabaseProperties,
  convertEntryToNotionBlocks,
  extractAssetIds,
} from '@dochub/canonical-ast';
import { eq, inArray } from 'drizzle-orm';
import type { ServerConfig } from '../config.js';
import { TokenCipher } from '../crypto/token-cipher.js';
import type { DatabaseHandle } from '../db/client.js';
import {
  deviceBindings,
  mediaAssets,
  noteEntries,
  outboxJobs,
  userProviderConns,
  users,
} from '../db/schema.js';
import {
  NotionApiError,
  type NotionClient,
  type NotionDatabaseSchemaInfo,
} from '../providers/notion-client.js';

export class RetryableSyncError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs = 5000) {
    super(message);
    this.name = 'RetryableSyncError';
    this.retryAfterMs = retryAfterMs;
  }
}

export interface SyncProcessorDeps {
  config: ServerConfig;
  dbHandle: DatabaseHandle;
  notionClient: NotionClient;
}

export interface ProcessOutboxResult {
  status: 'completed' | 'failed' | 'skipped';
  externalPageId?: string;
  error?: string;
}

interface CachedDatabaseSchema {
  titlePropertyName: string;
  properties: Record<string, string>;
  fetchedAt: string;
}

interface BindingRuntimeCache {
  dailyPages?: Record<string, string>;
  managedDatabaseId?: string;
  databaseSchemaCache?: Record<string, CachedDatabaseSchema>;
  [key: string]: unknown;
}

export async function processOutboxJob(
  outboxJobId: string,
  deps: SyncProcessorDeps,
): Promise<ProcessOutboxResult> {
  const { config, dbHandle, notionClient } = deps;
  const cipher = new TokenCipher(config.TOKEN_ENCRYPTION_KEY);

  const [job] = await dbHandle.db
    .select()
    .from(outboxJobs)
    .where(eq(outboxJobs.id, outboxJobId))
    .limit(1);

  if (!job || job.status === 'completed') {
    return { status: 'skipped' };
  }

  const [entry] = await dbHandle.db
    .select()
    .from(noteEntries)
    .where(eq(noteEntries.id, job.entryId))
    .limit(1);

  if (!entry) {
    await markPermanentFailure(dbHandle, job.id, null, 'NOTE_ENTRY_NOT_FOUND');
    return { status: 'failed', error: 'NOTE_ENTRY_NOT_FOUND' };
  }

  const [binding] = await dbHandle.db
    .select()
    .from(deviceBindings)
    .where(eq(deviceBindings.id, entry.bindingId))
    .limit(1);

  if (!binding) {
    await markPermanentFailure(dbHandle, job.id, entry.id, 'DEVICE_BINDING_NOT_FOUND');
    return { status: 'failed', error: 'DEVICE_BINDING_NOT_FOUND' };
  }

  if (binding.providerType === 'local_native') {
    await dbHandle.db
      .update(noteEntries)
      .set({ syncStatus: 'synced', syncError: null })
      .where(eq(noteEntries.id, entry.id));
    await dbHandle.db
      .update(outboxJobs)
      .set({ status: 'completed', updatedAt: new Date() })
      .where(eq(outboxJobs.id, job.id));
    return { status: 'completed' };
  }

  if (!binding.providerConnId || !binding.externalTargetId) {
    await markPermanentFailure(dbHandle, job.id, entry.id, 'MISSING_NOTION_TARGET');
    return { status: 'failed', error: 'MISSING_NOTION_TARGET' };
  }

  const [conn] = await dbHandle.db
    .select()
    .from(userProviderConns)
    .where(eq(userProviderConns.id, binding.providerConnId))
    .limit(1);

  if (!conn || conn.status !== 'active') {
    await markPermanentFailure(dbHandle, job.id, entry.id, 'NOTION_REAUTH_REQUIRED');
    return { status: 'failed', error: 'NOTION_REAUTH_REQUIRED' };
  }

  const [owner] = await dbHandle.db
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, entry.ownerUserId))
    .limit(1);

  const assetIds = extractAssetIds(entry.blocks);
  const assetUrlMap: Record<string, string> = {};
  if (assetIds.length > 0) {
    const assets = await dbHandle.db
      .select({ id: mediaAssets.id, publicUrl: mediaAssets.publicUrl })
      .from(mediaAssets)
      .where(inArray(mediaAssets.id, assetIds));
    for (const a of assets) {
      assetUrlMap[a.id] = a.publicUrl;
    }
  }

  const accessToken = cipher.decrypt(conn.encryptedAccessToken);
  const isDatabaseTarget = binding.externalTargetType === 'database';
  const isInlineDbPage =
    !isDatabaseTarget && binding.writeStrategy === 'entry_as_page' && Boolean(entry.databaseSchema);
  const includeHeader =
    !isDatabaseTarget && !isInlineDbPage && binding.writeStrategy !== 'entry_as_page';

  const notionBlocks = convertEntryToNotionBlocks({
    title: entry.title,
    occurredAt: entry.occurredAt,
    tags: entry.tags,
    blocks: entry.blocks,
    assetUrlMap,
    includeHeader,
  });

  const pageTitle =
    entry.title || `Rokid Note (${formatDateInTimezone(entry.occurredAt, owner?.timezone)})`;
  let runtimeCache: BindingRuntimeCache = { ...(binding.runtimeCache as BindingRuntimeCache) };

  const persistRuntimeCache = async (next: BindingRuntimeCache) => {
    runtimeCache = next;
    await dbHandle.db
      .update(deviceBindings)
      .set({ runtimeCache: next, updatedAt: new Date() })
      .where(eq(deviceBindings.id, binding.id));
  };

  try {
    let targetPageId = binding.externalTargetId;

    if (isDatabaseTarget) {
      // Branch A: Direct 1A/1B adaptive write to bound Notion Database
      targetPageId = await writeEntryToDatabase({
        notionClient,
        accessToken,
        databaseId: binding.externalTargetId,
        pageTitle,
        fields: entry.fields,
        notionBlocks,
        getRuntimeCache: () => runtimeCache,
        persistRuntimeCache,
      });
    } else if (isInlineDbPage && entry.databaseSchema) {
      // Branch B: Blank Notion Page + entry_as_page + databaseSchema -> auto-init inline Database
      targetPageId = await writeEntryToManagedInlineDatabase({
        notionClient,
        accessToken,
        parentPageId: binding.externalTargetId,
        databaseSchema: entry.databaseSchema,
        pageTitle,
        fields: entry.fields,
        notionBlocks,
        getRuntimeCache: () => runtimeCache,
        persistRuntimeCache,
      });
    } else if (binding.writeStrategy === 'append_to_page') {
      // Branch C1: Direct append to bound Page
      await notionClient.appendBlockChildren(accessToken, binding.externalTargetId, notionBlocks);
    } else if (binding.writeStrategy === 'entry_as_page') {
      // Branch C2: Plain child page under bound Page (no databaseSchema)
      const created = await notionClient.createChildPage({
        accessToken,
        parentId: binding.externalTargetId,
        parentType: 'page_id',
        title: pageTitle,
        children: notionBlocks,
      });
      targetPageId = created.pageId;
    } else {
      // Branch C3 (default): daily_subpage — create/reuse YYYY-MM-DD subpage under bound target
      const dateStr = formatDateInTimezone(entry.occurredAt, owner?.timezone);
      const dailyPages = { ...(runtimeCache.dailyPages ?? {}) };
      let dailyPageId = dailyPages[dateStr];

      if (!dailyPageId) {
        const created = await notionClient.createChildPage({
          accessToken,
          parentId: binding.externalTargetId,
          parentType: 'page_id',
          title: dateStr,
          children: notionBlocks,
        });
        dailyPageId = created.pageId;
        dailyPages[dateStr] = dailyPageId;
        await persistRuntimeCache({ ...runtimeCache, dailyPages });
      } else {
        await notionClient.appendBlockChildren(accessToken, dailyPageId, notionBlocks);
      }
      targetPageId = dailyPageId;
    }

    await dbHandle.db
      .update(noteEntries)
      .set({
        externalPageId: targetPageId,
        syncStatus: 'synced',
        syncError: null,
      })
      .where(eq(noteEntries.id, entry.id));

    await dbHandle.db
      .update(outboxJobs)
      .set({
        status: 'completed',
        attempts: job.attempts + 1,
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(outboxJobs.id, job.id));

    return { status: 'completed', externalPageId: targetPageId };
  } catch (err) {
    if (err instanceof NotionApiError) {
      if (err.status === 401 || err.status === 403) {
        await dbHandle.db
          .update(userProviderConns)
          .set({ status: 'reauth_required', updatedAt: new Date() })
          .where(eq(userProviderConns.id, conn.id));
        await markPermanentFailure(dbHandle, job.id, entry.id, 'NOTION_REAUTH_REQUIRED');
        return { status: 'failed', error: 'NOTION_REAUTH_REQUIRED' };
      }

      if (err.status === 404) {
        await markPermanentFailure(dbHandle, job.id, entry.id, 'NOTION_TARGET_NOT_FOUND');
        return { status: 'failed', error: 'NOTION_TARGET_NOT_FOUND' };
      }

      if (err.status === 429 || err.status >= 500) {
        const retryAfterMs =
          (err.retryAfterSeconds ?? Math.min(60, 2 ** (job.attempts + 1))) * 1000;
        await dbHandle.db
          .update(outboxJobs)
          .set({
            status: 'retry',
            attempts: job.attempts + 1,
            lastError: err.message,
            nextRetryAt: new Date(Date.now() + retryAfterMs),
            updatedAt: new Date(),
          })
          .where(eq(outboxJobs.id, job.id));
        throw new RetryableSyncError(err.message, retryAfterMs);
      }
    }

    const msg = err instanceof Error ? err.message : String(err);
    await markPermanentFailure(dbHandle, job.id, entry.id, msg);
    return { status: 'failed', error: msg };
  }
}

interface WriteToDatabaseParams {
  notionClient: NotionClient;
  accessToken: string;
  databaseId: string;
  pageTitle: string;
  fields: EntryFields;
  notionBlocks: NotionBlockPayload[];
  getRuntimeCache: () => BindingRuntimeCache;
  persistRuntimeCache: (next: BindingRuntimeCache) => Promise<void>;
}

async function writeEntryToDatabase(params: WriteToDatabaseParams): Promise<string> {
  const {
    notionClient,
    accessToken,
    databaseId,
    pageTitle,
    fields,
    notionBlocks,
    getRuntimeCache,
    persistRuntimeCache,
  } = params;

  const fetchAndCacheSchema = async (): Promise<CachedDatabaseSchema> => {
    const info: NotionDatabaseSchemaInfo = await notionClient.retrieveDatabase(
      accessToken,
      databaseId,
    );
    if (info.archived) {
      throw new NotionApiError('Target Notion database is archived', 404, 'object_not_found');
    }
    const cached: CachedDatabaseSchema = {
      titlePropertyName: info.titlePropertyName,
      properties: info.properties,
      fetchedAt: new Date().toISOString(),
    };
    const current = getRuntimeCache();
    await persistRuntimeCache({
      ...current,
      databaseSchemaCache: {
        ...(current.databaseSchemaCache ?? {}),
        [databaseId]: cached,
      },
    });
    return cached;
  };

  const existingCached = getRuntimeCache().databaseSchemaCache?.[databaseId];
  let usedCache = Boolean(existingCached);
  let schema = existingCached ?? (await fetchAndCacheSchema());

  const createRow = async (activeSchema: CachedDatabaseSchema) => {
    const properties = buildNotionDatabaseProperties({
      title: pageTitle,
      titlePropertyName: activeSchema.titlePropertyName,
      schemaProperties: activeSchema.properties,
      fields,
    });
    return notionClient.createChildPage({
      accessToken,
      parentId: databaseId,
      parentType: 'database_id',
      title: pageTitle,
      titlePropertyName: activeSchema.titlePropertyName,
      properties,
      children: notionBlocks,
    });
  };

  try {
    const created = await createRow(schema);
    return created.pageId;
  } catch (err) {
    // If cached schema drifted (e.g. user renamed/removed a column -> 400), refresh once and retry
    if (err instanceof NotionApiError && err.status === 400 && usedCache) {
      usedCache = false;
      schema = await fetchAndCacheSchema();
      const retried = await createRow(schema);
      return retried.pageId;
    }
    throw err;
  }
}

async function writeEntryToManagedInlineDatabase(params: {
  notionClient: NotionClient;
  accessToken: string;
  parentPageId: string;
  databaseSchema: DatabaseSchemaDef;
  pageTitle: string;
  fields: EntryFields;
  notionBlocks: NotionBlockPayload[];
  getRuntimeCache: () => BindingRuntimeCache;
  persistRuntimeCache: (next: BindingRuntimeCache) => Promise<void>;
}): Promise<string> {
  const {
    notionClient,
    accessToken,
    parentPageId,
    databaseSchema,
    pageTitle,
    fields,
    notionBlocks,
    getRuntimeCache,
    persistRuntimeCache,
  } = params;

  const initInlineDb = async (): Promise<string> => {
    const createdDb = await notionClient.createInlineDatabase({
      accessToken,
      parentPageId,
      title: databaseSchema.title,
      titleProperty: databaseSchema.titleProperty,
      properties: databaseSchema.properties,
    });
    const current = getRuntimeCache();
    await persistRuntimeCache({
      ...current,
      managedDatabaseId: createdDb.databaseId,
      databaseSchemaCache: {
        ...(current.databaseSchemaCache ?? {}),
        [createdDb.databaseId]: {
          titlePropertyName: createdDb.titlePropertyName,
          properties: createdDb.properties,
          fetchedAt: new Date().toISOString(),
        },
      },
    });
    return createdDb.databaseId;
  };

  let hadExistingManagedDb = Boolean(getRuntimeCache().managedDatabaseId);
  let databaseId = getRuntimeCache().managedDatabaseId ?? (await initInlineDb());

  try {
    return await writeEntryToDatabase({
      notionClient,
      accessToken,
      databaseId,
      pageTitle,
      fields,
      notionBlocks,
      getRuntimeCache,
      persistRuntimeCache,
    });
  } catch (err) {
    // If the user deleted or archived the managed inline DB, clear cache, recreate once, and write
    if (
      err instanceof NotionApiError &&
      isDatabaseDeletedOrArchivedError(err) &&
      hadExistingManagedDb
    ) {
      hadExistingManagedDb = false;
      const current = getRuntimeCache();
      const nextSchemaCache = { ...(current.databaseSchemaCache ?? {}) };
      delete nextSchemaCache[databaseId];
      await persistRuntimeCache({
        ...current,
        managedDatabaseId: undefined,
        databaseSchemaCache: nextSchemaCache,
      });

      databaseId = await initInlineDb();
      return writeEntryToDatabase({
        notionClient,
        accessToken,
        databaseId,
        pageTitle,
        fields,
        notionBlocks,
        getRuntimeCache,
        persistRuntimeCache,
      });
    }
    throw err;
  }
}

function isDatabaseDeletedOrArchivedError(err: NotionApiError): boolean {
  if (err.status === 404 || err.code === 'object_not_found') {
    return true;
  }
  return err.status === 400 && /archived|in_trash|trash/i.test(err.message);
}

async function markPermanentFailure(
  dbHandle: DatabaseHandle,
  outboxJobId: string,
  entryId: string | null,
  reason: string,
) {
  await dbHandle.db
    .update(outboxJobs)
    .set({
      status: 'failed',
      lastError: reason,
      updatedAt: new Date(),
    })
    .where(eq(outboxJobs.id, outboxJobId));

  if (entryId) {
    await dbHandle.db
      .update(noteEntries)
      .set({
        syncStatus: 'failed',
        syncError: reason,
      })
      .where(eq(noteEntries.id, entryId));
  }
}

function formatDateInTimezone(date: Date | string, timeZone?: string): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return formatter.format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}
