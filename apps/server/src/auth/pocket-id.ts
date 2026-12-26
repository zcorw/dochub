import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export interface OidcUserIdentity {
  sub: string;
  email?: string;
  displayName?: string;
  groups: string[];
}

export interface OidcProvider {
  buildAuthorizationUrl(params: {
    state: string;
    codeChallenge: string;
    redirectUri: string;
  }): Promise<string>;
  exchangeCodeForUser(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<OidcUserIdentity>;
}

interface OidcDiscoveryDoc {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  jwks_uri: string;
}

export function createPkceChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}

export class PocketIdOidcProvider implements OidcProvider {
  private readonly issuerUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private discoveryPromise?: Promise<OidcDiscoveryDoc>;
  private jwks?: ReturnType<typeof createRemoteJWKSet>;

  constructor(options: { issuerUrl: string; clientId: string; clientSecret: string }) {
    this.issuerUrl = options.issuerUrl.replace(/\/+$/, '');
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
  }

  private async getDiscovery(): Promise<OidcDiscoveryDoc> {
    if (!this.discoveryPromise) {
      this.discoveryPromise = fetch(`${this.issuerUrl}/.well-known/openid-configuration`).then(
        async (res) => {
          if (!res.ok) {
            this.discoveryPromise = undefined;
            throw new Error(`Pocket ID OIDC discovery failed with HTTP ${res.status}`);
          }
          return (await res.json()) as OidcDiscoveryDoc;
        },
      );
    }
    return this.discoveryPromise;
  }

  async buildAuthorizationUrl(params: {
    state: string;
    codeChallenge: string;
    redirectUri: string;
  }): Promise<string> {
    const doc = await this.getDiscovery();
    const url = new URL(doc.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('scope', 'openid profile email groups');
    url.searchParams.set('state', params.state);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  async exchangeCodeForUser(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<OidcUserIdentity> {
    const doc = await this.getDiscovery();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: params.redirectUri,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code_verifier: params.codeVerifier,
    });

    const tokenRes = await fetch(doc.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!tokenRes.ok) {
      throw new Error(`Pocket ID token exchange failed with HTTP ${tokenRes.status}`);
    }

    const tokenJson = (await tokenRes.json()) as {
      id_token?: string;
      access_token?: string;
    };
    if (!tokenJson.id_token) {
      throw new Error('Pocket ID token response missing id_token');
    }

    if (!this.jwks) {
      this.jwks = createRemoteJWKSet(new URL(doc.jwks_uri));
    }
    const { payload } = await jwtVerify(tokenJson.id_token, this.jwks, {
      issuer: doc.issuer,
      audience: this.clientId,
    });

    if (typeof payload.sub !== 'string') {
      throw new Error('Pocket ID id_token missing sub claim');
    }

    let email = typeof payload.email === 'string' ? payload.email : undefined;
    let displayName =
      typeof payload.name === 'string'
        ? payload.name
        : typeof payload.preferred_username === 'string'
          ? payload.preferred_username
          : undefined;
    let groups = Array.isArray(payload.groups)
      ? payload.groups.filter((g): g is string => typeof g === 'string')
      : [];

    // Pocket ID may place profile/groups claims on UserInfo when omitted from ID token
    if (
      (!email || !displayName || groups.length === 0) &&
      tokenJson.access_token &&
      doc.userinfo_endpoint
    ) {
      const uiRes = await fetch(doc.userinfo_endpoint, {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      });
      if (uiRes.ok) {
        const ui = (await uiRes.json()) as Record<string, unknown>;
        if (!email && typeof ui.email === 'string') email = ui.email;
        if (!displayName && typeof ui.name === 'string') displayName = ui.name;
        if (!displayName && typeof ui.preferred_username === 'string') {
          displayName = ui.preferred_username;
        }
        if (groups.length === 0 && Array.isArray(ui.groups)) {
          groups = ui.groups.filter((g): g is string => typeof g === 'string');
        }
      }
    }

    return {
      sub: payload.sub,
      email,
      displayName,
      groups,
    };
  }
}
