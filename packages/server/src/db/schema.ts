import { pgTable, text, bigint, integer, boolean, jsonb, timestamp, uniqueIndex, primaryKey } from "drizzle-orm/pg-core"
import type { Automation, BoardStage, Bot, PermissionMode, Run, Session, UserRole } from "@moyai/shared"

// IANA zone names are plain identifiers, so they can be inlined into the
// bootstrap SQL below; anything unexpected falls back to UTC.
function serverTimezone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return /^[A-Za-z0-9_+/-]+$/.test(zone) ? zone : "UTC"
}

export const sessionsTable = pgTable("sessions", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  userId: text("user_id").notNull(),
  teamId: text("team_id"),
  titleEdited: boolean("title_edited").notNull().default(false),
  folderId: text("folder_id"),
  pinned: boolean("pinned").notNull().default(false),
  parentSessionId: text("parent_session_id"),
  linkedFromSessionId: text("linked_from_session_id"),
  botId: text("bot_id"),
  isBotChat: boolean("is_bot_chat").notNull().default(false),
  incognito: boolean("incognito").notNull().default(false),
  unpersonalized: boolean("unpersonalized").notNull().default(false),
  botChatModelOverride: boolean("bot_chat_model_override").notNull().default(false),
  automationId: text("automation_id"),
  taskKey: text("task_key"),
  harnessId: text("harness_id").notNull(),
  blueprintId: text("blueprint_id").notNull(),
  modelId: text("model_id").notNull(),
  reasoningEffort: text("reasoning_effort").$type<Session["reasoningEffort"]>(),
  runtimeProfile: text("runtime_profile").notNull().default("portable"),
  permissionMode: text("permission_mode").$type<PermissionMode>().notNull().default("yolo"),
  status: text("status").notNull().default("idle"),
  boardStage: text("board_stage").$type<BoardStage>(),
  needsYou: text("needs_you"),
  nextSteps: jsonb("next_steps").$type<string[]>(),
  activity: text("activity"),
  proof: text("proof"),
  // The run whose tool named the activity, so that run finishing clears it and a later run's is left alone.
  activityRunId: text("activity_run_id"),
  backlogDraft: jsonb("backlog_draft").$type<NonNullable<Session["backlogDraft"]>>(),
  nativeSessionId: text("native_session_id"),
  sandboxId: text("sandbox_id"),
  sandboxEndpoint: text("sandbox_endpoint"),
  sandboxBootId: text("sandbox_boot_id"),
  workspaceRestartNotice: text("workspace_restart_notice"),
  writerEpoch: integer("writer_epoch").notNull().default(0),
  checkpointStartedAt: timestamp("checkpoint_started_at", { withTimezone: true }),
  checkpointAfterFailure: boolean("checkpoint_after_failure").notNull().default(false),
  checkpointKeepsSandbox: boolean("checkpoint_keeps_sandbox").notNull().default(false),
  liveSaveRefusedFor: text("live_save_refused_for"),
  idleCheckpointRetry: jsonb("idle_checkpoint_retry").$type<NonNullable<Session["idleCheckpointRetry"]>>(),
  latestCheckpointKey: text("latest_checkpoint_key"),
  checkpointNativeSessionId: text("checkpoint_native_session_id"),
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
    initiatorUserId: text("initiator_user_id"),
    initiatorSource: text("initiator_source").$type<Run["initiatorSource"]>().notNull().default("system"),
    status: text("status").notNull(),
    prompt: text("prompt").notNull(),
    harnessId: text("harness_id").notNull(),
    modelId: text("model_id").notNull(),
    reasoningEffort: text("reasoning_effort").$type<Run["reasoningEffort"]>(),
    sandboxId: text("sandbox_id"),
    writerEpoch: integer("writer_epoch").notNull(),
    traceId: text("trace_id"),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    executingAt: timestamp("executing_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    ttfrObservations: jsonb("ttfr_observations").$type<string[]>().notNull().default([]),
    githubPermissionDenials: jsonb("github_permission_denials").$type<Record<string, string>>().notNull().default({}),
    slackChannelDenials: jsonb("slack_channel_denials").$type<Record<string, string>>().notNull().default({}),
    moyaiApiDenials: jsonb("moyai_api_denials").notNull().default({}),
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
  // The decider chose Always allow; durable delivery forwards it to the runner.
  always: boolean("always").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
})

