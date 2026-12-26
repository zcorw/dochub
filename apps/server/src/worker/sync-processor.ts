import { convertEntryToNotionBlocks, extractAssetIds } from '@dochub/canonical-ast';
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
import { NotionApiError, type NotionClient } from '../providers/notion-client.js';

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
  const notionBlocks = convertEntryToNotionBlocks({
    title: entry.title,
    occurredAt: entry.occurredAt,
    tags: entry.tags,
    blocks: entry.blocks,
    assetUrlMap,
    includeHeader: binding.writeStrategy !== 'entry_as_page',
  });

  try {
    let targetPageId = binding.externalTargetId;

    if (binding.writeStrategy === 'append_to_page') {
      await notionClient.appendBlockChildren(accessToken, binding.externalTargetId, notionBlocks);
    } else if (binding.writeStrategy === 'entry_as_page') {
      const pageTitle =
        entry.title || `Rokid Note (${formatDateInTimezone(entry.occurredAt, owner?.timezone)})`;
      const created = await notionClient.createChildPage({
        accessToken,
        parentId: binding.externalTargetId,
        parentType: 'page_id',
        title: pageTitle,
        children: notionBlocks,
      });
      targetPageId = created.pageId;
    } else {
      // Default: daily_subpage — create/reuse YYYY-MM-DD subpage under bound target
      const dateStr = formatDateInTimezone(entry.occurredAt, owner?.timezone);
      const cache = (binding.runtimeCache ?? {}) as { dailyPages?: Record<string, string> };
      const dailyPages = { ...(cache.dailyPages ?? {}) };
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
        await dbHandle.db
          .update(deviceBindings)
          .set({
            runtimeCache: { ...cache, dailyPages },
            updatedAt: new Date(),
          })
          .where(eq(deviceBindings.id, binding.id));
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
