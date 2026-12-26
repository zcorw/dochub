import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { authenticateWebSession } from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { TokenCipher, generateOpaqueToken } from '../crypto/token-cipher.js';
import { type DatabaseHandle, withUserContext } from '../db/client.js';
import { userProviderConns } from '../db/schema.js';
import { NotionApiError, type NotionClient } from './notion-client.js';

const NOTION_STATE_TTL_SECONDS = 600;

export interface NotionRoutesDeps {
  config: ServerConfig;
  dbHandle: DatabaseHandle;
  redis: Redis;
  notionClient: NotionClient;
}

export async function registerNotionRoutes(app: FastifyInstance, deps: NotionRoutesDeps) {
  const { config, dbHandle, redis, notionClient } = deps;
  const cipher = new TokenCipher(config.TOKEN_ENCRYPTION_KEY);
  const redirectUri =
    config.NOTION_OAUTH_REDIRECT_URI ??
    `${config.API_PUBLIC_URL.replace(/\/+$/, '')}/v1/providers/notion/oauth/callback`;

  app.get('/v1/providers/notion/oauth/start', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    if (!config.NOTION_OAUTH_CLIENT_ID || !config.NOTION_OAUTH_CLIENT_SECRET) {
      return reply.code(503).send({
        code: 'NOTION_OAUTH_NOT_CONFIGURED',
        message: 'Notion Public Integration OAuth is not configured on this server',
      });
    }

    const query = req.query as { returnTo?: string };
    const returnTo =
      typeof query.returnTo === 'string' && query.returnTo.startsWith('/')
        ? query.returnTo
        : '/bind';

    const state = generateOpaqueToken(24);
    await redis.set(
      `notion:oauth_state:${state}`,
      JSON.stringify({ userId: session.sub, returnTo }),
      'EX',
      NOTION_STATE_TTL_SECONDS,
    );

    const authUrl = new URL('https://api.notion.com/v1/oauth/authorize');
    authUrl.searchParams.set('client_id', config.NOTION_OAUTH_CLIENT_ID);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('owner', 'user');
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('state', state);

    return reply.redirect(authUrl.toString());
  });

  app.get('/v1/providers/notion/oauth/callback', async (req, reply) => {
    if (!config.NOTION_OAUTH_CLIENT_ID || !config.NOTION_OAUTH_CLIENT_SECRET) {
      return reply.code(503).send({
        code: 'NOTION_OAUTH_NOT_CONFIGURED',
        message: 'Notion Public Integration OAuth is not configured on this server',
      });
    }

    const query = req.query as { code?: string; state?: string; error?: string };
    if (query.error) {
      return reply.code(400).send({ code: 'NOTION_OAUTH_ERROR', message: query.error });
    }
    if (!query.code || !query.state) {
      return reply
        .code(400)
        .send({ code: 'INVALID_CALLBACK', message: 'Missing code or state parameter' });
    }

    const rawState = await redis.getdel(`notion:oauth_state:${query.state}`);
    if (!rawState) {
      return reply
        .code(400)
        .send({ code: 'INVALID_STATE', message: 'Notion OAuth state is invalid or expired' });
    }

    const { userId, returnTo } = JSON.parse(rawState) as {
      userId: string;
      returnTo: string;
    };

    const tokenRes = await notionClient.exchangeOAuthCode({
      code: query.code,
      redirectUri,
      clientId: config.NOTION_OAUTH_CLIENT_ID,
      clientSecret: config.NOTION_OAUTH_CLIENT_SECRET,
    });

    const encryptedAccessToken = cipher.encrypt(tokenRes.accessToken);

    await withUserContext(
      dbHandle.pool,
      userId,
      async (txDb) => {
        await txDb
          .insert(userProviderConns)
          .values({
            ownerUserId: userId,
            providerType: 'notion_oauth',
            externalWorkspaceId: tokenRes.workspaceId,
            externalWorkspaceName: tokenRes.workspaceName ?? 'Notion Workspace',
            encryptedAccessToken,
            status: 'active',
          })
          .onConflictDoUpdate({
            target: [
              userProviderConns.ownerUserId,
              userProviderConns.providerType,
              userProviderConns.externalWorkspaceId,
            ],
            set: {
              externalWorkspaceName: tokenRes.workspaceName ?? 'Notion Workspace',
              encryptedAccessToken,
              status: 'active',
              updatedAt: new Date(),
            },
          });
      },
      config.RLS_ROLE,
    );

    const portalBase = config.PORTAL_PUBLIC_URL.replace(/\/+$/, '');
    const sep = returnTo.includes('?') ? '&' : '?';
    return reply.redirect(`${portalBase}${returnTo}${sep}notion=connected`);
  });

  app.get('/v1/providers/notion/connections', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const connections = await withUserContext(
      dbHandle.pool,
      session.sub,
      async (txDb) => {
        return txDb
          .select({
            id: userProviderConns.id,
            providerType: userProviderConns.providerType,
            workspaceId: userProviderConns.externalWorkspaceId,
            workspaceName: userProviderConns.externalWorkspaceName,
            status: userProviderConns.status,
            updatedAt: userProviderConns.updatedAt,
          })
          .from(userProviderConns)
          .orderBy(desc(userProviderConns.updatedAt));
      },
      config.RLS_ROLE,
    );

    return { connections };
  });

  app.get('/v1/providers/notion/pages', async (req, reply) => {
    const session = await authenticateWebSession(req, reply, config);
    if (!session) return;

    const query = req.query as { connectionId?: string; q?: string };

    const conn = await withUserContext(
      dbHandle.pool,
      session.sub,
      async (txDb) => {
        if (query.connectionId) {
          const [row] = await txDb
            .select()
            .from(userProviderConns)
            .where(eq(userProviderConns.id, query.connectionId))
            .limit(1);
          return row ?? null;
        }
        const [latest] = await txDb
          .select()
          .from(userProviderConns)
          .orderBy(desc(userProviderConns.updatedAt))
          .limit(1);
        return latest ?? null;
      },
      config.RLS_ROLE,
    );

    if (!conn) {
      return reply.code(404).send({
        code: 'NO_NOTION_CONNECTION',
        message: 'No connected Notion workspace found for current user',
      });
    }

    const accessToken = cipher.decrypt(conn.encryptedAccessToken);
    try {
      const items = await notionClient.searchTargets(accessToken, query.q);
      return {
        connectionId: conn.id,
        workspaceName: conn.externalWorkspaceName,
        items,
      };
    } catch (err) {
      if (err instanceof NotionApiError && (err.status === 401 || err.status === 403)) {
        await withUserContext(
          dbHandle.pool,
          session.sub,
          async (txDb) => {
            await txDb
              .update(userProviderConns)
              .set({ status: 'reauth_required', updatedAt: new Date() })
              .where(eq(userProviderConns.id, conn.id));
          },
          config.RLS_ROLE,
        );
        return reply.code(401).send({
          code: 'NOTION_REAUTH_REQUIRED',
          message: 'Notion authorization expired or revoked; please reconnect Notion',
        });
      }
      throw err;
    }
  });
}
