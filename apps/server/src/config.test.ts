import { describe, expect, it } from 'vitest';
import { loadServerConfig } from './config.js';
import { TokenCipher } from './crypto/token-cipher.js';

describe('loadServerConfig', () => {
  it('derives distinct deterministic secrets from APP_SECRET and URLs from API_PUBLIC_URL', () => {
    const env = {
      APP_SECRET: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      API_PUBLIC_URL: 'https://api.example.com/',
      NOTION_OAUTH_CLIENT_ID: '',
      NOTION_OAUTH_CLIENT_SECRET: '',
    };

    const cfg1 = loadServerConfig(env);
    const cfg2 = loadServerConfig(env);

    expect(cfg1.TOKEN_ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(cfg1.TOKEN_ENCRYPTION_KEY).toBe(cfg2.TOKEN_ENCRYPTION_KEY);
    expect(cfg1.JWT_SIGNING_SECRET).toBe(cfg2.JWT_SIGNING_SECRET);
    expect(cfg1.SESSION_SECRET).toBe(cfg2.SESSION_SECRET);

    expect(cfg1.TOKEN_ENCRYPTION_KEY).not.toBe(cfg1.JWT_SIGNING_SECRET);
    expect(cfg1.JWT_SIGNING_SECRET).not.toBe(cfg1.SESSION_SECRET);
    expect(cfg1.TOKEN_ENCRYPTION_KEY).not.toBe(cfg1.SESSION_SECRET);

    // Derived key must work directly with AES-256-GCM TokenCipher
    const cipher = new TokenCipher(cfg1.TOKEN_ENCRYPTION_KEY);
    expect(cipher.decrypt(cipher.encrypt('ntn_test_token'))).toBe('ntn_test_token');

    expect(cfg1.MEDIA_PUBLIC_BASE_URL).toBe('https://api.example.com/media');
    expect(cfg1.NOTION_OAUTH_REDIRECT_URI).toBe(
      'https://api.example.com/v1/providers/notion/oauth/callback',
    );
    expect(cfg1.NOTION_OAUTH_CLIENT_ID).toBeUndefined();
    expect(cfg1.NOTION_OAUTH_CLIENT_SECRET).toBeUndefined();
  });

  it('allows explicit secret and URL overrides over derived defaults', () => {
    const explicitKey = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const cfg = loadServerConfig({
      APP_SECRET: '0000000000000000000000000000000000000000000000000000000000000000',
      TOKEN_ENCRYPTION_KEY: explicitKey,
      JWT_SIGNING_SECRET: 'custom_jwt_secret_123456',
      MEDIA_PUBLIC_BASE_URL: 'https://cdn.example.com/uploads',
    });

    expect(cfg.TOKEN_ENCRYPTION_KEY).toBe(explicitKey);
    expect(cfg.JWT_SIGNING_SECRET).toBe('custom_jwt_secret_123456');
    expect(cfg.MEDIA_PUBLIC_BASE_URL).toBe('https://cdn.example.com/uploads');
  });
});
