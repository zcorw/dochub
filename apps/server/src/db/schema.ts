import type { CanonicalBlock, DatabaseSchemaDef, EntryFields } from '@dochub/canonical-ast';
import { integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  pocketIdSub: text('pocket_id_sub').notNull().unique(),
  email: text('email'),
  displayName: text('display_name'),
  groups: jsonb('groups').$type<string[]>().notNull().default([]),
  timezone: text('timezone').notNull().default('UTC'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const projects = pgTable('projects', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectKey: text('project_key').notNull().unique(),
  name: text('name').notNull(),
  secretHash: text('secret_hash').notNull(),
  settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const slotDefs = pgTable(
  'slot_defs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    slotKey: text('slot_key').notNull(),
    displayName: text('display_name').notNull(),
    defaultStrategy: text('default_strategy').notNull().default('daily_subpage'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('slot_defs_project_slot_uidx').on(table.projectId, table.slotKey)],
);

export const userProviderConns = pgTable(
  'user_provider_conns',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    providerType: text('provider_type').notNull(),
    externalWorkspaceId: text('external_workspace_id').notNull(),
    externalWorkspaceName: text('external_workspace_name'),
    encryptedAccessToken: text('encrypted_access_token').notNull(),
    status: text('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('user_provider_conns_owner_ws_uidx').on(
      table.ownerUserId,
      table.providerType,
      table.externalWorkspaceId,
    ),
  ],
);

export const deviceBindings = pgTable('device_bindings', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerUserId: uuid('owner_user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  slotDefId: uuid('slot_def_id')
    .notNull()
    .references(() => slotDefs.id, { onDelete: 'cascade' }),
  providerConnId: uuid('provider_conn_id').references(() => userProviderConns.id, {
    onDelete: 'set null',
  }),
  deviceName: text('device_name').notNull(),
  refreshTokenHash: text('refresh_token_hash').notNull(),
  providerType: text('provider_type').notNull(),
  writeStrategy: text('write_strategy').notNull().default('daily_subpage'),
  externalTargetType: text('external_target_type').notNull().default('page'),
  externalTargetId: text('external_target_id'),
  externalTargetTitle: text('external_target_title'),
  runtimeCache: jsonb('runtime_cache').$type<Record<string, unknown>>().notNull().default({}),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const noteEntries = pgTable(
  'note_entries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    bindingId: uuid('binding_id')
      .notNull()
      .references(() => deviceBindings.id, { onDelete: 'cascade' }),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    idempotencyKey: text('idempotency_key').notNull(),
    title: text('title'),
    blocks: jsonb('blocks').$type<CanonicalBlock[]>().notNull(),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    fields: jsonb('fields').$type<EntryFields>().notNull().default({}),
    databaseSchema: jsonb('database_schema').$type<DatabaseSchemaDef | null>(),
    externalPageId: text('external_page_id'),
    syncStatus: text('sync_status').notNull().default('queued'),
    syncError: text('sync_error'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('note_entries_binding_idempotency_uidx').on(table.bindingId, table.idempotencyKey),
  ],
);

export const outboxJobs = pgTable('outbox_jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  entryId: uuid('entry_id')
    .notNull()
    .references(() => noteEntries.id, { onDelete: 'cascade' }),
  ownerUserId: uuid('owner_user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  providerConnId: uuid('provider_conn_id').references(() => userProviderConns.id, {
    onDelete: 'set null',
  }),
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const mediaAssets = pgTable('media_assets', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerUserId: uuid('owner_user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  sha256: text('sha256').notNull(),
  storageDriver: text('storage_driver').notNull().default('local'),
  storageKey: text('storage_key').notNull().unique(),
  publicUrl: text('public_url').notNull(),
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
