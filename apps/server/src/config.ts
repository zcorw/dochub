import { z } from 'zod';

const ServerConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default('0.0.0.0'),
  RUN_MODE: z.enum(['all', 'api', 'worker']).default('all'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  LOCAL_UPLOAD_DIR: z.string().default('/app/uploads'),
  MEDIA_PUBLIC_BASE_URL: z.string().url().default('http://127.0.0.1:4100/media'),
  APP_VERSION: z.string().default('0.1.0'),
  DATABASE_URL: z.string().min(1).optional(),
  REDIS_URL: z.string().min(1).optional(),
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'TOKEN_ENCRYPTION_KEY must be a 64-character hex string')
    .default('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
  JWT_SIGNING_SECRET: z.string().min(16).default('dev_insecure_jwt_signing_secret_replace_me'),
  SESSION_SECRET: z.string().min(16).default('dev_insecure_session_secret_replace_me'),
  PORTAL_PUBLIC_URL: z.string().url().default('http://127.0.0.1:3100'),
  API_PUBLIC_URL: z.string().url().default('http://127.0.0.1:4100'),
  POCKET_ID_ISSUER_URL: z.string().url().optional(),
  POCKET_ID_CLIENT_ID: z.string().min(1).optional(),
  POCKET_ID_CLIENT_SECRET: z.string().min(1).optional(),
  NOTION_OAUTH_CLIENT_ID: z.string().min(1).optional(),
  NOTION_OAUTH_CLIENT_SECRET: z.string().min(1).optional(),
  NOTION_OAUTH_REDIRECT_URI: z.string().url().optional(),
  COOKIE_DOMAIN: z.string().optional(),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  RLS_ROLE: z.string().default('dochub_rls_user'),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return ServerConfigSchema.parse(env);
}
