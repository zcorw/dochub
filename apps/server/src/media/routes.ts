import type { FastifyInstance } from 'fastify';
import { authenticateDeviceRequest } from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { type DatabaseHandle, withUserContext } from '../db/client.js';
import { mediaAssets } from '../db/schema.js';
import type { StorageAdapter } from '../storage/adapter.js';
import { MediaTooLargeError, UnsupportedMediaTypeError } from '../storage/local-disk.js';

export interface MediaRoutesDeps {
  config: ServerConfig;
  dbHandle: DatabaseHandle;
  storage: StorageAdapter;
}

export async function registerMediaRoutes(app: FastifyInstance, deps: MediaRoutesDeps) {
  const { config, dbHandle, storage } = deps;

  app.post('/v1/media/upload', async (req, reply) => {
    const ctx = await authenticateDeviceRequest(req, reply, config, dbHandle);
    if (!ctx) return;

    const part = await req.file();
    if (!part) {
      return reply.code(400).send({
        code: 'MISSING_FILE',
        message: 'Multipart form field with a media file is required',
      });
    }

    try {
      const stored = await storage.saveStream({
        stream: part.file,
        mimeType: part.mimetype,
      });

      const asset = await withUserContext(
        dbHandle.pool,
        ctx.claims.sub,
        async (txDb) => {
          const [inserted] = await txDb
            .insert(mediaAssets)
            .values({
              ownerUserId: ctx.claims.sub,
              sha256: stored.sha256,
              storageDriver: stored.storageDriver,
              storageKey: stored.storageKey,
              publicUrl: stored.publicUrl,
              mimeType: stored.mimeType,
              sizeBytes: stored.sizeBytes,
            })
            .returning();
          return inserted;
        },
        config.RLS_ROLE,
      );

      if (!asset) {
        return reply.code(500).send({
          code: 'MEDIA_SAVE_FAILED',
          message: 'Failed to record uploaded media asset',
        });
      }

      return reply.code(201).send({
        assetId: asset.id,
        publicUrl: asset.publicUrl,
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        sha256: asset.sha256,
      });
    } catch (err) {
      if (err instanceof UnsupportedMediaTypeError) {
        return reply.code(415).send({ code: 'UNSUPPORTED_MEDIA_TYPE', message: err.message });
      }
      if (err instanceof MediaTooLargeError) {
        return reply.code(413).send({ code: 'PAYLOAD_TOO_LARGE', message: err.message });
      }
      throw err;
    }
  });
}
