ALTER TABLE device_bindings
  ADD COLUMN IF NOT EXISTS external_target_type text NOT NULL DEFAULT 'page';

ALTER TABLE note_entries
  ADD COLUMN IF NOT EXISTS fields jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE note_entries
  ADD COLUMN IF NOT EXISTS database_schema jsonb;
