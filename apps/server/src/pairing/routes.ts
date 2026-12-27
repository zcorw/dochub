import {
  ExternalTargetTypeSchema,
  ProviderTypeSchema,
  WriteStrategySchema,
} from '@dochub/canonical-ast';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { signDeviceAccessToken } from '../auth/jwt.js';
import { authenticateWebSession, findActiveProjectByKey } from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { generateOpaqueToken, sha256Hex } from '../crypto/token-cipher.js';
import { type DatabaseHandle, withUserContext } from '../db/client.js';
import { deviceBindings, slotDefs, userProviderConns } from '../db/schema.js';
import { generateShortCode, isValidNormalizedShortCode, normalizeShortCode } from './short-code.js';

const PAIRING_TTL_SECONDS = 600;
const CONFIRMED_POLL_TTL_SECONDS = 120;
const LOOKUP_FAIL_WINDOW_SECONDS = 60;
const LOOKUP_FAIL_MAX_ATTEMPTS = 5;

const PairingStartSchema = z.object({
  deviceName: z.string().trim().min(1).max(100),
  slotKey: z.string().trim().min(1).max(64).default('default'),
});

const PairingPollSchema = z.object({
  pollToken: z.string().min(20).max(200),
});

const PairingLookupSchema = z.object({
  shortCode: z.string().min(4).max(32),
});

const PairingConfirmSchema = z.object({
  shortCode: z.string().min(4).max(32),
  providerType: ProviderTypeSchema,
  providerConnId: z.string().uuid().optional(),
  externalTargetType: ExternalTargetTypeSchema.default('page'),
  externalTargetId: z.string().min(1).max(200).optional(),
  externalTargetTitle: z.string().min(1).max(200).optional(),
  writeStrategy: WriteStrategySchema.optional(),
});

interface PendingCodeRecord {
  shortCode: string;
  pollToken: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  slotDefId: string;
  slotKey: string;
  slotDisplayName: string;
  defaultStrategy: string;
  deviceName: string;
  createdAt: string;
}

type PollRecord =
  | {
      status: 'pending';
      projectId: string;
      shortCodeNormalized: string;
    }
  | {
      status: 'confirmed';
      projectId: string;
      bindingId: string;
      accessToken: string;
      refreshToken: string;
      targetTitle: string;
    };

export interface PairingRoutesDeps {
  config: ServerConfig;
  dbHandle: DatabaseHandle;
  redis: Redis;
}

