import { CanonicalEntryInputSchema, extractAssetIds } from '@dochub/canonical-ast';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { authenticateDeviceRequest, authenticateWebSession } from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { type DatabaseHandle, withUserContext } from '../db/client.js';
import { deviceBindings, mediaAssets, noteEntries, outboxJobs } from '../db/schema.js';
import type { OutboxQueueDispatcher } from '../worker/bullmq-worker.js';

export interface EntriesRoutesDeps {
  config: ServerConfig;
  dbHandle: DatabaseHandle;
  outboxQueue?: OutboxQueueDispatcher;
}

export async function registerEntriesRoutes(app: FastifyInstance, deps: EntriesRoutesDeps) {
  const { config, dbHandle, outboxQueue } = deps;

  app.post('/v1/entries', async (req, reply) => {
    const ctx = await authenticateDeviceRequest(req, reply, config, dbHandle);
    if (!ctx) return;

    const idempotencyHeader = req.headers['idempotency-key'];
    if (
      typeof idempotencyHeader !== 'string' ||
      idempotencyHeader.trim().length < 1 ||
      idempotencyHeader.trim().length > 128
    ) {
      return reply.code(400).send({
        code: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header (1-128 chars) is required',
      });
    }
    const idempotencyKey = idempotencyHeader.trim();

    const parsed = CanonicalEntryInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: 'INVALID_BODY',
        message: 'Invalid entry payload',
        issues: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const referencedAssetIds = extractAssetIds(input.blocks);

    const outcome = await withUserContext(
      dbHandle.pool,
      ctx.claims.sub,
      async (txDb) => {
        // Idempotent replay check
        const [existing] = await txDb
          .select({ id: noteEntries.id, syncStatus: noteEntries.syncStatus })
          .from(noteEntries)
          .where(
            and(
              eq(noteEntries.bindingId, ctx.binding.id),
              eq(noteEntries.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1);

        if (existing) {
          return {
            kind: 'replay' as const,
            entryId: existing.id,
            syncStatus: existing.syncStatus,
          };
        }

        // Verify all referenced media assets belong to the authenticated owner (via RLS)
        if (referencedAssetIds.length > 0) {
          const ownedAssets = await txDb
            .select({ id: mediaAssets.id })
            .from(mediaAssets)
            .where(inArray(mediaAssets.id, referencedAssetIds));
          if (ownedAssets.length !== referencedAssetIds.length) {
            return { kind: 'invalid_asset' as const };
          }
        }

        const isLocalNative = ctx.binding.providerType === 'local_native';
        const initialStatus = isLocalNative ? 'synced' : 'queued';

        const [entry] = await txDb
          .insert(noteEntries)
          .values({
            bindingId: ctx.binding.id,
            ownerUserId: ctx.claims.sub,
            idempotencyKey,
            title: input.title ?? null,
            blocks: input.blocks,
            tags: input.tags ?? [],
            fields: input.fields ?? {},
            databaseSchema: input.databaseSchema ?? null,
            syncStatus: initialStatus,
            occurredAt: input.occurredAt ? new Date(input.occurredAt) : new Date(),
          })
          .returning();

        if (!entry) {
          throw new Error('Failed to insert note_entries row');
        }

        let outboxJobId: string | undefined;
        if (!isLocalNative) {
          const [job] = await txDb
            .insert(outboxJobs)
            .values({
              entryId: entry.id,
              ownerUserId: ctx.claims.sub,
              providerConnId: ctx.binding.providerConnId,
              status: 'pending',
            })
            .returning({ id: outboxJobs.id });
          outboxJobId = job?.id;
        }

        await txDb
          .update(deviceBindings)
          .set({ lastUsedAt: new Date(), updatedAt: new Date() })
          .where(eq(deviceBindings.id, ctx.binding.id));

        return {
          kind: 'created' as const,
          entryId: entry.id,
          syncStatus: initialStatus as 'synced' | 'queued',
          outboxJobId,
        };
      },
      config.RLS_ROLE,
    );

    if (outcome.kind === 'invalid_asset') {
      return reply.code(400).send({
        code: 'INVALID_ASSET_REFERENCE',
        message: 'One or more referenced media assetIds do not exist or are not owned by this user',
      });
    }

    if (outcome.kind === 'replay') {
      return reply.code(200).send({
        entryId: outcome.entryId,
        syncStatus: outcome.syncStatus,
      });
    }

    if (outcome.outboxJobId && outboxQueue) {
      await outboxQueue.enqueue({
        outboxJobId: outcome.outboxJobId,
        providerConnId: ctx.binding.providerConnId,
      });
    }

    return reply.code(outcome.syncStatus === 'synced' ? 201 : 202).send({
      entryId: outcome.entryId,
      syncStatus: outcome.syncStatus,
      ...(outcome.outboxJobId ? { outboxJobId: outcome.outboxJobId } : {}),
    });
  });

  app.get('/v1/entries', async (req, reply) => {
    const query = req.query as { bindingId?: string; limit?: string };
    const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '30', 10) || 30, 1), 100);

    // Supports both Device Auth (glasses) and Web Session (PC Portal)
    const hasProjectKey = typeof req.headers['x-project-key'] === 'string';
    let ownerUserId: string;
    let filterBindingId: string | undefined = query.bindingId;

    if (hasProjectKey) {
      const ctx = await authenticateDeviceRequest(req, reply, config, dbHandle);
      if (!ctx) return;
      ownerUserId = ctx.claims.sub;
      filterBindingId = ctx.binding.id;
    } else {
      const session = await authenticateWebSession(req, reply, config);
      if (!session) return;
      ownerUserId = session.sub;
    }

    const entries = await withUserContext(
      dbHandle.pool,
      ownerUserId,
      async (txDb) => {
        const base = txDb
          .select({
            id: noteEntries.id,
            bindingId: noteEntries.bindingId,
            title: noteEntries.title,
            blocks: noteEntries.blocks,
            tags: noteEntries.tags,
            fields: noteEntries.fields,
            externalPageId: noteEntries.externalPageId,
            syncStatus: noteEntries.syncStatus,
            syncError: noteEntries.syncError,
            occurredAt: noteEntries.occurredAt,
            createdAt: noteEntries.createdAt,
          })
          .from(noteEntries);

        if (filterBindingId) {
          return base
            .where(eq(noteEntries.bindingId, filterBindingId))
            .orderBy(desc(noteEntries.createdAt))
            .limit(limit);
        }
        return base.orderBy(desc(noteEntries.createdAt)).limit(limit);
      },
      config.RLS_ROLE,
    );

    return { entries };
  });
}
