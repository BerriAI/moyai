import { z } from "zod"
import { ReasoningEffortSchema } from "./model-policy.js"
import type { ArtifactPublication, PreviewPublication } from "./publications.js"
import type { Approval, RunStatus, Session, SessionPullRequestSummary } from "./sessions.js"

export const IntegrationProviderSchema = z.enum(["slack", "webhook"])
export type IntegrationProvider = z.infer<typeof IntegrationProviderSchema>
/** What starts a webhook automation: a Slack mention, its own webhook URL, or a Moyai GitHub App event. */
export const AutomationWebhookProviderSchema = z.enum(["slack", "webhook", "github"])
export type AutomationWebhookProvider = z.infer<typeof AutomationWebhookProviderSchema>

export const GatewayMcpServerSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string().optional(),
  transport: z.string().optional(),
  description: z.string().optional(),
  /** The gateway's auth scheme for this server, e.g. "oauth2", when it reports one. */
  authType: z.string().optional(),
  byok: z.boolean().optional(),
  /** This account's authorization state, for servers whose authType needs a per-user sign-in. */
  authStatus: z.enum(["connected", "needs_auth", "expired"]).optional(),
  logoUrl: z.string().optional(),
  /** From the gateway catalog, when the server matches an entry. */
  category: z.string().optional(),
  /** simple-icons slug from the gateway catalog. */
  icon: z.string().optional(),
  // Per-user gateway connection state. "needed" means the user has not
  // connected this server on the gateway, so its tools are left out of
  // sessions. Absent for servers without per-user auth or when unknown.
  userConnection: z.enum(["connected", "needed"]).optional(),
  /**
   * Catalog name of a server nobody can sign in to until an admin adds its
   * OAuth client. The gateway reports it to admins only, so absent can also
   * mean "not allowed to know".
   */
  needsOAuthClient: z.string().optional(),
})
export type GatewayMcpServer = z.infer<typeof GatewayMcpServerSchema>

/** Gateway auth schemes that need a per-user OAuth sign-in before the server's tools work. */
export function mcpAuthTypeNeedsUserOAuth(authType?: string): boolean {
  return authType === "oauth2" || authType === "oauth"
}

export const GitHubRepositorySchema = z.object({
  id: z.string(),
  name: z.string(),
  fullName: z.string(),
  description: z.string(),
  htmlUrl: z.string().url(),
  cloneUrl: z.string().url(),
  defaultBranch: z.string(),
  private: z.boolean(),
  archived: z.boolean(),
})
export type GitHubRepository = z.infer<typeof GitHubRepositorySchema>

export const GitHubStatusSchema = z.object({
  configured: z.boolean(),
  organization: z.string().nullable(),
  installed: z.boolean(),
  suspended: z.boolean(),
  installUrl: z.string().nullable(),
  manageUrl: z.string().url().nullable(),
  repositorySelection: z.enum(["all", "selected"]).nullable(),
  managedApp: z.boolean().optional(),
  canManage: z.boolean().optional(),
  organizations: z.array(z.string()).optional(),
  accountLinkAvailable: z.boolean().optional(),
  linkedAccount: z.string().nullable().optional(),
  permissions: z.object({
    contents: z.enum(["none", "read", "write"]),
    pullRequests: z.enum(["none", "read", "write"]),
  }).nullable(),
})
export type GitHubStatus = z.infer<typeof GitHubStatusSchema>

export const CredentialScopeSchema = z.enum(["org", "user", "session"])
export type CredentialScope = z.infer<typeof CredentialScopeSchema>