export async function registerPairingRoutes(app: FastifyInstance, deps: PairingRoutesDeps) {
  const { config, dbHandle, redis } = deps;

  app.post('/v1/pairing/start', async (req, reply) => {
    const project = await findActiveProjectByKey(dbHandle, req.headers['x-project-key']);
    if (!project) {
      return reply
        .code(401)
        .send({ code: 'INVALID_PROJECT_KEY', message: 'Invalid X-Project-Key' });
    }

    const parsed = PairingStartSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: 'INVALID_BODY',
        message: 'Invalid pairing start payload',
        issues: parsed.error.issues,
      });
    }

    const [slot] = await dbHandle.db
      .select()
      .from(slotDefs)
      .where(and(eq(slotDefs.projectId, project.id), eq(slotDefs.slotKey, parsed.data.slotKey)))
      .limit(1);

    if (!slot) {
      return reply.code(404).send({
        code: 'SLOT_NOT_FOUND',
        message: `Slot "${parsed.data.slotKey}" is not defined for project "${project.projectKey}"`,
      });
    }

    const pollToken = generateOpaqueToken(32);
    let shortCode = '';
    let normalized = '';

    for (let attempt = 0; attempt < 5; attempt++) {
      shortCode = generateShortCode();
      normalized = normalizeShortCode(shortCode);
      const codeRecord: PendingCodeRecord = {
        shortCode,
        pollToken,
        projectId: project.id,
        projectKey: project.projectKey,
        projectName: project.name,
        slotDefId: slot.id,
        slotKey: slot.slotKey,
        slotDisplayName: slot.displayName,
        defaultStrategy: slot.defaultStrategy,
        deviceName: parsed.data.deviceName,
        createdAt: new Date().toISOString(),
      };

      const setOk = await redis.set(
        `pairing:code:${normalized}`,
        JSON.stringify(codeRecord),
        'EX',
        PAIRING_TTL_SECONDS,
        'NX',
      );
      if (setOk === 'OK') {
        const pollRecord: PollRecord = {
          status: 'pending',
          projectId: project.id,
          shortCodeNormalized: normalized,
        };
        await redis.set(
          `pairing:poll:${pollToken}`,
          JSON.stringify(pollRecord),
          'EX',
          PAIRING_TTL_SECONDS,
        );
        return reply.code(201).send({
          shortCode,
          pollToken,
          expiresInSeconds: PAIRING_TTL_SECONDS,
        });
      }
    }

    return reply.code(503).send({
      code: 'SHORT_CODE_ALLOCATION_FAILED',
      message: 'Unable to allocate unique short code, please retry',
    });
  });

  app.post('/v1/pairing/poll', async (req, reply) => {
    const project = await findActiveProjectByKey(dbHandle, req.headers['x-project-key']);
    if (!project) {
      return reply
        .code(401)
        .send({ code: 'INVALID_PROJECT_KEY', message: 'Invalid X-Project-Key' });
    }

    const parsed = PairingPollSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'INVALID_BODY', message: 'pollToken is required' });
    }

    const pollKey = `pairing:poll:${parsed.data.pollToken}`;
    const raw = await redis.get(pollKey);
    if (!raw) {
      return { status: 'expired' as const };
    }

    const record = JSON.parse(raw) as PollRecord;
    if (record.projectId !== project.id) {
      return { status: 'expired' as const };
    }

    if (record.status === 'pending') {
      return { status: 'pending' as const };
    }

    // Confirmed tokens are delivered strictly ONCE via atomic delete
    const popped = await redis.getdel(pollKey);
    if (!popped) {
      return { status: 'expired' as const };
    }
    const confirmed = JSON.parse(popped) as Extract<PollRecord, { status: 'confirmed' }>;
    return {
      status: 'confirmed' as const,
      bindingId: confirmed.bindingId,
      accessToken: confirmed.accessToken,
      refreshToken: confirmed.refreshToken,
      targetTitle: confirmed.targetTitle,
    };
  });

  app.post('/v1/pairing/lookup', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const rlKey = `ratelimit:pairing_lookup:${session.sub}`;
    const failCount = Number((await redis.get(rlKey)) ?? '0');
    if (failCount >= LOOKUP_FAIL_MAX_ATTEMPTS) {
      return reply.code(429).send({
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many failed short code attempts, please try again later',
      });
    }

    const parsed = PairingLookupSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'INVALID_BODY', message: 'shortCode is required' });
    }

    const normalized = normalizeShortCode(parsed.data.shortCode);
    if (!isValidNormalizedShortCode(normalized)) {
      await recordLookupFailure(redis, rlKey);
      return reply.code(404).send({
        code: 'PAIRING_CODE_NOT_FOUND',
        message: 'Pairing code is invalid or expired',
      });
    }

    const raw = await redis.get(`pairing:code:${normalized}`);
    if (!raw) {
      await recordLookupFailure(redis, rlKey);
      return reply.code(404).send({
        code: 'PAIRING_CODE_NOT_FOUND',
        message: 'Pairing code is invalid or expired',
      });
    }

    const record = JSON.parse(raw) as PendingCodeRecord;
    return {
      shortCode: record.shortCode,
      projectKey: record.projectKey,
      projectName: record.projectName,
      slotKey: record.slotKey,
      slotDisplayName: record.slotDisplayName,
      defaultStrategy: record.defaultStrategy,
      deviceName: record.deviceName,
      createdAt: record.createdAt,
    };
  });

  app.post('/v1/pairing/confirm', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const rlKey = `ratelimit:pairing_lookup:${session.sub}`;
    const failCount = Number((await redis.get(rlKey)) ?? '0');
    if (failCount >= LOOKUP_FAIL_MAX_ATTEMPTS) {
      return reply.code(429).send({
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many failed short code attempts, please try again later',
      });
    }

    const parsed = PairingConfirmSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: 'INVALID_BODY',
        message: 'Invalid pairing confirm payload',
        issues: parsed.error.issues,
      });
    }

    const data = parsed.data;
    if (data.providerType === 'notion_oauth' && (!data.providerConnId || !data.externalTargetId)) {
      return reply.code(400).send({
        code: 'MISSING_NOTION_TARGET',
        message: 'providerConnId and externalTargetId are required for notion_oauth bindings',
      });
    }

    const normalized = normalizeShortCode(data.shortCode);
    if (!isValidNormalizedShortCode(normalized)) {
      await recordLookupFailure(redis, rlKey);
      return reply.code(404).send({
        code: 'PAIRING_CODE_NOT_FOUND',
        message: 'Pairing code is invalid or expired',
      });
    }

    // Verify provider connection belongs to the current user (via RLS) before consuming short code
    if (data.providerType === 'notion_oauth' && data.providerConnId) {
      const connId = data.providerConnId;
      const owned = await withUserContext(
        dbHandle.pool,
        session.sub,
        async (txDb) => {
          const rows = await txDb
            .select({ id: userProviderConns.id })
            .from(userProviderConns)
            .where(eq(userProviderConns.id, connId))
            .limit(1);
          return rows.length > 0;
        },
        config.RLS_ROLE,
      );
      if (!owned) {
        return reply.code(403).send({
          code: 'INVALID_PROVIDER_CONNECTION',
          message: 'Specified Notion connection does not belong to current user',
        });
      }
    }

    // Atomically consume short code so it can only be confirmed once
    const raw = await redis.getdel(`pairing:code:${normalized}`);
    if (!raw) {
      await recordLookupFailure(redis, rlKey);
      return reply.code(404).send({
        code: 'PAIRING_CODE_NOT_FOUND',
        message: 'Pairing code is invalid, expired, or already used',
      });
    }

    const pending = JSON.parse(raw) as PendingCodeRecord;
    const refreshToken = `dhr_${generateOpaqueToken(32)}`;
    const writeStrategy = data.writeStrategy ?? pending.defaultStrategy;
    const targetTitle =
      data.externalTargetTitle ??
      (data.providerType === 'local_native' ? `${pending.projectName} 本地文档` : 'Notion 文档');

    const binding = await withUserContext(
      dbHandle.pool,
      session.sub,
      async (txDb) => {
        const [inserted] = await txDb
          .insert(deviceBindings)
          .values({
            ownerUserId: session.sub,
            projectId: pending.projectId,
            slotDefId: pending.slotDefId,
            providerConnId:
              data.providerType === 'notion_oauth' ? (data.providerConnId ?? null) : null,
            deviceName: pending.deviceName,
            refreshTokenHash: sha256Hex(refreshToken),
            providerType: data.providerType,
            writeStrategy,
            externalTargetType: data.externalTargetType,
            externalTargetId: data.externalTargetId ?? null,
            externalTargetTitle: targetTitle,
          })
          .returning();
        return inserted;
      },
      config.RLS_ROLE,
    );

    if (!binding) {
      return reply.code(500).send({
        code: 'BINDING_CREATE_FAILED',
        message: 'Failed to persist device binding',
      });
    }

    const accessToken = await signDeviceAccessToken(
      {
        sub: session.sub,
        bid: binding.id,
        pid: pending.projectId,
        sid: pending.slotDefId,
      },
      config.JWT_SIGNING_SECRET,
    );

    const confirmedPoll: PollRecord = {
      status: 'confirmed',
      projectId: pending.projectId,
      bindingId: binding.id,
      accessToken,
      refreshToken,
      targetTitle,
    };

    await redis.set(
      `pairing:poll:${pending.pollToken}`,
      JSON.stringify(confirmedPoll),
      'EX',
      CONFIRMED_POLL_TTL_SECONDS,
    );

    return reply.code(201).send({
      bindingId: binding.id,
      projectKey: pending.projectKey,
      projectName: pending.projectName,
      slotKey: pending.slotKey,
      deviceName: binding.deviceName,
      providerType: binding.providerType,
      writeStrategy: binding.writeStrategy,
      externalTargetType: binding.externalTargetType,
      externalTargetId: binding.externalTargetId,
      externalTargetTitle: binding.externalTargetTitle,
    });
  });
}

async function recordLookupFailure(redis: Redis, rlKey: string): Promise<void> {
  const count = await redis.incr(rlKey);
  if (count === 1) {
    await redis.expire(rlKey, LOOKUP_FAIL_WINDOW_SECONDS);
  }
}
