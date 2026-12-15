import { pgTable, text, integer, boolean, jsonb, timestamp, uniqueIndex } from "drizzle-orm/pg-core"
import type { Bot } from "@moyai/shared"

export const sessionsTable = pgTable("sessions", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  userId: text("user_id").notNull(),
  teamId: text("team_id"),
  folderId: text("folder_id"),
  parentSessionId: text("parent_session_id"),
  linkedFromSessionId: text("linked_from_session_id"),
  botId: text("bot_id"),
  isBotChat: boolean("is_bot_chat").notNull().default(false),
  createdBy: text("created_by").notNull().default("user"),
  parentContextRead: boolean("parent_context_read").notNull().default(false),
  automationId: text("automation_id"),
  taskKey: text("task_key"),
  harnessId: text("harness_id").notNull(),
  blueprintId: text("blueprint_id").notNull(),
  modelId: text("model_id").notNull(),
  runtimeProfile: text("runtime_profile").notNull().default("portable"),
  status: text("status").notNull().default("idle"),
  nativeSessionId: text("native_session_id"),
  sandboxId: text("sandbox_id"),
  sandboxEndpoint: text("sandbox_endpoint"),
  writerEpoch: integer("writer_epoch").notNull().default(0),
  latestCheckpointKey: text("latest_checkpoint_key"),
  latestEventSeq: integer("latest_event_seq").notNull().default(0),
  lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

export const runsTable = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    operationKey: text("operation_key").notNull(),
    status: text("status").notNull(),
    prompt: text("prompt").notNull(),
    harnessId: text("harness_id").notNull(),
    modelId: text("model_id").notNull(),
    sandboxId: text("sandbox_id"),
    writerEpoch: integer("writer_epoch").notNull(),
    traceId: text("trace_id"),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("runs_session_op_idx").on(t.sessionId, t.operationKey)],
)

export const sessionEventsTable = pgTable(
  "session_events",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    runId: text("run_id"),
    seq: integer("seq").notNull(),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull().$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("session_events_seq_idx").on(t.sessionId, t.seq)],
)

export const approvalsTable = pgTable("approvals", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  runId: text("run_id").notNull(),
  toolName: text("tool_name").notNull(),
  summary: text("summary").notNull(),
  input: jsonb("input").notNull().$type<Record<string, unknown>>(),
  status: text("status").notNull().default("pending"),
  decidedBy: text("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
})