export const botsTable = pgTable("bots", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  avatarIcon: text("avatar_icon").$type<Bot["avatarIcon"]>().notNull().default("moyai"),
  avatarColor: text("avatar_color").$type<Bot["avatarColor"]>().notNull().default("original"),
  ownerId: text("owner_id").notNull(),
  visibility: text("visibility").$type<NonNullable<Bot["visibility"]>>().notNull().default("private"),
  chatGuests: jsonb("chat_guests").$type<NonNullable<Bot["chatGuests"]>>().notNull().default([]),
  sharedTeamIds: text("shared_team_ids").array().notNull().default([]),
  sharedOrganizationId: text("shared_organization_id"),
  workspaceEdit: jsonb("workspace_edit").$type<NonNullable<Bot["workspaceEdit"]>>(),
  incognito: boolean("incognito").notNull().default(false),
  mcpAccess: jsonb("mcp_access").$type<NonNullable<Bot["mcpAccess"]>>().notNull().default("all"),
  harnessId: text("harness_id").notNull().default("claude-code"),
  blueprintId: text("blueprint_id").notNull().default("portable-default"),
  modelId: text("model_id").notNull().default("anthropic/claude-fable-5"),
  systemPrompt: text("system_prompt").notNull().default(""),
  maxChildSessions: integer("max_child_sessions").notNull().default(5),
  githubIdentity: text("github_identity").$type<NonNullable<Bot["githubIdentity"]>>().notNull().default("owner"),
  schedulePaused: boolean("schedule_paused").notNull().default(false),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

export const automationsTable = pgTable("automations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  ownerId: text("owner_id").notNull(),
  visibility: text("visibility").$type<Automation["visibility"]>().notNull().default("private"),
  teamIds: text("team_ids").array().notNull().default([]),
  organizationId: text("organization_id"),
  sharedBy: text("shared_by"),
  editedBy: text("edited_by"),
  botId: text("bot_id"),
  triggerType: text("trigger_type").notNull(),
  cronExpression: text("cron_expression"),
  timezone: text("timezone").notNull().default("UTC"),
  webhookProvider: text("webhook_provider"),
  triggerFilter: jsonb("trigger_filter").$type<Record<string, unknown> | null>(),
  webhookToken: text("webhook_token"),
  prompt: text("prompt").notNull(),
  conditionScript: text("condition_script"),
  harnessId: text("harness_id").notNull().default("claude-code"),
  modelId: text("model_id"),
  reasoningEffort: text("reasoning_effort").$type<Automation["reasoningEffort"]>(),
  blueprintId: text("blueprint_id").notNull().default("portable-default"),
  maxConcurrency: integer("max_concurrency").notNull().default(1),
  enabled: boolean("enabled").notNull().default(true),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  lastRunSessionId: text("last_run_session_id"),
  lastRunStatus: text("last_run_status"),
  lastRunError: text("last_run_error"),
  lastAttempt: bigint("last_attempt", { mode: "number" }).notNull().default(0),
  lastStartError: text("last_start_error"),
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

export const sessionPullRequestsTable = pgTable(
  "session_pull_requests",
  {
    repository: text("repository").notNull(),
    prNumber: integer("pr_number").notNull(),
    sessionId: text("session_id").notNull(),
    // Every session that ever published this pull request, so follow-up sessions keep their link
    // after a newer session takes over session_id.
    sessionIds: text("session_ids").array().notNull().default([]),
    branch: text("branch").notNull(),
    headSha: text("head_sha").notNull(),
    status: text("status").notNull().default("open"),
    closeCheckAt: timestamp("close_check_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.repository, t.prNumber] })],
)

export const webhookDeliveriesTable = pgTable("webhook_deliveries", {
  deliveryId: text("delivery_id").primaryKey(),
  provider: text("provider").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
})

export const usersTable = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  name: text("name").notNull(),
  role: text("role").notNull().$type<UserRole>(),
  teamId: text("team_id"),
  passwordHash: text("password_hash"),
  disabled: boolean("disabled").notNull().default(false),
  sessionEpoch: integer("session_epoch").notNull().default(0),
  grantIds: text("grant_ids").array().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }),
  emailVerified: boolean("email_verified"),
})

