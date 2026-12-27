import {
  ExternalTargetTypeSchema,
  ProviderTypeSchema,
  WriteStrategySchema,
} from '@dochub/canonical-ast';
import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateWebSession } from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { generateOpaqueToken, sha256Hex } from '../crypto/token-cipher.js';
import { type DatabaseHandle, withUserContext } from '../db/client.js';
import { deviceBindings, projects, slotDefs, userProviderConns } from '../db/schema.js';

const UpdateBindingSchema = z.object({
  deviceName: z.string().trim().min(1).max(100).optional(),
  providerType: ProviderTypeSchema.optional(),
  providerConnId: z.string().uuid().nullable().optional(),
  externalTargetType: ExternalTargetTypeSchema.optional(),
  externalTargetId: z.string().min(1).max(200).nullable().optional(),
  externalTargetTitle: z.string().min(1).max(200).optional(),
  writeStrategy: WriteStrategySchema.optional(),
});

const CreateProjectSchema = z.object({
  projectKey: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{2,62}$/, 'projectKey must be lowercase alphanumeric and dashes'),
  name: z.string().trim().min(1).max(100),
  defaultStrategy: WriteStrategySchema.default('daily_subpage'),
});

const UUID_PARAM_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BindingsRoutesDeps {
  config: ServerConfig;
  dbHandle: DatabaseHandle;
}

