import { SignJWT, jwtVerify } from 'jose';

export interface DeviceAccessClaims {
  typ: 'device_access';
  sub: string; // owner userId
  bid: string; // deviceBindingId
  pid: string; // projectId
  sid: string; // slotDefId
}

export interface WebSessionClaims {
  typ: 'web_session';
  sub: string; // userId
  psub: string; // pocketIdSub
  email?: string;
  name?: string;
  groups: string[];
}

const ISSUER = 'dochub';

export async function signDeviceAccessToken(
  claims: Omit<DeviceAccessClaims, 'typ'>,
  secret: string,
  ttlSeconds = 3600,
): Promise<string> {
  return new SignJWT({
    typ: 'device_access',
    bid: claims.bid,
    pid: claims.pid,
    sid: claims.sid,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setSubject(claims.sub)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(new TextEncoder().encode(secret));
}

export async function verifyDeviceAccessToken(
  token: string,
  secret: string,
): Promise<DeviceAccessClaims> {
  const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
    issuer: ISSUER,
  });
  if (
    payload.typ !== 'device_access' ||
    typeof payload.sub !== 'string' ||
    typeof payload.bid !== 'string' ||
    typeof payload.pid !== 'string' ||
    typeof payload.sid !== 'string'
  ) {
    throw new Error('Invalid device access token claims');
  }
  return {
    typ: 'device_access',
    sub: payload.sub,
    bid: payload.bid,
    pid: payload.pid,
    sid: payload.sid,
  };
}

export async function signWebSessionToken(
  claims: Omit<WebSessionClaims, 'typ'>,
  secret: string,
  ttlSeconds = 60 * 60 * 24 * 7,
): Promise<string> {
  return new SignJWT({
    typ: 'web_session',
    psub: claims.psub,
    email: claims.email,
    name: claims.name,
    groups: claims.groups,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setSubject(claims.sub)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(new TextEncoder().encode(secret));
}

export async function verifyWebSessionToken(
  token: string,
  secret: string,
): Promise<WebSessionClaims> {
  const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
    issuer: ISSUER,
  });
  if (
    payload.typ !== 'web_session' ||
    typeof payload.sub !== 'string' ||
    typeof payload.psub !== 'string'
  ) {
    throw new Error('Invalid web session token claims');
  }
  return {
    typ: 'web_session',
    sub: payload.sub,
    psub: payload.psub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    groups: Array.isArray(payload.groups)
      ? payload.groups.filter((g): g is string => typeof g === 'string')
      : [],
  };
}