export const botsTable = pgTable("bots", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  avatarIcon: text("avatar_icon").$type<Bot["avatarIcon"]>().notNull().default("bot"),
  avatarColor: text("avatar_color").$type<Bot["avatarColor"]>().notNull().default("violet"),
  ownerId: text("owner_id").notNull(),
  harnessId: text("harness_id").notNull().default("claude-code"),
  blueprintId: text("blueprint_id").notNull().default("portable-default"),
  modelId: text("model_id").notNull().default("gpt-6.2-sol"),
  systemPrompt: text("system_prompt").notNull().default(""),
  maxChildSessions: integer("max_child_sessions").notNull().default(5),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

export const automationsTable = pgTable("automations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  ownerId: text("owner_id").notNull(),
  botId: text("bot_id"),
  triggerType: text("trigger_type").notNull(),
  cronExpression: text("cron_expression"),
  webhookProvider: text("webhook_provider"),
  prompt: text("prompt").notNull(),
  harnessId: text("harness_id").notNull().default("claude-code"),
  blueprintId: text("blueprint_id").notNull().default("portable-default"),
  maxConcurrency: integer("max_concurrency").notNull().default(1),
  enabled: boolean("enabled").notNull().default(true),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

export const connectionsTable = pgTable("connections", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  scope: text("scope").notNull(),
  ownerId: text("owner_id").notNull(),
  displayName: text("display_name").notNull(),
  status: text("status").notNull().default("connected"),
  metadata: jsonb("metadata").notNull().$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

export const webhookDeliveriesTable = pgTable("webhook_deliveries", {
  deliveryId: text("delivery_id").primaryKey(),
  provider: text("provider").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
})

export const harnessesTable = pgTable("harnesses", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  version: text("version").notNull().default("1.0.0"),
  scope: text("scope").notNull().default("personal"),
  ownerId: text("owner_id"),
  flavor: text("flavor").notNull().default("custom"),
  adapterType: text("adapter_type").notNull().default("acp"),
  command: text("command").notNull(),
  args: jsonb("args").notNull().$type<string[]>().default([]),
  installScript: text("install_script").notNull().default(""),
  env: jsonb("env").notNull().$type<Record<string, string>>().default({}),
  disableNativeSubagents: boolean("disable_native_subagents").notNull().default(true),
  nativeStatePaths: jsonb("native_state_paths").notNull().$type<string[]>().default([]),
  capabilities: jsonb("capabilities").notNull().$type<Record<string, unknown>>().default({}),
  certified: boolean("certified").notNull().default(false),
  description: text("description").notNull().default(""),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

export const settingsTable = pgTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

export const BOOTSTRAP_SQL = `
CREATE TABLE IF NOT EXISTS gateway_grants (
  user_id TEXT PRIMARY KEY,
  encrypted TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  user_id TEXT NOT NULL,
  team_id TEXT,
  folder_id TEXT,
  parent_session_id TEXT,
  linked_from_session_id TEXT,
  bot_id TEXT,
  harness_id TEXT NOT NULL,
  blueprint_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  runtime_profile TEXT NOT NULL DEFAULT 'portable',
  status TEXT NOT NULL DEFAULT 'idle',
  native_session_id TEXT,
  sandbox_id TEXT,
  sandbox_endpoint TEXT,
  writer_epoch INTEGER NOT NULL DEFAULT 0,
  latest_checkpoint_key TEXT,
  latest_event_seq INTEGER NOT NULL DEFAULT 0,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS is_bot_chat BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS created_by TEXT NOT NULL DEFAULT 'user';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS parent_context_read BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS automation_id TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS task_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS sessions_bot_chat ON sessions(user_id, bot_id) WHERE is_bot_chat;
CREATE UNIQUE INDEX IF NOT EXISTS sessions_task_key ON sessions(task_key) WHERE task_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_bot_tasks ON sessions(bot_id) WHERE task_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_automation ON sessions(automation_id) WHERE automation_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  status TEXT NOT NULL,
  prompt TEXT NOT NULL,
  harness_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  sandbox_id TEXT,
  writer_epoch INTEGER NOT NULL,
  trace_id TEXT,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  UNIQUE(session_id, operation_key)
);
-- Rows are committed with the user action. Only the IDs cross the Temporal boundary.
CREATE TABLE IF NOT EXISTS session_commands (
  id TEXT PRIMARY KEY,
  seq BIGSERIAL UNIQUE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('turn', 'approval', 'interrupt')),
  user_id TEXT NOT NULL,
  team_id TEXT,
  delivered BOOLEAN NOT NULL DEFAULT FALSE,
  worker_id TEXT,
  restore BOOLEAN NOT NULL DEFAULT FALSE,
  submitted BOOLEAN NOT NULL DEFAULT FALSE,
  runner_cursor INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS interactive BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS login_revision TEXT;
ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS traceparent TEXT;
ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS tracestate TEXT;
CREATE INDEX IF NOT EXISTS session_commands_pending ON session_commands (session_id, seq) WHERE NOT delivered;
CREATE INDEX IF NOT EXISTS session_commands_run ON session_commands (run_id);
CREATE TABLE IF NOT EXISTS session_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(session_id, seq)
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  summary TEXT NOT NULL,
  input JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending',
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  avatar_icon TEXT NOT NULL DEFAULT 'bot',
  avatar_color TEXT NOT NULL DEFAULT 'violet',
  owner_id TEXT NOT NULL,
  harness_id TEXT NOT NULL DEFAULT 'claude-code',
  blueprint_id TEXT NOT NULL DEFAULT 'portable-default',
  model_id TEXT NOT NULL DEFAULT 'gpt-6.2-sol',
  system_prompt TEXT NOT NULL DEFAULT '',
  max_child_sessions INTEGER NOT NULL DEFAULT 5,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE bots ADD COLUMN IF NOT EXISTS avatar_icon TEXT NOT NULL DEFAULT 'bot';
ALTER TABLE bots ADD COLUMN IF NOT EXISTS avatar_color TEXT NOT NULL DEFAULT 'violet';
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  bot_id TEXT,
  trigger_type TEXT NOT NULL,
  cron_expression TEXT,
  webhook_provider TEXT,
  prompt TEXT NOT NULL,
  harness_id TEXT NOT NULL DEFAULT 'claude-code',
  blueprint_id TEXT NOT NULL DEFAULT 'portable-default',
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Deletion also needs a durable signal to remove the schedule in Temporal.
CREATE TABLE IF NOT EXISTS schedule_changes (
  automation_id TEXT PRIMARY KEY,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'connected',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS harnesses (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  scope TEXT NOT NULL DEFAULT 'personal',
  owner_id TEXT,
  flavor TEXT NOT NULL DEFAULT 'custom',
  adapter_type TEXT NOT NULL DEFAULT 'acp',
  command TEXT NOT NULL,
  args JSONB NOT NULL DEFAULT '[]'::jsonb,
  install_script TEXT NOT NULL DEFAULT '',
  env JSONB NOT NULL DEFAULT '{}'::jsonb,
  disable_native_subagents BOOLEAN NOT NULL DEFAULT TRUE,
  native_state_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  certified BOOLEAN NOT NULL DEFAULT FALSE,
  description TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`