export async function registerBindingRoutes(app: FastifyInstance, deps: BindingsRoutesDeps) {
  const { config, dbHandle } = deps;

  app.get('/v1/bindings', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const rows = await withUserContext(
      dbHandle.pool,
      session.sub,
      async (txDb) => {
        return txDb
          .select({
            id: deviceBindings.id,
            deviceName: deviceBindings.deviceName,
            providerType: deviceBindings.providerType,
            providerConnId: deviceBindings.providerConnId,
            writeStrategy: deviceBindings.writeStrategy,
            externalTargetType: deviceBindings.externalTargetType,
            externalTargetId: deviceBindings.externalTargetId,
            externalTargetTitle: deviceBindings.externalTargetTitle,
            revokedAt: deviceBindings.revokedAt,
            lastUsedAt: deviceBindings.lastUsedAt,
            createdAt: deviceBindings.createdAt,
            projectKey: projects.projectKey,
            projectName: projects.name,
            slotKey: slotDefs.slotKey,
            slotDisplayName: slotDefs.displayName,
          })
          .from(deviceBindings)
          .innerJoin(projects, eq(deviceBindings.projectId, projects.id))
          .innerJoin(slotDefs, eq(deviceBindings.slotDefId, slotDefs.id))
          .orderBy(desc(deviceBindings.createdAt));
      },
      config.RLS_ROLE,
    );

    return { bindings: rows };
  });

  app.patch('/v1/bindings/:id', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const { id } = req.params as { id: string };
    if (!UUID_PARAM_REGEX.test(id)) {
      return reply.code(400).send({ code: 'INVALID_ID', message: 'Invalid binding id' });
    }

    const parsed = UpdateBindingSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: 'INVALID_BODY',
        message: 'Invalid binding update payload',
        issues: parsed.error.issues,
      });
    }

    const data = parsed.data;

    const updated = await withUserContext(
      dbHandle.pool,
      session.sub,
      async (txDb) => {
        const [existing] = await txDb
          .select()
          .from(deviceBindings)
          .where(eq(deviceBindings.id, id))
          .limit(1);

        if (!existing || existing.revokedAt !== null) {
          return null;
        }

        const nextProviderType = data.providerType ?? existing.providerType;
        const nextProviderConnId =
          nextProviderType === 'local_native'
            ? null
            : data.providerConnId !== undefined
              ? data.providerConnId
              : existing.providerConnId;

        if (nextProviderType === 'notion_oauth' && nextProviderConnId) {
          const [conn] = await txDb
            .select({ id: userProviderConns.id })
            .from(userProviderConns)
            .where(eq(userProviderConns.id, nextProviderConnId))
            .limit(1);
          if (!conn) {
            throw new Error('INVALID_PROVIDER_CONNECTION');
          }
        }

        const nextTargetType = data.externalTargetType ?? existing.externalTargetType;
        const targetChanged =
          (data.externalTargetId !== undefined &&
            data.externalTargetId !== existing.externalTargetId) ||
          nextTargetType !== existing.externalTargetType ||
          nextProviderType !== existing.providerType;

        const [row] = await txDb
          .update(deviceBindings)
          .set({
            deviceName: data.deviceName ?? existing.deviceName,
            providerType: nextProviderType,
            providerConnId: nextProviderConnId,
            externalTargetType: nextTargetType,
            externalTargetId:
              data.externalTargetId !== undefined
                ? data.externalTargetId
                : existing.externalTargetId,
            externalTargetTitle: data.externalTargetTitle ?? existing.externalTargetTitle,
            writeStrategy: data.writeStrategy ?? existing.writeStrategy,
            // Clear cached daily subpage / managed database / schema mapping whenever target changes
            runtimeCache: targetChanged ? {} : existing.runtimeCache,
            updatedAt: new Date(),
          })
          .where(eq(deviceBindings.id, id))
          .returning();

        return row ?? null;
      },
      config.RLS_ROLE,
    ).catch((err: unknown) => {
      if (err instanceof Error && err.message === 'INVALID_PROVIDER_CONNECTION') {
        reply.code(403).send({
          code: 'INVALID_PROVIDER_CONNECTION',
          message: 'Specified Notion connection does not belong to current user',
        });
        return 'HANDLED' as const;
      }
      throw err;
    });

    if (updated === 'HANDLED') return;
    if (!updated) {
      return reply.code(404).send({
        code: 'BINDING_NOT_FOUND',
        message: 'Active device binding not found',
      });
    }

    return {
      id: updated.id,
      deviceName: updated.deviceName,
      providerType: updated.providerType,
      providerConnId: updated.providerConnId,
      writeStrategy: updated.writeStrategy,
      externalTargetType: updated.externalTargetType,
      externalTargetId: updated.externalTargetId,
      externalTargetTitle: updated.externalTargetTitle,
      updatedAt: updated.updatedAt,
    };
  });

  app.delete('/v1/bindings/:id', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const { id } = req.params as { id: string };
    if (!UUID_PARAM_REGEX.test(id)) {
      return reply.code(400).send({ code: 'INVALID_ID', message: 'Invalid binding id' });
    }

    const revoked = await withUserContext(
      dbHandle.pool,
      session.sub,
      async (txDb) => {
        const [row] = await txDb
          .update(deviceBindings)
          .set({
            revokedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(deviceBindings.id, id))
          .returning({ id: deviceBindings.id, revokedAt: deviceBindings.revokedAt });
        return row ?? null;
      },
      config.RLS_ROLE,
    );

    if (!revoked) {
      return reply.code(404).send({ code: 'BINDING_NOT_FOUND', message: 'Binding not found' });
    }

    return { id: revoked.id, revokedAt: revoked.revokedAt };
  });

  app.get('/v1/projects', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const rows = await dbHandle.db
      .select({
        id: projects.id,
        projectKey: projects.projectKey,
        name: projects.name,
        createdAt: projects.createdAt,
      })
      .from(projects)
      .orderBy(desc(projects.createdAt));

    return { projects: rows };
  });

  app.post('/v1/projects', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const parsed = CreateProjectSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: 'INVALID_BODY',
        message: 'Invalid project payload',
        issues: parsed.error.issues,
      });
    }

    const existing = await dbHandle.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.projectKey, parsed.data.projectKey))
      .limit(1);

    if (existing.length > 0) {
      return reply.code(409).send({
        code: 'PROJECT_KEY_EXISTS',
        message: `Project key "${parsed.data.projectKey}" already exists`,
      });
    }

    const secret = `dhs_${generateOpaqueToken(24)}`;
    const [created] = await dbHandle.db
      .insert(projects)
      .values({
        projectKey: parsed.data.projectKey,
        name: parsed.data.name,
        secretHash: sha256Hex(secret),
      })
      .returning();

    if (!created) {
      return reply.code(500).send({ code: 'PROJECT_CREATE_FAILED', message: 'Create failed' });
    }

    await dbHandle.db.insert(slotDefs).values({
      projectId: created.id,
      slotKey: 'default',
      displayName: '默认图文笔记',
      defaultStrategy: parsed.data.defaultStrategy,
    });

    return reply.code(201).send({
      id: created.id,
      projectKey: created.projectKey,
      name: created.name,
      secret,
    });
  });
}
