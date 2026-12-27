import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { ServerConfig } from '../config.js';
import { generateOpaqueToken, sha256Hex } from '../crypto/token-cipher.js';
import type { DatabaseHandle } from '../db/client.js';
import { deviceBindings, projects, users } from '../db/schema.js';
import { signDeviceAccessToken, signWebSessionToken } from './jwt.js';
import {
  SESSION_COOKIE_NAME,
  authenticateDeviceRequest,
  authenticateWebSession,
  findActiveProjectByKey,
} from './middleware.js';
import { type OidcProvider, createPkceChallenge } from './pocket-id.js';

const OIDC_STATE_TTL_SECONDS = 600;

const RefreshBodySchema = z.object({
  refreshToken: z.string().min(16),
});

export interface AuthRoutesDeps {
  config: ServerConfig;
  dbHandle: DatabaseHandle;
  redis: Redis;
  oidcProvider?: OidcProvider;
}

export async function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps) {
  const { config, dbHandle, redis, oidcProvider } = deps;
  const callbackUri = `${config.API_PUBLIC_URL.replace(/\/+$/, '')}/v1/auth/pocket-id/callback`;
  const cookieSecure = config.COOKIE_SECURE ?? config.PORTAL_PUBLIC_URL.startsWith('https://');

  app.get('/v1/auth/pocket-id/start', async (req, reply) => {
    if (!oidcProvider) {
      return reply.code(503).send({
        code: 'OIDC_NOT_CONFIGURED',
        message: 'Pocket ID OIDC provider is not configured on this server',
      });
    }

    const query = req.query as { returnTo?: string };
    const returnTo =
      typeof query.returnTo === 'string' && query.returnTo.startsWith('/') ? query.returnTo : '/';

    const state = generateOpaqueToken(24);
    const codeVerifier = generateOpaqueToken(32);
    const codeChallenge = createPkceChallenge(codeVerifier);

    await redis.set(
      `oidc:state:${state}`,
      JSON.stringify({ codeVerifier, returnTo }),
      'EX',
      OIDC_STATE_TTL_SECONDS,
    );

    const authorizeUrl = await oidcProvider.buildAuthorizationUrl({
      state,
      codeChallenge,
      redirectUri: callbackUri,
    });

    return reply.redirect(authorizeUrl);
  });

  app.get('/v1/auth/pocket-id/callback', async (req, reply) => {
    if (!oidcProvider) {
      return reply.code(503).send({
        code: 'OIDC_NOT_CONFIGURED',
        message: 'Pocket ID OIDC provider is not configured on this server',
      });
    }

    const query = req.query as { code?: string; state?: string; error?: string };
    if (query.error) {
      return reply.code(400).send({ code: 'OIDC_ERROR', message: query.error });
    }
    if (!query.code || !query.state) {
      return reply
        .code(400)
        .send({ code: 'INVALID_CALLBACK', message: 'Missing code or state parameter' });
    }

    const rawState = await redis.getdel(`oidc:state:${query.state}`);
    if (!rawState) {
      return reply
        .code(400)
        .send({ code: 'INVALID_STATE', message: 'OIDC state is invalid or expired' });
    }

    const { codeVerifier, returnTo } = JSON.parse(rawState) as {
      codeVerifier: string;
      returnTo: string;
    };

    const identity = await oidcProvider.exchangeCodeForUser({
      code: query.code,
      codeVerifier,
      redirectUri: callbackUri,
    });

    const [user] = await dbHandle.db
      .insert(users)
      .values({
        pocketIdSub: identity.sub,
        email: identity.email ?? null,
        displayName: identity.displayName ?? null,
        groups: identity.groups,
      })
      .onConflictDoUpdate({
        target: users.pocketIdSub,
        set: {
          email: identity.email ?? null,
          displayName: identity.displayName ?? null,
          groups: identity.groups,
          updatedAt: new Date(),
        },
      })
      .returning();

    if (!user) {
      return reply.code(500).send({ code: 'USER_SYNC_FAILED', message: 'Failed to sync user' });
    }

    const sessionToken = await signWebSessionToken(
      {
        sub: user.id,
        psub: user.pocketIdSub,
        email: user.email ?? undefined,
        name: user.displayName ?? undefined,
        groups: user.groups,
      },
      config.SESSION_SECRET,
    );

    reply.setCookie(SESSION_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieSecure,
      path: '/',
      domain: config.COOKIE_DOMAIN,
      maxAge: 60 * 60 * 24 * 7,
    });

    const redirectBase = config.PORTAL_PUBLIC_URL.replace(/\/+$/, '');
    return reply.redirect(`${redirectBase}${returnTo}`);
  });

  app.get('/v1/auth/me', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const [user] = await dbHandle.db.select().from(users).where(eq(users.id, session.sub)).limit(1);

    if (!user) {
      return reply.code(401).send({ code: 'USER_NOT_FOUND', message: 'User record not found' });
    }

    return {
      id: user.id,
      pocketIdSub: user.pocketIdSub,
      email: user.email,
      displayName: user.displayName,
      groups: user.groups,
      timezone: user.timezone,
    };
  });

  app.post('/v1/auth/logout', async (_req, reply) => {
    reply.clearCookie(SESSION_COOKIE_NAME, {
      path: '/',
      domain: config.COOKIE_DOMAIN,
    });
    return { status: 'ok' };
  });

  app.post('/v1/auth/refresh', async (req, reply) => {
    const project = await findActiveProjectByKey(dbHandle, req.headers['x-project-key']);
    if (!project) {
      return reply
        .code(401)
        .send({ code: 'INVALID_PROJECT_KEY', message: 'Invalid X-Project-Key' });
    }

    const parsed = RefreshBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        code: 'INVALID_BODY',
        message: 'refreshToken is required',
      });
    }

    const tokenHash = sha256Hex(parsed.data.refreshToken);
    const [binding] = await dbHandle.db
      .select()
      .from(deviceBindings)
      .where(
        and(
          eq(deviceBindings.projectId, project.id),
          eq(deviceBindings.refreshTokenHash, tokenHash),
        ),
      )
      .limit(1);

    if (!binding) {
      return reply.code(401).send({
        code: 'INVALID_REFRESH_TOKEN',
        message: 'Refresh token is invalid',
      });
    }

    if (binding.revokedAt !== null) {
      return reply.code(401).send({
        code: 'DEVICE_REVOKED',
        message: 'Device binding has been revoked',
      });
    }

    const newRefreshToken = `dhr_${generateOpaqueToken(32)}`;
    const newAccessToken = await signDeviceAccessToken(
      {
        sub: binding.ownerUserId,
        bid: binding.id,
        pid: binding.projectId,
        sid: binding.slotDefId,
      },
      config.JWT_SIGNING_SECRET,
    );

    await dbHandle.db
      .update(deviceBindings)
      .set({
        refreshTokenHash: sha256Hex(newRefreshToken),
        lastUsedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(deviceBindings.id, binding.id));

    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      bindingId: binding.id,
      targetTitle: binding.externalTargetTitle ?? '本地文档',
    };
  });

  app.get('/v1/device/me', async (req, reply) => {
    const ctx = await authenticateDeviceRequest(req, reply, config, dbHandle);
    if (!ctx) return;

    const [project] = await dbHandle.db
      .select({ projectKey: projects.projectKey, name: projects.name })
      .from(projects)
      .where(eq(projects.id, ctx.binding.projectId))
      .limit(1);

    return {
      bindingId: ctx.binding.id,
      deviceName: ctx.binding.deviceName,
      projectKey: project?.projectKey ?? null,
      projectName: project?.name ?? null,
      providerType: ctx.binding.providerType,
      writeStrategy: ctx.binding.writeStrategy,
      targetType: ctx.binding.externalTargetType,
      targetId: ctx.binding.externalTargetId,
      targetTitle: ctx.binding.externalTargetTitle,
    };
  });
}
