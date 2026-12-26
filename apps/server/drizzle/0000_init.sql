CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pocket_id_sub text NOT NULL UNIQUE,
  email text,
  display_name text,
  groups jsonb NOT NULL DEFAULT '[]'::jsonb,
  timezone text NOT NULL DEFAULT 'UTC',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_key text NOT NULL UNIQUE,
  name text NOT NULL,
  secret_hash text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS slot_defs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slot_key text NOT NULL,
  display_name text NOT NULL,
  default_strategy text NOT NULL DEFAULT 'daily_subpage',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS slot_defs_project_slot_uidx
  ON slot_defs(project_id, slot_key);

CREATE TABLE IF NOT EXISTS user_provider_conns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_type text NOT NULL,
  external_workspace_id text NOT NULL,
  external_workspace_name text,
  encrypted_access_token text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS user_provider_conns_owner_ws_uidx
  ON user_provider_conns(owner_user_id, provider_type, external_workspace_id);

CREATE INDEX IF NOT EXISTS user_provider_conns_owner_idx
  ON user_provider_conns(owner_user_id);

CREATE TABLE IF NOT EXISTS device_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slot_def_id uuid NOT NULL REFERENCES slot_defs(id) ON DELETE CASCADE,
  provider_conn_id uuid REFERENCES user_provider_conns(id) ON DELETE SET NULL,
  device_name text NOT NULL,
  refresh_token_hash text NOT NULL,
  provider_type text NOT NULL,
  write_strategy text NOT NULL DEFAULT 'daily_subpage',
  external_target_id text,
  external_target_title text,
  runtime_cache jsonb NOT NULL DEFAULT '{}'::jsonb,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS device_bindings_owner_idx
  ON device_bindings(owner_user_id);

CREATE INDEX IF NOT EXISTS device_bindings_project_idx
  ON device_bindings(project_id);

CREATE TABLE IF NOT EXISTS note_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  binding_id uuid NOT NULL REFERENCES device_bindings(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  title text,
  blocks jsonb NOT NULL,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  external_page_id text,
  sync_status text NOT NULL DEFAULT 'queued',
  sync_error text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS note_entries_binding_idempotency_uidx
  ON note_entries(binding_id, idempotency_key);

CREATE INDEX IF NOT EXISTS note_entries_owner_created_idx
  ON note_entries(owner_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS outbox_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id uuid NOT NULL REFERENCES note_entries(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_conn_id uuid REFERENCES user_provider_conns(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  next_retry_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outbox_jobs_status_retry_idx
  ON outbox_jobs(status, next_retry_at);

CREATE TABLE IF NOT EXISTS media_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sha256 text NOT NULL,
  storage_driver text NOT NULL DEFAULT 'local',
  storage_key text NOT NULL UNIQUE,
  public_url text NOT NULL,
  mime_type text NOT NULL,
  size_bytes integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS media_assets_owner_sha_idx
  ON media_assets(owner_user_id, sha256);