export const ConnectionSchema = z.object({
  id: z.string(),
  provider: IntegrationProviderSchema,
  scope: CredentialScopeSchema,
  ownerId: z.string(),
  displayName: z.string(),
  status: z.enum(["connected", "disconnected", "error"]).default("connected"),
  metadata: z.record(z.unknown()).default({}),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Connection = z.infer<typeof ConnectionSchema>

export const botAvatarPresets = [
  "moyai", "bot", "fox", "owl", "frog", "rabbit", "penguin", "cat", "bear", "chick", "axolotl", "mushroom",
] as const

export type BotAvatarPreset = typeof botAvatarPresets[number]
export const botAvatarColors = ["original", "violet", "blue", "teal", "amber", "rose", "slate"] as const
// Groups means the gateway teams or the organization named on the bot. The other
// shared values predate it: the owner's Moyai team, and everyone in the workspace.
// Groups edit and public also let those people edit general settings and pause scheduled runs.
export const BotVisibility = z.enum(["private", "groups", "groups_edit", "team", "organization", "public"])
export type BotChatAccessChange = { addEmail: string } | { removeUserId: string } | { removeEveryone: true }
/** Someone a bot can be shared with. */
export interface WorkspacePerson { name: string; email: string }
/** The gateway teams and organizations a person belongs to, which are what they can share with. */
export interface SharingGroups { teams: { id: string; name: string }[]; organizations: { id: string; name: string }[] }
export const SharedTeamIds = z.array(z.string().min(1).max(255)).max(200)
export const SharedOrganizationId = z.string().min(1).max(255).nullable()

// Each ID must be one value in the gateway's comma-separated x-mcp-servers header.
export function isMcpHeaderId(id: string) {
  return id.length > 0 && id.trim() === id && !id.includes(",") && !/[^ -~]/.test(id)
}
export const McpServerId = z.string().max(256).refine(isMcpHeaderId)
export const MAX_MCP_TOOLS_PER_SERVER = 5000
// Gateway dispatchers accept another tool name as input, so selecting one
// would bypass an individual tool selection.
const dispatchers = new Set(["mcp_tool_call", "call_tool"])
export const BotMcpToolName = z.string().min(1).max(512).refine(name => name === name.trim() && !dispatchers.has(name))
// Manual access is a snapshot of exact gateway tool names. An empty selection grants nothing.
export const BotMcpAccessSchema = z.union([
  z.literal("all"),
  z.array(z.object({
    serverId: McpServerId,
    tools: z.array(BotMcpToolName).min(1).max(MAX_MCP_TOOLS_PER_SERVER),
  }).strict()).max(500).refine(entries => {
    const names = entries.flatMap(entry => entry.tools)
    return new Set(entries.map(entry => entry.serverId)).size === entries.length && new Set(names).size === names.length
  }, "Select each MCP server and tool only once."),
])
export type BotMcpAccess = z.infer<typeof BotMcpAccessSchema>

// What the people a bot is shared with for editing may change.
const generalSettings = {
  name: z.string().trim().min(1, "Enter a bot name."),
  description: z.string().default(""),
  avatarIcon: z.enum([...botAvatarPresets, "code", "terminal", "shield", "sparkles", "workflow"]).default("moyai"),
  avatarColor: z.enum(botAvatarColors).default("original"),
  systemPrompt: z.string().default(""),
}

export const BotGitHubIdentity = z.enum(["owner", "app"])
export type BotGitHubIdentity = z.infer<typeof BotGitHubIdentity>

export const BotSchema = z.object({
  id: z.string(),
  ...generalSettings,
  ownerId: z.string(),
  visibility: BotVisibility.optional(),
  // Who a groups bot is shared with: these teams, or everyone in one organization.
  sharedTeamIds: SharedTeamIds.optional(),
  sharedOrganizationId: SharedOrganizationId.optional(),
  chatGuests: z.array(z.object({ userId: z.string(), email: z.string() })).optional(),
  // The general settings as members of an editable bot last saved them, with their
  // own version. A member's save never changes the bot's own fields, so nothing
  // that runs as the owner reads a member's text or loses to a member's save.
  workspaceEdit: z.object({ ...generalSettings, updatedAt: z.string() }).nullish(),
  // Only the owner can use it, and every session it starts is incognito.
  incognito: z.boolean().optional(),
  mcpAccess: BotMcpAccessSchema.optional(),
  harnessId: z.string().default("claude-code"),
  blueprintId: z.string().default("portable-default"),
  modelId: z.string().default("anthropic/claude-fable-5"),
  maxChildSessions: z.number().int().min(0).default(5),
  // Who GitHub sees when this bot's automation runs call GitHub tools: the
  // bot owner's linked account, or the Moyai GitHub App.
  githubIdentity: BotGitHubIdentity.optional(),
  // Holds back recurring runs until the owner or an editor resumes them. Chats, events and one-time timers still work.
  schedulePaused: z.boolean().optional(),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Bot = z.infer<typeof BotSchema>

/** Whether the people this bot is shared with may edit it, not only chat with it. */
export function membersEditBot(bot: Pick<Bot, "visibility">) {
  return bot.visibility === "public" || bot.visibility === "groups_edit"
}

/** For someone who can already use the bot. The server checks that first. */
export function canEditBot(bot: Bot, userId: string) {
  return bot.ownerId === userId || (bot.enabled && membersEditBot(bot))
}

/** The bot as everyone except its owner sees and runs it. */
export function sharedBot(bot: Bot): Bot {
  return membersEditBot(bot) && bot.workspaceEdit ? { ...bot, ...bot.workspaceEdit } : bot
}

export function botAvatarPreset(icon: Bot["avatarIcon"]): BotAvatarPreset {
  switch (icon) {
    case "code": return "fox"
    case "shield": return "owl"
    case "terminal": return "frog"
    case "sparkles": return "rabbit"
    case "workflow": return "penguin"
    default: return icon
  }
}

export const AutomationRunStatusSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "auth_required",
  "skipped_concurrency",
  "condition_not_met",
  "waiting_on_owner",
])
export type AutomationRunStatus = z.infer<typeof AutomationRunStatusSchema>

export const AutomationTriggerFilterSchema = z.object({
  channelId: z.string().trim().min(1).optional(),
  eventType: z.string().trim().min(1).optional(),
  textContains: z.string().trim().min(1).optional(),
  /** GitHub triggers: the owner/name repository whose events start a run. */
  repository: z.string().trim().regex(/^[\w-]+\/[\w.-]+$/).optional(),
})
export type AutomationTriggerFilter = z.infer<typeof AutomationTriggerFilterSchema>

/** A file or running app a piece of work published. */
export type BotWorkOutput =
  | ({ kind: "artifact" } & ArtifactPublication)
  | ({ kind: "preview" } & PreviewPublication)

export interface BotActivity {
  work: Array<Pick<Session, "id" | "title" | "automationId" | "updatedAt"> & {
    status: RunStatus | "not_started"
    /** What finished work reported: the opening of its last answer, as plain text. */
    result?: string
    pullRequests?: SessionPullRequestSummary[]
    outputs?: BotWorkOutput[]
  }>
  workCount: number
  pendingApprovals: Array<Pick<Approval, "id" | "sessionId" | "summary" | "createdAt"> & { sessionTitle: string }>
}

export const AutomationVisibility = z.enum(["private", "team", "organization"])
export type AutomationVisibility = z.infer<typeof AutomationVisibility>

export const AutomationSchema = z.object({
  id: z.string(),
  name: z.string(),
  // Whose access runs use. On a shared automation this moves to whoever last
  // changed what a run does, so nobody's text ever runs with someone else's access.
  ownerId: z.string(),
  // Who else can see, edit, pause and run it.
  visibility: AutomationVisibility.default("private"),
  // The gateway teams, or the one organization, it is shared with. Kept here so it
  // stays with them when people move. Once private, they only decide whether sharedBy
  // still has a say.
  teamIds: SharedTeamIds.default([]),
  organizationId: SharedOrganizationId.default(null),
  // Who last chose that audience. They keep control of sharing and removal after ownerId moves, while
  // they are in one of those groups.
  sharedBy: z.string().nullable().default(null),
  // Who last changed what a run does, when that is not the person it runs as. Only
  // a bot set up to be lent allows it. Cleared once that person saves the version they see.
  editedBy: z.string().nullable().default(null),
  botId: z.string().nullable().default(null),
  triggerType: z.enum(["cron", "webhook"]),
  cronExpression: z.string().nullable().default(null),
  timezone: z.string().trim().min(1).default("UTC"),
  webhookProvider: AutomationWebhookProviderSchema.nullable().default(null),
  triggerFilter: AutomationTriggerFilterSchema.nullable().default(null),
  webhookToken: z.string().nullable().default(null),
  prompt: z.string(),
  // Runs in the session sandbox before the harness starts. Exit 0 continues
  // the run; any other exit skips it without an LLM call.
  conditionScript: z.string().max(8192).nullable().default(null),
  // The harness and model apply to runs without a bot. A bot brings its own.
  harnessId: z.string().default("claude-code"),
  /** Null follows the workspace default model, read when each run starts. */
  modelId: z.string().trim().min(1).max(512).nullable().default(null),
  /** Null follows the model's default effort. */
  reasoningEffort: ReasoningEffortSchema.nullable().default(null),
  blueprintId: z.string().default("portable-default"),
  maxConcurrency: z.number().int().min(1).default(1),
  enabled: z.boolean().default(true),
  lastRunAt: z.string().nullable().default(null),
  lastRunSessionId: z.string().nullable().default(null),
  lastRunStatus: AutomationRunStatusSchema.nullable().default(null),
  lastRunError: z.string().nullable().default(null),
  lastStartError: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Automation = z.infer<typeof AutomationSchema>

/** Who may change an automation's sharing or remove it. */
export function managesAutomation(auto: Pick<Automation, "ownerId" | "sharedBy">, userId: string) {
  return auto.ownerId === userId || auto.sharedBy === userId
}

/** What an automation's runs can reach through its bot, for the people deciding who may edit it. */
export interface BotReach {
  /** Whether others may change what a run does while it keeps using the bot. The rest is only sent to them when they may. */
  lends: boolean
  /** Connector tools, by name, through the bot owner's sign-in. */
  tools?: "all" | string[]
  secrets?: boolean
  github?: BotGitHubIdentity
}

export const LiveSessionWakeSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  sessionTitle: z.string(),
  prompt: z.string(),
  dueAt: z.string().nullable(),
  cron: z.string().optional(),
  timezone: z.string().optional(),
  watch: z.object({
    repository: z.string(),
    prNumber: z.number().int().positive(),
    event: z.enum(["pr_comment", "ci_completed"]),
    checkName: z.string().optional(),
    once: z.boolean().optional(),
  }).optional(),
  destination: z.enum(["slack", "session"]),
})
export type LiveSessionWake = z.infer<typeof LiveSessionWakeSchema>

/** The Microsoft Teams bot an admin connected in Settings. Never includes the client secret. */
export interface TeamsStatus {
  /** The saved credentials' revision; null while nothing is saved in Moyai. */
  revision: string | null
  clientId?: string
  tenantId?: string
  /** Nothing is saved, and the server's TEAMS_* values run the bot. */
  deployment: boolean
  /** The Azure Bot's messaging endpoint. */
  endpoint: string
  /** Opens Moyai in Teams, where people without the app can add it. Unset while no bot is connected. */
  openUrl?: string
  /** "Add to Microsoft Teams" can set the bot up from a Microsoft sign-in. False when this server can't offer it. */
  oneClick?: boolean
}

/** An Azure subscription the signed-in admin can create the Azure Bot in. */
export interface TeamsSubscription {
  id: string
  name: string
}

/**
 * One "Add to Microsoft Teams" run. The admin signs in with a device code, Moyai
 * creates the bot and publishes the app, then the admin opens it in Teams.
 */
export type TeamsSetupView = { id: string } & (
  | { state: "sign_in"; userCode: string; verificationUri: string; expiresAt: string }
  | { state: "choose_subscription"; subscriptions: TeamsSubscription[] }
  | { state: "working"; step: string }
  /** `teamsUrl` opens the app in Teams. Null when the admin couldn't publish to the org catalog: download the package instead. */
  | { state: "done"; status: TeamsStatus; teamsUrl: string | null }
  | { state: "failed"; error: string }
)

/** Public catalog fields only. Never expose the gateway's upstream configuration. */
export interface GatewayAgent {
  botId?: string
  id: string
  name: string
  description: string
  skills: string[]
}
