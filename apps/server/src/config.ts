import { hkdfSync } from 'node:crypto';
import { z } from 'zod';

const emptyToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((val) => (typeof val === 'string' && val.trim() === '' ? undefined : val), schema);

const RawServerConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default('0.0.0.0'),
  RUN_MODE: z.enum(['all', 'api', 'worker']).default('all'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  LOCAL_UPLOAD_DIR: z.string().default('/app/uploads'),
  MEDIA_PUBLIC_BASE_URL: emptyToUndefined(z.string().url().optional()),
  APP_VERSION: z.string().default('0.1.0'),
  DATABASE_URL: emptyToUndefined(z.string().min(1).optional()),
  REDIS_URL: emptyToUndefined(z.string().min(1).optional()),
  APP_SECRET: emptyToUndefined(z.string().min(32).optional()),
  TOKEN_ENCRYPTION_KEY: emptyToUndefined(
    z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, 'TOKEN_ENCRYPTION_KEY must be a 64-character hex string')
      .optional(),
  ),
  JWT_SIGNING_SECRET: emptyToUndefined(z.string().min(16).optional()),
  SESSION_SECRET: emptyToUndefined(z.string().min(16).optional()),
  PORTAL_PUBLIC_URL: z.string().url().default('http://127.0.0.1:3100'),
  API_PUBLIC_URL: z.string().url().default('http://127.0.0.1:4100'),
  POCKET_ID_ISSUER_URL: emptyToUndefined(z.string().url().optional()),
  POCKET_ID_CLIENT_ID: emptyToUndefined(z.string().min(1).optional()),
  POCKET_ID_CLIENT_SECRET: emptyToUndefined(z.string().min(1).optional()),
  NOTION_OAUTH_CLIENT_ID: emptyToUndefined(z.string().min(1).optional()),
  NOTION_OAUTH_CLIENT_SECRET: emptyToUndefined(z.string().min(1).optional()),
  NOTION_OAUTH_REDIRECT_URI: emptyToUndefined(z.string().url().optional()),
  COOKIE_DOMAIN: emptyToUndefined(z.string().min(1).optional()),
  COOKIE_SECURE: emptyToUndefined(
    z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
  ),
  RLS_ROLE: z.string().default('dochub_rls_user'),
});

export interface ServerConfig {
  PORT: number;
  HOST: string;
  RUN_MODE: 'all' | 'api' | 'worker';
  LOG_LEVEL: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  STORAGE_DRIVER: 'local' | 's3';
  LOCAL_UPLOAD_DIR: string;
  MEDIA_PUBLIC_BASE_URL: string;
  APP_VERSION: string;
  DATABASE_URL?: string;
  REDIS_URL?: string;
  APP_SECRET?: string;
  TOKEN_ENCRYPTION_KEY: string;
  JWT_SIGNING_SECRET: string;
  SESSION_SECRET: string;
  PORTAL_PUBLIC_URL: string;
  API_PUBLIC_URL: string;
  POCKET_ID_ISSUER_URL?: string;
  POCKET_ID_CLIENT_ID?: string;
  POCKET_ID_CLIENT_SECRET?: string;
  NOTION_OAUTH_CLIENT_ID?: string;
  NOTION_OAUTH_CLIENT_SECRET?: string;
  NOTION_OAUTH_REDIRECT_URI?: string;
  COOKIE_DOMAIN?: string;
  COOKIE_SECURE?: boolean;
  RLS_ROLE: string;
}

const DEV_FALLBACK_APP_SECRET = 'dev_insecure_dochub_master_secret_replace_in_production';

function deriveHexSecret(masterSecret: string, purpose: string): string {
  const derived = hkdfSync('sha256', masterSecret, 'dochub-config-v1', purpose, 32);
  return Buffer.from(derived).toString('hex');
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const raw = RawServerConfigSchema.parse(env);
  const masterSecret = raw.APP_SECRET ?? DEV_FALLBACK_APP_SECRET;
  const apiBase = raw.API_PUBLIC_URL.replace(/\/+$/, '');

  return {
    PORT: raw.PORT,
    HOST: raw.HOST,
    RUN_MODE: raw.RUN_MODE,
    LOG_LEVEL: raw.LOG_LEVEL,
    STORAGE_DRIVER: raw.STORAGE_DRIVER,
    LOCAL_UPLOAD_DIR: raw.LOCAL_UPLOAD_DIR,
    MEDIA_PUBLIC_BASE_URL: raw.MEDIA_PUBLIC_BASE_URL ?? `${apiBase}/media`,
    APP_VERSION: raw.APP_VERSION,
    DATABASE_URL: raw.DATABASE_URL,
    REDIS_URL: raw.REDIS_URL,
    APP_SECRET: raw.APP_SECRET,
    TOKEN_ENCRYPTION_KEY:
      raw.TOKEN_ENCRYPTION_KEY ?? deriveHexSecret(masterSecret, 'token-encryption-aes256'),
    JWT_SIGNING_SECRET: raw.JWT_SIGNING_SECRET ?? deriveHexSecret(masterSecret, 'jwt-signing'),
    SESSION_SECRET: raw.SESSION_SECRET ?? deriveHexSecret(masterSecret, 'web-session'),
    PORTAL_PUBLIC_URL: raw.PORTAL_PUBLIC_URL,
    API_PUBLIC_URL: raw.API_PUBLIC_URL,
    POCKET_ID_ISSUER_URL: raw.POCKET_ID_ISSUER_URL,
    POCKET_ID_CLIENT_ID: raw.POCKET_ID_CLIENT_ID,
    POCKET_ID_CLIENT_SECRET: raw.POCKET_ID_CLIENT_SECRET,
    NOTION_OAUTH_CLIENT_ID: raw.NOTION_OAUTH_CLIENT_ID,
    NOTION_OAUTH_CLIENT_SECRET: raw.NOTION_OAUTH_CLIENT_SECRET,
    NOTION_OAUTH_REDIRECT_URI:
      raw.NOTION_OAUTH_REDIRECT_URI ?? `${apiBase}/v1/providers/notion/oauth/callback`,
    COOKIE_DOMAIN: raw.COOKIE_DOMAIN,
    COOKIE_SECURE: raw.COOKIE_SECURE,
    RLS_ROLE: raw.RLS_ROLE,
  };
}
