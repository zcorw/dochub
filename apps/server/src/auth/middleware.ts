import { and, eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ServerConfig } from '../config.js';
import type { DatabaseHandle } from '../db/client.js';
import { deviceBindings, projects } from '../db/schema.js';
import {
  type DeviceAccessClaims,
  type WebSessionClaims,
  verifyDeviceAccessToken,
  verifyWebSessionToken,
} from './jwt.js';

export const SESSION_COOKIE_NAME = 'dochub_session';

export interface AuthenticatedDeviceContext {
  claims: DeviceAccessClaims;
  binding: typeof deviceBindings.$inferSelect;
}

export async function authenticateWebSession(
  req: FastifyRequest,
  reply: FastifyReply,
  config: ServerConfig,
): Promise<WebSessionClaims | null> {
  const cookieToken = req.cookies?.[SESSION_COOKIE_NAME];
  const authHeader = req.headers.authorization;
  const bearerToken =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : undefined;

  const token = cookieToken || bearerToken;
  if (!token) {
    reply.code(401).send({ code: 'UNAUTHORIZED', message: 'Web session authentication required' });
    return null;
  }

  try {
    return await verifyWebSessionToken(token, config.SESSION_SECRET);
  } catch {
    reply.code(401).send({ code: 'INVALID_SESSION', message: 'Invalid or expired web session' });
    return null;
  }
}

export async function authenticateDeviceRequest(
  req: FastifyRequest,
  reply: FastifyReply,
  config: ServerConfig,
  dbHandle: DatabaseHandle,
): Promise<AuthenticatedDeviceContext | null> {
  const projectKey = req.headers['x-project-key'];
  if (typeof projectKey !== 'string' || !projectKey.trim()) {
    reply
      .code(401)
      .send({ code: 'MISSING_PROJECT_KEY', message: 'X-Project-Key header is required' });
    return null;
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    reply.code(401).send({ code: 'UNAUTHORIZED', message: 'Bearer device access token required' });
    return null;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  let claims: DeviceAccessClaims;
  try {
    claims = await verifyDeviceAccessToken(token, config.JWT_SIGNING_SECRET);
  } catch {
    reply
      .code(401)
      .send({ code: 'INVALID_TOKEN', message: 'Invalid or expired device access token' });
    return null;
  }

  const [project] = await dbHandle.db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.projectKey, projectKey.trim()))
    .limit(1);

  if (!project || project.id !== claims.pid) {
    reply
      .code(403)
      .send({ code: 'PROJECT_MISMATCH', message: 'Token does not belong to this project' });
    return null;
  }

  const [binding] = await dbHandle.db
    .select()
    .from(deviceBindings)
    .where(and(eq(deviceBindings.id, claims.bid), eq(deviceBindings.ownerUserId, claims.sub)))
    .limit(1);

  if (!binding) {
    reply.code(401).send({ code: 'DEVICE_REVOKED', message: 'Device binding not found' });
    return null;
  }

  if (binding.revokedAt !== null) {
    reply.code(401).send({ code: 'DEVICE_REVOKED', message: 'Device binding has been revoked' });
    return null;
  }

  return { claims, binding };
}

export async function findActiveProjectByKey(
  dbHandle: DatabaseHandle,
  projectKeyHeader: string | string[] | undefined,
) {
  if (typeof projectKeyHeader !== 'string' || !projectKeyHeader.trim()) {
    return null;
  }
  const [project] = await dbHandle.db
    .select()
    .from(projects)
    .where(eq(projects.projectKey, projectKeyHeader.trim()))
    .limit(1);
  return project ?? null;
}
