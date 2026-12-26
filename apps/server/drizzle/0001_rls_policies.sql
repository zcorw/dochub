-- Non-superuser role for strict Row-Level Security enforcement during user-scoped transactions
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dochub_rls_user') THEN
    CREATE ROLE dochub_rls_user NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO dochub_rls_user;
GRANT SELECT ON users, projects, slot_defs TO dochub_rls_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  user_provider_conns,
  device_bindings,
  note_entries,
  outbox_jobs,
  media_assets
TO dochub_rls_user;

-- Enable and force RLS on every user-owned table
ALTER TABLE user_provider_conns ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_provider_conns FORCE ROW LEVEL SECURITY;

ALTER TABLE device_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_bindings FORCE ROW LEVEL SECURITY;

ALTER TABLE note_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE note_entries FORCE ROW LEVEL SECURITY;

ALTER TABLE outbox_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_jobs FORCE ROW LEVEL SECURITY;

ALTER TABLE media_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_assets FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_provider_conns_owner_isolation ON user_provider_conns;
CREATE POLICY user_provider_conns_owner_isolation ON user_provider_conns
  USING (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

DROP POLICY IF EXISTS device_bindings_owner_isolation ON device_bindings;
CREATE POLICY device_bindings_owner_isolation ON device_bindings
  USING (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

DROP POLICY IF EXISTS note_entries_owner_isolation ON note_entries;
CREATE POLICY note_entries_owner_isolation ON note_entries
  USING (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

DROP POLICY IF EXISTS outbox_jobs_owner_isolation ON outbox_jobs;
CREATE POLICY outbox_jobs_owner_isolation ON outbox_jobs
  USING (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

DROP POLICY IF EXISTS media_assets_owner_isolation ON media_assets;
CREATE POLICY media_assets_owner_isolation ON media_assets
  USING (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