export const appSettingsTable = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull().$type<Record<string, unknown>>(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

export const sandboxPluginsTable = pgTable("sandbox_plugins", {
  id: text("id").primaryKey(),
  plugin: jsonb("plugin").notNull().$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

// Each statement runs in its own implicit transaction. A single multi-statement
// batch would hold every acquired lock until the whole batch commits; its
// ALTER/CREATE INDEX statements then deadlock against application transactions
// that already hold a lock on a later table and next read an earlier one.
export const CHECKPOINT_SCHEMA_STATEMENTS: readonly string[] = [
`-- Checkpoint relay archives: one manifest per key, bytes in ordered ~1 MiB chunks. A replacement
-- writes a new generation and swaps the manifest in the same transaction that removes the old one.
CREATE TABLE IF NOT EXISTS checkpoint_archives (
  key TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  bytes BIGINT NOT NULL,
  chunks INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
)`,
`CREATE TABLE IF NOT EXISTS checkpoint_chunks (
  key TEXT NOT NULL,
  generation TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (key, generation, seq)
)`,
`CREATE INDEX IF NOT EXISTS checkpoint_archives_created ON checkpoint_archives (created_at)`,
]

export const BOOTSTRAP_STATEMENTS: readonly string[] = [
`CREATE TABLE IF NOT EXISTS sandbox_warm_demand (
  pool TEXT PRIMARY KEY,
  allocations TIMESTAMPTZ[] NOT NULL
)`,
...CHECKPOINT_SCHEMA_STATEMENTS,
`CREATE TABLE IF NOT EXISTS sandbox_warm_slots (
  pool TEXT NOT NULL,
  slot INTEGER NOT NULL,
  owner TEXT NOT NULL,
  replica TEXT NOT NULL,
  compatibility TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  available_until TIMESTAMPTZ,
  sandbox_id TEXT,
  PRIMARY KEY (pool, slot)
)`,
`CREATE TABLE IF NOT EXISTS sandbox_warm_generations (
  pool TEXT NOT NULL,
  compatibility TEXT NOT NULL,
  generation BIGINT GENERATED ALWAYS AS IDENTITY,
  last_seen_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (pool, compatibility)
)`,
`ALTER TABLE sandbox_warm_generations ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ`,
`CREATE TABLE IF NOT EXISTS sandbox_warm_cleanup (
  pool TEXT NOT NULL,
  owner TEXT NOT NULL,
  slot INTEGER NOT NULL,
  sandbox_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  retry_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  PRIMARY KEY (pool, owner)
)`,
`CREATE TABLE IF NOT EXISTS gateway_grants (
  user_id TEXT PRIMARY KEY,
  encrypted TEXT NOT NULL
)`,
`CREATE TABLE IF NOT EXISTS sessions (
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
)`,
`CREATE TABLE IF NOT EXISTS session_folders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  UNIQUE (user_id, name)
)`,
`ALTER TABLE session_folders ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS board_stage TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS needs_you TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS next_steps JSONB`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS activity TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS proof TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS activity_run_id TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS backlog_draft JSONB`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS title_edited BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_user_message JSONB`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS is_bot_chat BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS incognito BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS unpersonalized BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS bot_chat_model_override BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS automation_id TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS task_key TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS checkpoint_started_at TIMESTAMPTZ`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS checkpoint_after_failure BOOLEAN NOT NULL DEFAULT FALSE`,
`CREATE OR REPLACE FUNCTION clear_session_checkpoint_start() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.checkpoint_started_at := NULL;
  RETURN NEW;
END;
$$`,
`CREATE OR REPLACE TRIGGER clear_session_checkpoint_start
  BEFORE UPDATE OF status ON sessions FOR EACH ROW
  WHEN (OLD.status = 'checkpointing' AND NEW.status <> 'checkpointing' AND NEW.checkpoint_started_at IS NOT NULL)
  EXECUTE FUNCTION clear_session_checkpoint_start()`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS checkpoint_native_session_id TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS sandbox_boot_id TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS idle_checkpoint_retry JSONB`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS checkpoint_keeps_sandbox BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS live_save_refused_for TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS workspace_restart_notice TEXT`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE`,
// Dot chats, and the sessions they started, become incognito once. Only the chats themselves are pinned.
`WITH RECURSIVE dot AS (
  SELECT id FROM sessions WHERE id LIKE 'sess-dot-%' AND NOT incognito
  UNION SELECT child.id FROM sessions child JOIN dot ON dot.id IN (child.parent_session_id, child.linked_from_session_id)
)
UPDATE sessions SET incognito = TRUE, pinned = pinned OR id LIKE 'sess-dot-%' WHERE id IN (SELECT id FROM dot)`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS permission_mode TEXT NOT NULL DEFAULT 'yolo'`,
`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reasoning_effort TEXT`,
`CREATE UNIQUE INDEX IF NOT EXISTS sessions_bot_chat ON sessions(user_id, bot_id) WHERE is_bot_chat`,
`CREATE UNIQUE INDEX IF NOT EXISTS sessions_task_key ON sessions(task_key) WHERE task_key IS NOT NULL`,
`CREATE INDEX IF NOT EXISTS sessions_bot_tasks ON sessions(bot_id) WHERE task_key IS NOT NULL`,
`CREATE INDEX IF NOT EXISTS sessions_automation ON sessions(automation_id) WHERE automation_id IS NOT NULL`,
`CREATE TABLE IF NOT EXISTS session_wakeups (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  due_at TIMESTAMPTZ,
  pull_request TEXT,
  payload JSONB NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS session_wakeups_due ON session_wakeups(due_at) WHERE due_at IS NOT NULL`,
`CREATE INDEX IF NOT EXISTS session_wakeups_session ON session_wakeups(session_id)`,
`CREATE INDEX IF NOT EXISTS session_wakeups_pr ON session_wakeups(pull_request) WHERE pull_request IS NOT NULL`,
`CREATE INDEX IF NOT EXISTS session_wakeups_ci ON session_wakeups(split_part(pull_request, '#', 1)) WHERE payload->'watch'->>'event' = 'ci_completed'`,
`CREATE TABLE IF NOT EXISTS session_goals (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  payload JSONB NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS session_goals_state ON session_goals(state)`,
// One row per person, session and direction: asking the same person again replaces their row.
`CREATE TABLE IF NOT EXISTS session_notifications (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('asked', 'replied')),
  event_seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ,
  answered_at TIMESTAMPTZ,
  UNIQUE (session_id, recipient_id, actor_id, kind)
)`,
`CREATE INDEX IF NOT EXISTS session_notifications_recipient ON session_notifications(recipient_id, created_at DESC)`,
`CREATE TABLE IF NOT EXISTS session_attachments (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  reference TEXT NOT NULL,
  id UUID NOT NULL UNIQUE,
  size BIGINT NOT NULL,
  chunks INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, reference)
)`,
`CREATE TABLE IF NOT EXISTS session_attachment_chunks (
  attachment_id UUID NOT NULL REFERENCES session_attachments(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (attachment_id, seq)
)`,
`CREATE TABLE IF NOT EXISTS web_uploads (
  storage_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id UUID NOT NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  team_id TEXT,
  name TEXT NOT NULL,
  size BIGINT NOT NULL,
  chunks INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
`CREATE TABLE IF NOT EXISTS web_upload_chunks (
  storage_id UUID NOT NULL REFERENCES web_uploads(storage_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (storage_id, seq)
)`,
`CREATE INDEX IF NOT EXISTS web_uploads_session ON web_uploads(session_id, id)`,
`CREATE INDEX IF NOT EXISTS web_uploads_id ON web_uploads(id)`,
`ALTER TABLE web_uploads ADD COLUMN IF NOT EXISTS staged BOOLEAN NOT NULL DEFAULT false`,
`CREATE TABLE IF NOT EXISTS session_images (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  bytes BYTEA NOT NULL,
  PRIMARY KEY (session_id, name)
)`,
`CREATE TABLE IF NOT EXISTS session_local_handoffs (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  head_commit TEXT NOT NULL,
  bytes BYTEA NOT NULL,
  PRIMARY KEY (session_id, run_id)
)`,
`CREATE TABLE IF NOT EXISTS session_media (
  storage_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  blob_id UUID NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  request_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size BIGINT NOT NULL,
  chunks INTEGER,
  published BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, name),
  UNIQUE (session_id, request_key)
)`,
`CREATE TABLE IF NOT EXISTS session_media_chunks (
  storage_id UUID NOT NULL REFERENCES session_media(storage_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (storage_id, seq)
)`,
`CREATE INDEX IF NOT EXISTS session_media_created ON session_media(created_at)`,
`CREATE INDEX IF NOT EXISTS session_media_blob ON session_media(blob_id)`,
`CREATE INDEX IF NOT EXISTS sessions_latest_checkpoint ON sessions (latest_checkpoint_key) WHERE latest_checkpoint_key IS NOT NULL`,
`CREATE TABLE IF NOT EXISTS runs (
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
)`,
`ALTER TABLE runs ADD COLUMN IF NOT EXISTS reasoning_effort TEXT`,
`ALTER TABLE runs ADD COLUMN IF NOT EXISTS relay_activity_expires_at TIMESTAMPTZ`,
`ALTER TABLE runs ADD COLUMN IF NOT EXISTS initiator_user_id TEXT`,
// CONCURRENTLY so upgrading a deployment with a large runs table doesn't block new turns.
// Bootstrap runs each statement in its own implicit transaction, which CONCURRENTLY needs.
// bootstrapSchema drops an invalid copy left by an interrupted build before this runs.
`CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_started_at ON runs (started_at)`,
`ALTER TABLE runs ADD COLUMN IF NOT EXISTS initiator_source TEXT NOT NULL DEFAULT 'system'`,
`ALTER TABLE runs ADD COLUMN IF NOT EXISTS ttfr_observations JSONB NOT NULL DEFAULT '[]'::jsonb`,
`ALTER TABLE runs ADD COLUMN IF NOT EXISTS github_permission_denials JSONB NOT NULL DEFAULT '{}'::jsonb`,
`ALTER TABLE runs ADD COLUMN IF NOT EXISTS slack_channel_denials JSONB NOT NULL DEFAULT '{}'::jsonb`,
`ALTER TABLE runs ADD COLUMN IF NOT EXISTS moyai_api_denials JSONB NOT NULL DEFAULT '{}'::jsonb`,
`ALTER TABLE runs ADD COLUMN IF NOT EXISTS executing_at TIMESTAMPTZ`,
`-- Rows are committed with the user action. Only the IDs cross the Temporal boundary.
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
)`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS interactive BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS login_revision TEXT`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS queued_login_revision TEXT`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS traceparent TEXT`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS tracestate TEXT`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS turn_admission_scope TEXT`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS admission_failures INTEGER NOT NULL DEFAULT 0`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS workflow_run_id TEXT`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS reconcile_after TIMESTAMPTZ`,
`CREATE INDEX IF NOT EXISTS session_commands_reconcile ON session_commands (reconcile_after NULLS FIRST, seq)
  WHERE delivered AND kind = 'turn'`,
`ALTER TABLE session_commands ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`,
`CREATE INDEX IF NOT EXISTS session_commands_pending ON session_commands (session_id, seq) WHERE NOT delivered`,
`CREATE INDEX IF NOT EXISTS session_commands_run ON session_commands (run_id)`,
`CREATE INDEX IF NOT EXISTS session_commands_turn_order ON session_commands (session_id, seq) WHERE kind = 'turn'`,
`CREATE INDEX IF NOT EXISTS session_commands_turn_recovery ON session_commands (seq)
  WHERE kind = 'turn' AND delivered AND NOT submitted`,
`CREATE TABLE IF NOT EXISTS session_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(session_id, seq)
)`,
`CREATE INDEX IF NOT EXISTS session_events_transcript_run ON session_events (session_id, run_id, kind, seq)
  WHERE run_id IS NOT NULL AND kind IN ('user_message', 'assistant_message')`,
`WITH legacy_turns AS (
  SELECT DISTINCT ON (run.id) run.id, command.user_id, event.payload
  FROM runs run
  JOIN session_commands command ON command.run_id = run.id AND command.session_id = run.session_id
    AND command.kind = 'turn'
  JOIN session_events event ON event.run_id = run.id AND event.session_id = run.session_id
    AND event.kind = 'user_message'
  WHERE run.initiator_user_id IS NULL AND run.initiator_source = 'system'
    AND run.finished_at IS NULL AND run.status IN ('queued', 'running', 'waiting_approval')
  ORDER BY run.id, event.seq, command.seq
)
UPDATE runs run
SET initiator_user_id = legacy.user_id,
    initiator_source = 'slack'
FROM legacy_turns legacy
WHERE run.id = legacy.id AND run.initiator_user_id IS NULL AND run.initiator_source = 'system'
  AND run.finished_at IS NULL AND run.status IN ('queued', 'running', 'waiting_approval')
  AND legacy.payload->>'userId' = legacy.user_id
  AND legacy.payload->'background' IS DISTINCT FROM 'true'::jsonb
  AND legacy.payload->'automatic' IS DISTINCT FROM 'true'::jsonb
  AND NOT legacy.payload ? 'taskOrigin'
  AND legacy.payload->'source'->>'kind' = 'slack'
  AND NULLIF(legacy.payload->'source'->>'linkId', '') IS NOT NULL
  AND NULLIF(legacy.payload->'source'->>'senderId', '') IS NOT NULL
  AND (legacy.payload->'source'->>'ownerId' IS NULL
    OR legacy.payload->'source'->>'ownerId' = legacy.payload->'source'->>'senderId')`,
`CREATE INDEX IF NOT EXISTS runs_initiator ON runs (initiator_user_id, session_id) WHERE initiator_user_id IS NOT NULL`,
`CREATE INDEX IF NOT EXISTS sessions_linked_from ON sessions (linked_from_session_id) WHERE linked_from_session_id IS NOT NULL`,
// People who added someone else's session to their own sidebar. The owner's pin stays on the session.
`CREATE TABLE IF NOT EXISTS session_members (
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  pinned BOOLEAN NOT NULL,
  PRIMARY KEY (user_id, session_id)
)`,
`CREATE INDEX IF NOT EXISTS session_members_session ON session_members (session_id)`,
`CREATE TABLE IF NOT EXISTS request_budgets (
  subject TEXT NOT NULL,
  bucket TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY (subject, bucket)
)`,
`CREATE INDEX IF NOT EXISTS request_budgets_window ON request_budgets (window_start)`,
`CREATE TABLE IF NOT EXISTS consumed_preview_tickets (
  nonce TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
)`,
`CREATE INDEX IF NOT EXISTS consumed_preview_tickets_expiry ON consumed_preview_tickets (expires_at)`,
`CREATE INDEX IF NOT EXISTS session_events_preview_id ON session_events ((payload->>'id'))
WHERE kind = 'preview_published'`,
`CREATE INDEX IF NOT EXISTS session_events_publications ON session_events (session_id, seq)
WHERE kind IN ('artifact_published', 'preview_published')`,
`DROP TABLE IF EXISTS session_feedback`,
// The first event of each tool call and skill load, without its payload, so Usage counts calls
// without reading transcripts. countToolUse fills it in; session_tool_use_progress holds the last
// event folded in per session. Like the events, rows outlive their session.
`CREATE TABLE IF NOT EXISTS session_tool_use (
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  call_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (session_id, kind, call_id)
)`,
`CREATE TABLE IF NOT EXISTS session_tool_use_progress (
  session_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL
)`,
`CREATE TABLE IF NOT EXISTS approvals (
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
)`,
`ALTER TABLE approvals ADD COLUMN IF NOT EXISTS always BOOLEAN NOT NULL DEFAULT FALSE`,
// Opening a session lists its approvals. The table holds every session's, so it is found by session.
`CREATE INDEX IF NOT EXISTS approvals_session ON approvals (session_id)`,
`CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  avatar_icon TEXT NOT NULL DEFAULT 'moyai',
  avatar_color TEXT NOT NULL DEFAULT 'original',
  owner_id TEXT NOT NULL,
  harness_id TEXT NOT NULL DEFAULT 'claude-code',
  blueprint_id TEXT NOT NULL DEFAULT 'portable-default',
  model_id TEXT NOT NULL DEFAULT 'anthropic/claude-fable-5',
  system_prompt TEXT NOT NULL DEFAULT '',
  max_child_sessions INTEGER NOT NULL DEFAULT 5,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS avatar_icon TEXT NOT NULL DEFAULT 'moyai'`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'private'`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS chat_guests JSONB NOT NULL DEFAULT '[]'::jsonb`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS workspace_edit JSONB`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS incognito BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS mcp_access JSONB NOT NULL DEFAULT '"all"'::jsonb`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS avatar_color TEXT NOT NULL DEFAULT 'original'`,
`ALTER TABLE bots ALTER COLUMN avatar_icon SET DEFAULT 'moyai', ALTER COLUMN avatar_color SET DEFAULT 'original'`,
`ALTER TABLE bots ALTER COLUMN model_id SET DEFAULT 'anthropic/claude-fable-5'`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS github_identity TEXT NOT NULL DEFAULT 'owner'`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS schedule_paused BOOLEAN NOT NULL DEFAULT FALSE`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS shared_team_ids TEXT[] NOT NULL DEFAULT '{}'`,
`ALTER TABLE bots ADD COLUMN IF NOT EXISTS shared_organization_id TEXT`,
`CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  bot_id TEXT,
  trigger_type TEXT NOT NULL,
  cron_expression TEXT,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  webhook_provider TEXT,
  trigger_filter JSONB,
  webhook_token TEXT,
  prompt TEXT NOT NULL,
  harness_id TEXT NOT NULL DEFAULT 'claude-code',
  blueprint_id TEXT NOT NULL DEFAULT 'portable-default',
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  last_run_session_id TEXT,
  last_run_status TEXT,
  last_run_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
// Preserve server-local cron schedules when upgrading directly. Reset the
// default for new rows in the same transaction.
`DO $tz$ BEGIN
  ALTER TABLE automations ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT '${serverTimezone()}';
  ALTER TABLE automations ALTER COLUMN timezone SET DEFAULT 'UTC';
END $tz$`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS last_run_session_id TEXT`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS last_run_status TEXT`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS last_run_error TEXT`,
`CREATE SEQUENCE IF NOT EXISTS automation_attempt_seq`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS last_attempt BIGINT NOT NULL DEFAULT 0`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS last_start_error TEXT`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS trigger_filter JSONB`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS webhook_token TEXT`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS condition_script TEXT`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS model_id TEXT`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS reasoning_effort TEXT`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'private'`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS team_ids TEXT[] NOT NULL DEFAULT '{}'`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS organization_id TEXT`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS shared_by TEXT`,
`ALTER TABLE automations ADD COLUMN IF NOT EXISTS edited_by TEXT`,
`-- Deletion also needs a durable signal to remove the schedule in Temporal.
CREATE TABLE IF NOT EXISTS schedule_changes (
  automation_id TEXT PRIMARY KEY,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
// #1334 (3dc0cc28) initially added the column with a UTC default. Only
// untouched schedules predating that merge can be repaired unambiguously.
// Preserve the revision so in-flight one-time deliveries remain valid.
`WITH repaired AS (
  UPDATE automations SET timezone = '${serverTimezone()}'
  WHERE trigger_type = 'cron' AND timezone = 'UTC' AND '${serverTimezone()}' <> 'UTC'
    AND updated_at < TIMESTAMPTZ '2026-12-18 07:02:50+00'
  RETURNING id
)
INSERT INTO schedule_changes (automation_id) SELECT id FROM repaired
ON CONFLICT (automation_id) DO UPDATE SET changed_at = now()`,
`CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'connected',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
`CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  team_id TEXT,
  password_hash TEXT,
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  session_epoch INTEGER NOT NULL DEFAULT 0,
  grant_ids TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_sign_in_at TIMESTAMPTZ
)`,
`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN`,
`CREATE UNIQUE INDEX IF NOT EXISTS users_password_email ON users (lower(email)) WHERE password_hash IS NOT NULL`,
`CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
`CREATE TABLE IF NOT EXISTS web_assets (
  path TEXT PRIMARY KEY,
  body BYTEA NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
`CREATE TABLE IF NOT EXISTS sandbox_plugins (
  id TEXT PRIMARY KEY,
  plugin JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
`CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
`CREATE TABLE IF NOT EXISTS session_pull_requests (
  repository TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  branch TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (repository, pr_number)
)`,
`CREATE INDEX IF NOT EXISTS session_pull_requests_session ON session_pull_requests (session_id)`,
`ALTER TABLE session_pull_requests ADD COLUMN IF NOT EXISTS close_check_at TIMESTAMPTZ`,
`ALTER TABLE session_pull_requests ADD COLUMN IF NOT EXISTS session_ids TEXT[] NOT NULL DEFAULT '{}'`,
`CREATE INDEX IF NOT EXISTS session_pull_requests_close_check ON session_pull_requests (close_check_at, repository, pr_number)
  WHERE close_check_at IS NOT NULL`,
`CREATE INDEX IF NOT EXISTS session_pull_requests_open_check ON session_pull_requests (updated_at)
  WHERE close_check_at IS NULL AND status IN ('open', 'clean')`,
`CREATE TABLE IF NOT EXISTS outcomes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  statement TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  automation_id TEXT,
  cron_expression TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
`CREATE INDEX IF NOT EXISTS outcomes_owner ON outcomes (owner_id)`,
`CREATE TABLE IF NOT EXISTS outcome_posts (
  id TEXT PRIMARY KEY,
  outcome_id TEXT NOT NULL REFERENCES outcomes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  metric_id TEXT,
  session_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
`CREATE INDEX IF NOT EXISTS outcome_posts_outcome ON outcome_posts (outcome_id, created_at DESC, id DESC)`,
`DELETE FROM app_settings WHERE key = 'hindsight_memory'`,
`CREATE TABLE IF NOT EXISTS page_usage (
  day DATE NOT NULL,
  page TEXT NOT NULL,
  views INTEGER NOT NULL,
  visitors INTEGER NOT NULL,
  PRIMARY KEY (day, page)
)`,
// Work already counted toward an outcome, so counting the same work again changes nothing.
`CREATE TABLE IF NOT EXISTS outcome_counts (
  outcome_id TEXT NOT NULL REFERENCES outcomes(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  PRIMARY KEY (outcome_id, key)
)`,
// An outcome no longer needs a schedule. Its old check-in prompts named two
// tools that are gone, so drop just those lines and keep any edits.
`ALTER TABLE outcomes ALTER COLUMN cron_expression DROP NOT NULL`,
`UPDATE automations SET prompt = REPLACE(REPLACE(prompt,
  E'\\nKeep one to three simple dashboards current with upsert_dashboard so a person can see how it''s going at a glance.', ''),
  E'\\nPost to your feed with post_feed when there''s something worth saying: what you did, what you''re seeing, what''s blocking you, or what you learned. Keep posts short and specific.', '')
  WHERE (prompt LIKE '%upsert_dashboard%' OR prompt LIKE '%post_feed%') AND id IN (SELECT automation_id FROM outcomes)`,
]
