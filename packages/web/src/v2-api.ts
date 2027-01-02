import type {
  Approval,
  GatewayModelCatalogView, GatewayModelInput, GatewayModelsView, GatewayProviderInput,
  RoleInputBody,
  RoleView,
  Automation,
  Outcome,
  OutcomeDetail,
  OutcomeSummary,
  Bot,
  BotChatAccessChange,
  BotReach,
  WorkspacePerson, SharingGroups, CatalogScopes,
  BotSlackAccess,
  BotSlackDirectory,
  BotSlackOption,
  BotSlackSetup,
  BotSlackStatus,
  Connection,
  ComputerAction,
  ComputerState,
  DesktopSignInRequest,
  McpAuthorizationRequest,
  McpCallbackSettings,
  McpConnection,
  McpConsent,
  CatalogConnector,
  GatewayAgent,
  GatewayMcpServer,
  A2AGatewayOptionsInput,
  A2AGatewayOptionsView,
  GatewayOptionsInput,
  GatewayOptionsView,
  GatewaySettingsInput,
  GatewaySettingsView,
  GitHubRepository,
  GitHubStatus,
  HarnessEntry,
  KnowledgeResult,
  KnowledgeSkip,
  KnowledgeSkips,
  LiveSessionWake,
  ManualBoardStage,
  ReasoningEffort,
  Run,
  SandboxPlugin,
  SandboxPoolsUpdate,
  SandboxPoolsView,
  CreateSandboxPluginInput,
  InstallGitSandboxPluginInput,
  UpdateSandboxPluginInput,
  RuntimeSettingsInput,
  RuntimeSettingsView,
  Session,
  SessionGoal,
  SessionPreference,
  SessionProfile,
  SessionProfiles,
  SessionFolder,
  OpenSessionPullRequest,
  PullRequestAction,
  PullRequestDetails,
  PullRequestRef,
  SessionGitChanges,
  SessionGitStatus,
  SessionWorkspaceFile,
  UsageAnalyticsDays,
  UsageAnalyticsFeature,
  UsageAnalyticsResponse,
  UsageAnalyticsScope,
  SessionWorkspaceListing,
  SessionEvent,
  SessionNotifications,
  AskedPerson,
  PersonMention,
  SlackProfileLinkPreview,
  SlackSync,
  SlackSyncRequest,
  SlackThreadPage,
  SlackStatus,
  TeamsStatus,
  TeamsSetupView,
  AuthOptions,
  MoyaiUser,
  EntraConnectResult,
  EntraConnectStart,
  SsoSettingsView,
  WorkloadIdentitySettingsInput,
  WorkloadIdentitySettingsView,
  TeamSummary,
  TeamView,
  UserRole,
  Mention,
  SkillDetail,
  SkillDraft,
  SkillPage,
  SkillPublication,
  TalkTurn,
} from "@moyai/shared"
import { takeBootRequest } from "./bootRequests"

export type { GitHubRepository, GitHubStatus } from "@moyai/shared"
/** Providers other than GitHub, which share one settings card and set of routes. */
export type GitProviderId = "gitlab"
export type GitProviderStatus = { configured: false } | {
  configured: true; host: string; url: string; oauth: boolean; bot: boolean; webhook: boolean; connected: boolean; username: string | null
}
export interface GitProviderAdminSettings {
  configured: boolean
  url: string | null
  clientId: string | null
  hasClientSecret: boolean
  hasBotToken: boolean
  oauthCallbackUrl: string
}
export interface GitProviderAdminInput {
  url: string
  clientId?: string | null
  clientSecret?: string | null
  botToken?: string | null
}

export interface ModelItem {
  harnessIds?: string[]
  id: string
  provider: string
  /** True for LiteLLM auto routers, which pick the underlying model per request. */
  isAutoRouter?: boolean
}

export interface SpeechSettingsView {
  talkModel: string | null
  dictationModel: string | null
  /** The models used while a field is blank. Null when the gateway lists none. */
  found: { talk: string | null; dictation: string | null }
}

export interface TelemetrySettingsView {
  enabled: boolean
  /** False when this server can't run the daily heartbeat (no DATABASE_URL). */
  available: boolean
}

export interface PostHogSettingsView {
  enabled: boolean
  host: string
  hasProjectKey: boolean
}

export interface SessionDefaults {
  harnessId: string
  modelId: string
  /** Set by a personal default: new sessions on `modelId` start at this effort. */
  reasoningEffort?: ReasoningEffort | null
}

export interface SessionDefaultsView {
  harnessId: string | null
  modelId: string | null
  fallback: SessionDefaults
}

export interface HarnessSettingsView {
  harnesses: Array<{
    id: string; name: string; description: string; disabled: boolean; inherited?: boolean
    settings: Record<string, unknown> | null
    settingsFile: string | null
  }>
  disabledHarnessIds: string[]
}

export type HarnessRoleScope = { teamId: string; role: UserRole }

function harnessSettingsPath(scope?: HarnessRoleScope): string {
  const path = "/api/admin/settings/harnesses"
  return scope ? `${path}?${new URLSearchParams(scope)}` : path
}

export interface PoolStatus {
  provider: string
  profile: string
  warmAvailable: number
  boundActive: number
  totalCapacity: number
}

let signingOut = false

export class ApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

// The checkouts each session last reported. The details card reads them before Files opens, so Files can ask for
// the changes at once instead of waiting for the list a second time.
const knownCheckouts = new Map<string, { asked: number; repositories: SessionGitStatus["repositories"] }>()
let checkoutReads = 0

/** A workspace that is briefly not ready answers 409. One more try a moment later usually finds it ready. */
async function onceMoreWhenUnready<T>(load: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await load()
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error
    signal?.throwIfAborted()
    await new Promise(resolve => setTimeout(resolve, 250))
    signal?.throwIfAborted()
    return load()
  }
}

// One key per set of attached files, so resending a message never sends them twice.
export type MessageFiles = { uploadIds: string[]; operationKey: string }

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  return (await send(path, init)).json() as Promise<T>
}

/** `conditional` lets a request that names what the caller already holds come back as a 304. */
async function send(path: string, init?: RequestInit, conditional = false): Promise<Response> {
  // A read the page already started while this script was downloading is not sent twice.
  const early = init?.method === undefined && init?.body === undefined ? takeBootRequest(path) : undefined
  const res = (early && await early) ?? await fetch(path, {
    cache: "no-store",
    ...init,
    headers: {
      ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  })
  if (res.status === 401) heldSessionList = undefined
  if (res.status === 401 && !signingOut) window.dispatchEvent(new Event("moyai-session-ended"))
  if (!res.ok && !(conditional && res.status === 304)) {
    const body = await res.json().catch(() => ({}))
    throw new ApiError((body as { error?: string }).error ?? `Request failed (${res.status})`, res.status)
  }
  return res
}

type SessionList = { sessions: Session[]; folders: SessionFolder[]; sharedPending?: string[] }
// The last whole list the server sent, with its tag. An unchanged list comes back as a 304, not as the list again.
// It is dropped when the sign-in ends, so one person's list is not kept for the next.
let heldSessionList: { etag: string; list: SessionList } | undefined
let sessionRowsServed = true

function slackChanged<T>(result: T) {
  window.dispatchEvent(new Event("moyai-slack-changed"))
  return result
}

export function startBacklogTask(sessionId: string, draft: NonNullable<Session["backlogDraft"]>, modelId?: string, reasoningEffort?: ReasoningEffort) {
  return api.sendMessage(sessionId, draft.content, modelId, draft.mentions, undefined, `board-start-${sessionId}`, reasoningEffort)
}

/** The events a conversation opens with. The earlier ones load after its latest messages are drawn. */
const LATEST_EVENTS = 100

export const api = {
  knowledge: (params: URLSearchParams, signal: AbortSignal) =>
    req<KnowledgeResult>("/api/knowledge?" + params, { signal }),
  saveKnowledge: (method: "POST" | "PUT" | "DELETE", id?: string, input?: object, botId?: string) =>
    req<{ ok: true }>("/api/knowledge" + (id ? "/" + encodeURIComponent(id) : "") + (botId ? "?botId=" + encodeURIComponent(botId) : ""), { method, body: JSON.stringify(input) }),
  artifact: <T>(path: string, init?: RequestInit) => req<T>("/api/artifacts" + path, { ...init, cache: "no-store" }),
  secretNames: () => req<{ names: string[] }>("/api/settings/secrets"),
  onePassword: () => req<{ vaults: string[] }>("/api/admin/onepassword"),
  changeOnePassword: (token: string | null) =>
    req<{ vaults: string[] }>("/api/admin/onepassword", { method: "PUT", body: JSON.stringify({ token }) }),
  changeSecret: (name: string, value: string | null) =>
    req<{ ok: true }>("/api/settings/secrets", { method: "PUT", body: JSON.stringify({ name, value }) }),
  authConfig: (signal?: AbortSignal) => req<AuthOptions>("/api/auth/config", { signal }),
  /** Who is signed in, read again while the app is open. A login that ended is sent to sign-in, as for any other request. */
  me: (signal?: AbortSignal) => req<Record<string, unknown> & { user: object }>("/api/me", { signal }),
  setup: (body: { name: string; email: string; password: string }) =>
    req<{ user: MoyaiUser }>("/api/auth/setup", { method: "POST", body: JSON.stringify(body) }),
  claimAdmin: () => req<{ user: MoyaiUser }>("/api/auth/setup", { method: "POST" }),
  passwordSignIn: (email: string, password: string) =>
    req<{ user: MoyaiUser }>("/api/auth/password", { method: "POST", body: JSON.stringify({ email, password }) }),
  desktopSignIn: (request: DesktopSignInRequest) =>
    req<{ url: string }>("/api/auth/desktop", { method: "POST", body: JSON.stringify(request) }),
  mcpConsent: (request: McpAuthorizationRequest) =>
    req<McpConsent>("/api/mcp/oauth/consent", { method: "POST", body: JSON.stringify({ request }) }),
  decideMcpConsent: (request: McpAuthorizationRequest, approved: boolean) =>
    req<{ url: string }>("/api/mcp/oauth/consent", { method: "POST", body: JSON.stringify({ request, approved }) }),
  mcpConnections: () => req<{ connections: McpConnection[] }>("/api/mcp/connections"),
  disconnectMcp: (id: string) => req<{ ok: boolean }>(`/api/mcp/connections/${encodeURIComponent(id)}`, { method: "DELETE" }),
  personalGateway: () => req<{ enabled: boolean; connected: boolean; revision: string; url: string }>("/api/settings/gateway-key"),
  changeGatewayKey: (accountId: string, revision: string, token?: string) =>
    req<{ connected: boolean; modelCount?: number }>("/api/settings/gateway-key", {
      method: "PUT", body: JSON.stringify({ action: token ? "save" : "remove", accountId, token, revision }),
    }),
  team: () => req<TeamView>("/api/settings/team"),
  saveResponsePreference: (accountId: string, text: string | null) =>
    req<{ responsePreference: string | null }>("/api/me/response-preference", { method: "PUT", body: JSON.stringify({ accountId, text }) }),
  saveKnowledgeSkip: (accountId: string, change: KnowledgeSkip) =>
    req<{ knowledgeSkips: KnowledgeSkips }>("/api/me/knowledge-skips", { method: "PUT", body: JSON.stringify({ accountId, change }) }),
  saveSessionPreference: (accountId: string, choice: SessionPreference | null) =>
    req<{ sessionPreference: SessionPreference | null }>("/api/me/session-preference", { method: "PUT", body: JSON.stringify({ accountId, choice }) }),
  updateProfile: (name: string) => req<{ user: MoyaiUser }>("/api/settings/profile", { method: "PATCH", body: JSON.stringify({ name }) }),
  profiles: () => req<{ profiles: SessionProfiles }>("/api/profiles"),
  saveProfile: (name: string, profile: SessionProfile) => req<{ profiles: SessionProfiles }>(`/api/profiles/${encodeURIComponent(name)}`, {
    method: "PUT", body: JSON.stringify(profile),
  }),
  createProfile: (name: string, profile: SessionProfile) => req<{ profiles: SessionProfiles }>(`/api/profiles/${encodeURIComponent(name)}`, {
    method: "POST", body: JSON.stringify(profile),
  }),
  deleteProfile: (name: string) => req<{ profiles: SessionProfiles }>(`/api/profiles/${encodeURIComponent(name)}`, { method: "DELETE" }),
  changePassword: (currentPassword: string, password: string) =>
    req<{ ok: true }>("/api/settings/password", { method: "POST", body: JSON.stringify({ currentPassword, password }) }),
  listUsers: () => req<{ users: MoyaiUser[]; teamAliases: Record<string, string> }>("/api/admin/users"),
  listTeams: () => req<{ teams: TeamSummary[] }>("/api/admin/teams"),
  listRoles: () => req<{ roles: RoleView[] }>("/api/settings/roles"),
  createRole: (body: RoleInputBody) =>
    req<{ role: RoleView }>("/api/admin/roles", { method: "POST", body: JSON.stringify(body) }),
  updateRole: (id: string, body: RoleInputBody) =>
    req<{ role: RoleView }>(`/api/admin/roles/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteRole: (id: string) => req<{ ok: true }>(`/api/admin/roles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  saveTeamAlias: (teamId: string, alias: string | null) =>
    req<{ team: { id: string; alias: string | null } }>("/api/admin/teams/alias",
      { method: "PUT", body: JSON.stringify({ teamId, alias }) }),
  saveTeamInstructions: (teamId: string, text: string | null) =>
    req<{ team: { id: string; instructions: string | null } }>("/api/admin/teams/instructions",
      { method: "PUT", body: JSON.stringify({ teamId, text }) }),
  createUser: (body: { name: string; email: string; role: UserRole; teamId: string | null; password: string }) =>
    req<{ user: MoyaiUser }>("/api/admin/users", { method: "POST", body: JSON.stringify(body) }),
  updateUser: (id: string, change: { name?: string; role?: UserRole; teamId?: string | null; disabled?: boolean; password?: string }) =>
    req<{ user: MoyaiUser }>(`/api/admin/users/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(change) }),
  deleteUser: (id: string) => req<{ ok: true }>(`/api/admin/users/${encodeURIComponent(id)}`, { method: "DELETE" }),
  ssoSettings: () => req<SsoSettingsView>("/api/admin/sso"),
  saveSso: (body: { issuer: string; clientId: string; clientSecret?: string; removeClientSecret?: boolean; scopes?: string; teamClaim?: string; audience?: string }) =>
    req<SsoSettingsView>("/api/admin/sso", { method: "PUT", body: JSON.stringify(body) }),
  startEntra: () => req<EntraConnectStart>("/api/admin/sso/entra/start", { method: "POST" }),
  finishEntra: (attempt: string, signal: AbortSignal) => req<EntraConnectResult>("/api/admin/sso/entra/finish", { method: "POST", body: JSON.stringify({ attempt }), signal }),
  clearSso: () => req<SsoSettingsView>("/api/admin/sso", { method: "DELETE" }),
  workloadIdentity: () => req<WorkloadIdentitySettingsView>("/api/admin/workload-identity"),
  saveWorkloadIdentity: (body: WorkloadIdentitySettingsInput) =>
    req<WorkloadIdentitySettingsView>("/api/admin/workload-identity", { method: "PUT", body: JSON.stringify(body) }),
  gatewaySettings: () => req<GatewaySettingsView>("/api/admin/integrations/gateway"),
  saveGateway: (body: GatewaySettingsInput) =>
    req<GatewaySettingsView>("/api/admin/integrations/gateway", { method: "PUT", body: JSON.stringify(body) }),
  testGateway: () => req<{ modelCount: number }>("/api/admin/integrations/gateway/test", { method: "POST" }),
  harnessPermissions: () => req<{ allowYolo: boolean }>("/api/admin/settings/harness-permissions"),
  saveHarnessPermissions: (allowYolo: boolean) =>
    req<{ allowYolo: boolean }>("/api/admin/settings/harness-permissions", { method: "PUT", body: JSON.stringify({ allowYolo }) }),
  harnessSettings: (scope?: HarnessRoleScope) => req<HarnessSettingsView>(harnessSettingsPath(scope)),
  saveHarnessSettings: (disabledHarnessIds: string[], scope?: HarnessRoleScope) =>
    req<HarnessSettingsView>(harnessSettingsPath(scope), { method: "PUT", body: JSON.stringify({ disabledHarnessIds }) }),
  saveHarnessConfig: (harnessId: string, settings: Record<string, unknown> | null) =>
    req<HarnessSettingsView>(`/api/admin/settings/harnesses/${encodeURIComponent(harnessId)}/settings`,
      { method: "PUT", body: JSON.stringify({ settings }) }),
  telemetrySettings: () => req<TelemetrySettingsView>("/api/admin/settings/telemetry"),
  saveTelemetrySettings: (enabled: boolean) =>
    req<TelemetrySettingsView>("/api/admin/settings/telemetry", { method: "PUT", body: JSON.stringify({ enabled }) }),
  mcpCallbacks: () => req<McpCallbackSettings>("/api/admin/settings/mcp-callbacks"),
  saveMcpCallbacks: (body: McpCallbackSettings) =>
    req<McpCallbackSettings>("/api/admin/settings/mcp-callbacks", { method: "PUT", body: JSON.stringify(body) }),
  postHogSettings: () => req<PostHogSettingsView>("/api/admin/settings/posthog"),
  savePostHogSettings: (body: { enabled: boolean; host: string; projectKey?: string | null }) =>
    req<PostHogSettingsView>("/api/admin/settings/posthog", { method: "PUT", body: JSON.stringify(body) }),
  organizationInstructions: () => req<{ text: string | null }>("/api/admin/settings/organization-instructions"),
  saveOrganizationInstructions: (text: string | null) =>
    req<{ text: string | null }>("/api/admin/settings/organization-instructions", { method: "PUT", body: JSON.stringify({ text }) }),
  sessionDefaults: () => req<SessionDefaultsView>("/api/admin/settings/session-defaults"),
  saveSessionDefaults: (body: Partial<Pick<SessionDefaultsView, "harnessId" | "modelId">>) =>
    req<SessionDefaultsView>("/api/admin/settings/session-defaults", { method: "PUT", body: JSON.stringify(body) }),
  runtimeSettings: () => req<RuntimeSettingsView>("/api/admin/settings/runtime"),
  saveRuntimeSettings: (body: RuntimeSettingsInput) =>
    req<RuntimeSettingsView>("/api/admin/settings/runtime", { method: "PUT", body: JSON.stringify(body) }),
  resetRuntimeSettings: () => req<RuntimeSettingsView>("/api/admin/settings/runtime", { method: "DELETE" }),
  gatewayOptions: () => req<GatewayOptionsView>("/api/admin/settings/gateway-options"),
  saveGatewayOptions: (body: GatewayOptionsInput) =>
    req<GatewayOptionsView>("/api/admin/settings/gateway-options", { method: "PUT", body: JSON.stringify(body) }),
  resetGatewayOptions: () => req<GatewayOptionsView>("/api/admin/settings/gateway-options", { method: "DELETE" }),
  a2aGatewayOptions: () => req<A2AGatewayOptionsView>("/api/admin/settings/a2a-gateway"),
  saveA2AGatewayOptions: (body: A2AGatewayOptionsInput) =>
    req<A2AGatewayOptionsView>("/api/admin/settings/a2a-gateway", { method: "PUT", body: JSON.stringify(body) }),
  resetA2AGatewayOptions: () => req<A2AGatewayOptionsView>("/api/admin/settings/a2a-gateway", { method: "DELETE" }),
  startGatewayLogin: (signal?: AbortSignal) => req<{ url: string }>("/api/auth/litellm/start", { method: "POST", signal }),
  startOidcLogin: (signal?: AbortSignal) => req<{ url: string }>("/api/auth/oidc/start", { method: "POST", signal }),
  logout: async () => {
    signingOut = true
    try {
      await req("/api/auth/logout", { method: "POST" })
    } catch (error) {
      signingOut = false
      throw error
    }
  },
  githubStatus: () => req<GitHubStatus>("/api/github/status"),
  githubRepositories: () => req<{ repositories: GitHubRepository[]; organization: string | null }>("/api/github/repositories"),
  saveGitHubApp: (credentials: { clientId: string; clientSecret: string; privateKey: string }) => req<{ ok: true }>("/api/admin/integrations/github", {
    method: "PUT", body: JSON.stringify(credentials),
  }),
  githubWebhookSettings: () => req<{ configured: boolean; url: string }>("/api/admin/integrations/github/webhook"),
  generateGitHubWebhookSecret: () => req<{ configured: true; url: string; secret: string }>("/api/admin/integrations/github/webhook", {
    method: "POST",
  }),
  saveGitHubWebhookSecret: (secret: string | null) => req<{ configured: boolean; url: string }>("/api/admin/integrations/github/webhook", {
    method: "PUT", body: JSON.stringify({ secret }),
  }),
  disconnectGitHub: () => req<{ ok: true }>("/api/github/disconnect", { method: "POST" }),
  gitProviderStatus: (id: GitProviderId) => req<GitProviderStatus>(`/api/${id}/status`),
  gitProviderRepositories: (id: GitProviderId) => req<{ repositories: GitHubRepository[]; organization: string | null }>(`/api/${id}/repositories`),
  disconnectGitProvider: (id: GitProviderId) => req<{ ok: true }>(`/api/${id}/disconnect`, { method: "POST" }),
  gitProviderAdminSettings: (id: GitProviderId) => req<GitProviderAdminSettings>(`/api/admin/integrations/${id}`),
  saveGitProviderAdminSettings: (id: GitProviderId, input: GitProviderAdminInput) => req<GitProviderAdminSettings>(`/api/admin/integrations/${id}`, {
    method: "PUT", body: JSON.stringify(input),
  }),
  clearGitProviderAdminSettings: (id: GitProviderId) => req<{ ok: true }>(`/api/admin/integrations/${id}`, { method: "DELETE" }),
  gitProviderWebhookSettings: (id: GitProviderId) => req<{ configured: boolean; url: string }>(`/api/admin/integrations/${id}/webhook`),
  generateGitProviderWebhookSecret: (id: GitProviderId) => req<{ configured: true; url: string; secret: string }>(`/api/admin/integrations/${id}/webhook`, {
    method: "POST",
  }),
  saveGitProviderWebhookSecret: (id: GitProviderId, secret: string | null) => req<{ configured: boolean; url: string }>(`/api/admin/integrations/${id}/webhook`, {
    method: "PUT", body: JSON.stringify({ secret }),
  }),
  health: () => req<{ status: string; version: string; runtimeProfile: string }>("/api/health"),
  harnesses: () => req<{ harnesses: HarnessEntry[]; defaults: SessionDefaults; queuesFollowUps?: boolean; yoloAllowed?: boolean }>("/api/harnesses"),
  /** `fresh` skips the server's short model list cache, for right after the gateway's models change. */
  models: (fresh = false) => req<{ models: ModelItem[] }>(fresh ? "/api/models?fresh=1" : "/api/models"),
  runtimeStatus: () => req<{ pool: PoolStatus }>("/api/runtime/status"),

  listSkills: (query: string, offset: number, signal: AbortSignal) =>
    req<SkillPage>(`/api/skills?${new URLSearchParams({ query, offset: String(offset) })}`, { signal }),
  skill: (name: string, signal: AbortSignal) =>
    req<SkillDetail>(`/api/skills/${encodeURIComponent(name)}`, { signal }),
  createSkill: (draft: SkillDraft) =>
    req<SkillPublication>("/api/skills", { method: "POST", body: JSON.stringify(draft) }),

  saveFolder: (name: string, id?: string) => req<{ folder: SessionFolder }>(
    id ? `/api/session-folders/${encodeURIComponent(id)}` : "/api/session-folders",
    { method: id ? "PATCH" : "POST", body: JSON.stringify({ name }) }),
  deleteFolder: (id: string) => req<{ ok: true }>(`/api/session-folders/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setDefaultFolder: (id: string, isDefault: boolean) => req<{ ok: true }>(
    `/api/session-folders/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ isDefault }) }),
  editSession: (id: string, change: { title: string } | { folderId: string | null } | { boardStage: ManualBoardStage | null } | { acknowledge: string }) =>
    req<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(change) }),
  controlGoal: (id: string, op: "pause" | "resume" | "cancel") =>
    req<{ ok: true; goal: SessionGoal | null }>(`/api/sessions/${encodeURIComponent(id)}/goal`, { method: "PATCH", body: JSON.stringify({ op }) }),
  listSessions: async (): Promise<SessionList> => {
    const held = heldSessionList
    const res = await send("/api/sessions", held && { headers: { "if-none-match": held.etag } }, true)
    if (res.status === 304 && held) return held.list
    const list = await res.json() as SessionList
    const etag = res.headers.get("etag")
    heldSessionList = etag ? { etag, list } : undefined
    return list
  },
  /**
   * Only the named rows of the list. A server that predates this sends the whole list, without `partial`.
   * Once it has, rows are not asked for again, so that server is not sent two whole-list requests per change.
   */
  listSessionRows: async (ids: readonly string[]): Promise<{ sessions: Session[]; partial?: boolean }> => {
    if (!sessionRowsServed) return { sessions: [] }
    const rows = await req<{ sessions: Session[]; partial?: boolean }>(`/api/sessions?ids=${ids.map(encodeURIComponent).join(",")}`)
    sessionRowsServed = rows.partial === true
    return rows
  },
  // A conversation opens on its latest events, enough to fill a few screens. `eventsAfter` is the cursor they
  // start after: above 0 there is earlier history, which getSessionHistory reads a page at a time.
  getSession: (id: string, metadataOnly = false, signal?: AbortSignal) =>
    req<{ session: Session; events: SessionEvent[]; eventsAfter?: number; runs: Run[]; approvals: Approval[]; asks?: AskedPerson[] }>(
      `/api/sessions/${encodeURIComponent(id)}${metadataOnly ? "?metadataOnly=true" : `?tail=${LATEST_EVENTS}`}`, { signal },
    ),
  getSessionHistory: (id: string, before: number, limit: number, signal?: AbortSignal) =>
    req<{ events: SessionEvent[]; eventsAfter: number }>(`/api/sessions/${encodeURIComponent(id)}/history?before=${before}&limit=${limit}`, { signal }),
  sessionGit: async (id: string, signal?: AbortSignal) => {
    const load = async () => {
      const asked = ++checkoutReads
      const status = await req<SessionGitStatus>(`/api/sessions/${id}/git`, { signal })
      // The card and Files can read at the same time. An answer to the earlier question must not replace a later one.
      if ((knownCheckouts.get(id)?.asked ?? 0) < asked) knownCheckouts.set(id, { asked, repositories: status.repositories })
      return status
    }
    return onceMoreWhenUnready(load, signal)
  },
  /** The checkouts from the last Git status read for this session, if there were any. They can be out of date. */
  knownCheckouts: (id: string) => knownCheckouts.get(id)?.repositories.length ? knownCheckouts.get(id)!.repositories : undefined,
  // Files asks for the changes beside the checkouts, not after them, so this read meets an unready workspace too.
  sessionGitChanges: (id: string, path: string, signal?: AbortSignal) => onceMoreWhenUnready(() =>
    req<SessionGitChanges>(`/api/sessions/${id}/git/changes?${new URLSearchParams({ path })}`, { signal }), signal),
  sessionGitPatch: async (id: string, path: string, file: string, from?: string, signal?: AbortSignal) => {
    const res = await fetch(`/api/sessions/${id}/git/patch?${new URLSearchParams({ path, file, ...(from === undefined ? {} : { from }) })}`, { signal })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new ApiError((body as { error?: string }).error ?? `Request failed (${res.status})`, res.status)
    }
    return res.text()
  },
  workspaceFiles: (id: string, dir: string, signal?: AbortSignal) =>
    req<SessionWorkspaceListing>(`/api/sessions/${id}/workspace/files?${new URLSearchParams({ dir })}`, { signal }),
  workspaceFile: (id: string, file: string, signal?: AbortSignal) =>
    req<SessionWorkspaceFile>(`/api/sessions/${id}/workspace/file?${new URLSearchParams({ file })}`, { signal }),
  previewAccess: (id: string, previewId: string, query: URLSearchParams, signal?: AbortSignal) =>
    req<{ stopped: true } | { stopped: false; origin: string; url: string }>(
      `/api/sessions/${encodeURIComponent(id)}/previews/${encodeURIComponent(previewId)}/access?${query}`, { method: "POST", signal }),
  pullRequest: (id: string, { repository, number }: PullRequestRef, signal?: AbortSignal) =>
    req<PullRequestDetails>(`/api/sessions/${id}/pull-request?${new URLSearchParams({ repository, number: String(number) })}`, { signal }),
  changePullRequest: (id: string, input: PullRequestAction) =>
    req<{ ok: true }>(`/api/sessions/${id}/pull-request`, { method: "POST", body: JSON.stringify(input) }),
  openPullRequest: (id: string, input: OpenSessionPullRequest) =>
    req<{ url: string }>(`/api/sessions/${id}/pull-requests`, { method: "POST", body: JSON.stringify(input) }),
  discardUpload: (id: string) => req<{ ok: boolean }>(`/api/uploads/${encodeURIComponent(id)}`, { method: "DELETE" }),
  createSession: (body: {
    title?: string
    prompt?: string
    mentions?: Mention[]
    harnessId?: string
    blueprintId?: string
    modelId?: string
    reasoningEffort?: ReasoningEffort
    folderId?: string | null
    boardStage?: "backlog"
    operationKey?: string
    incognito?: boolean
    unpersonalized?: boolean
    talk?: TalkTurn[]
  }, uploads?: MessageFiles) => req<{ session: Session; run: Run | null; event: SessionEvent | null }>("/api/sessions", { method: "POST", body: JSON.stringify({ ...body, ...uploads }) }),
  computer: (id: string, command?: ComputerAction) =>
    req<ComputerState>(`/api/sessions/${encodeURIComponent(id)}/computer`, command && { method: "POST", body: JSON.stringify(command) }),
  speech: () => req<{ talk: boolean; dictation: boolean; talkUsed?: boolean }>("/api/speech"),
  /** Turns one recording into text. */
  dictate: (recording: Blob) =>
    req<{ text: string }>("/api/dictation", { method: "POST", body: recording, headers: { "content-type": recording.type || "audio/webm" } }),
  speechSettings: () => req<SpeechSettingsView>("/api/admin/settings/speech"),
  saveSpeechSettings: (body: { talkModel: string | null; dictationModel: string | null }) =>
    req<SpeechSettingsView>("/api/admin/settings/speech", { method: "PUT", body: JSON.stringify(body) }),
  deleteSession: (id: string) => req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setSessionPinned: (id: string, pinned: boolean) =>
    req<{ session: Session }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ pinned }) }),
  setSessionEffort: (id: string, reasoningEffort: ReasoningEffort | null) =>
    req<{ session: Session }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ reasoningEffort }) }),
  modelEfforts: (modelId: string, signal?: AbortSignal) =>
    req<{ efforts: ReasoningEffort[] }>(`/api/models/efforts?${new URLSearchParams({ model: modelId })}`, { signal }),
  sendMessage: (sessionId: string, content: string, modelId?: string, mentions?: Mention[], uploads?: MessageFiles, operationKey = `op-${crypto.randomUUID()}`, reasoningEffort?: ReasoningEffort) =>
    req<{ run?: Run; deduplicated?: boolean; steered?: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ content, modelId, reasoningEffort, mentions, operationKey, ...uploads }),
    }),
  /** Sends a message that names teammates. Each is asked into the session, and the agent does not run. */
  askPeople: (sessionId: string, content: string, people: PersonMention[], operationKey = `op-${crypto.randomUUID()}`) =>
    req<{ comment?: SessionEvent; deduplicated?: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ content, people, operationKey }),
    }),
  /** Takes back one person's invitation to a session. Answers with who is still asked in. */
  removeAsk: (sessionId: string, userId: string) =>
    req<{ asks: AskedPerson[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/asks/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  /** Gives someone asked in a session of their own, carrying the conversation up to the comment at `seq`. */
  forkFromComment: (sessionId: string, seq: number, operationKey: string) =>
    req<{ session: Session }>(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, { method: "POST", body: JSON.stringify({ seq, operationKey }) }),
  /** The signed-in person's Notifications tab: who asked them into a session, and who replied to what they asked. */
  notifications: (signal?: AbortSignal) => req<SessionNotifications>("/api/notifications", { signal }),
  /** Marks these lines read, or every line when none are named, for `reader` alone. Answers with the list as it is now. */
  markNotificationsRead: (ids?: string[], reader?: string) =>
    req<SessionNotifications>("/api/notifications/read", { method: "POST", body: JSON.stringify({ ...(ids && { ids }), ...(reader && { reader }) }) }),
  sendSessionFeedback: async (sessionId: string, expectations: string): Promise<{ outcome: "sent" | "disabled" | "failed" }> => {
    const { outcome } = await req<{ outcome: "sent" | "disabled" | "failed" }>(`/api/sessions/${encodeURIComponent(sessionId)}/feedback`, {
      method: "POST",
      body: JSON.stringify({ expectations }),
    })
    if (outcome === "disabled") throw new Error("PostHog feedback is not enabled.")
    if (outcome === "failed") throw new Error("Couldn’t send feedback to PostHog. Try again.")
    return { outcome }
  },
  interruptSession: (sessionId: string) =>
    req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, { method: "POST" }),
  /** Trades a WebRTC offer for the voice model's answer. Without a session the call starts one. */
  talkTurns: (id: string, turns: TalkTurn[], keepalive = false) =>
    // Sent as the call ends, which can be as the page closes.
    req<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}/talk/turns`, { method: "POST", body: JSON.stringify({ turns }), keepalive }),
  talk: (id: string | undefined, sdp: string, signal?: AbortSignal) =>
    req<{ sdp: string }>(id ? `/api/sessions/${encodeURIComponent(id)}/talk` : "/api/talk", { method: "POST", body: JSON.stringify({ sdp }), signal }),
  sendNow: async (sessionId: string, activeRunId: string, queuedRunId: string) => {
    const { ok } = await req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/send-now`, {
      method: "POST",
      body: JSON.stringify({ activeRunId, queuedRunId }),
    })
    if (!ok) throw new Error("Couldn’t send the queued message now.")
  },
  checkpointSession: (sessionId: string) =>
    req<{ ok: boolean; checkpointKey: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/checkpoint`, {
      method: "POST",
    }),
  switchHarness: (sessionId: string, harnessId: string, modelId?: string, fallbackModelId?: string) =>
    req<{ session: Session }>(`/api/sessions/${encodeURIComponent(sessionId)}/switch-harness`, {
      method: "POST",
      body: JSON.stringify({ harnessId, modelId, fallbackModelId, inPlace: true }),
    }),
  decideApproval: (approvalId: string, approved: boolean, always = false) =>
    req<{ approval: Approval }>(`/api/approvals/${approvalId}/decide`, {
      method: "POST",
      body: JSON.stringify(always ? { approved, always } : { approved }),
    }),

  listSandboxes: () => req<{ sandboxes: SandboxPlugin[] }>("/api/sandboxes"),
  getSandboxPools: () => req<SandboxPoolsView>("/api/admin/sandboxes/pools"),
  updateSandboxPools: (body: SandboxPoolsUpdate) =>
    req<SandboxPoolsView>("/api/admin/sandboxes/pools", { method: "PUT", body: JSON.stringify(body) }),
  getSandbox: (id: string) => req<{ sandbox: SandboxPlugin }>(`/api/sandboxes/${encodeURIComponent(id)}`),
  createSandbox: (body: CreateSandboxPluginInput) =>
    req<{ sandbox: SandboxPlugin }>("/api/admin/sandboxes", { method: "POST", body: JSON.stringify(body) }),
  installGitSandbox: (body: InstallGitSandboxPluginInput) =>
    req<{ sandbox: SandboxPlugin }>("/api/admin/sandboxes/install", { method: "POST", body: JSON.stringify(body) }),
  syncGitSandbox: (id: string) =>
    req<{ sandbox: SandboxPlugin }>(`/api/admin/sandboxes/${encodeURIComponent(id)}/sync`, { method: "POST" }),
  updateSandbox: (id: string, body: UpdateSandboxPluginInput) =>
    req<{ sandbox: SandboxPlugin }>(`/api/admin/sandboxes/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteSandbox: (id: string, force = false) =>
    req<{ ok: boolean }>(`/api/admin/sandboxes/${encodeURIComponent(id)}${force ? "?force=true" : ""}`, { method: "DELETE" }),
  testSandbox: (id: string) =>
    req<{ ok: boolean; sandboxId: string; imageRef: string; profile: string; durationMs: number; canStartTurn: boolean }>(
      `/api/admin/sandboxes/${encodeURIComponent(id)}/test`,
      { method: "POST" },
    ),

  botSlack: (id: string, checkOnly = false, signal?: AbortSignal) =>
    req<BotSlackStatus>(`/api/bots/${encodeURIComponent(id)}/slack${checkOnly ? "?checkOnly=true" : ""}`, { signal }),
  addBotToSlack: (id: string, setup: BotSlackSetup) => req<{ url: string } | { name: string; appId: string }>(
    `/api/bots/${encodeURIComponent(id)}/slack`, { method: "POST", body: JSON.stringify(setup) }),
  botSlackChoices: (id: string, kind: BotSlackDirectory) =>
    req<BotSlackOption[]>(`/api/bots/${encodeURIComponent(id)}/slack/choices?kind=${kind}`),
  saveBotSlackAccess: (id: string, access: BotSlackAccess) => req<BotSlackAccess>(
    `/api/bots/${encodeURIComponent(id)}/slack`, { method: "PATCH", body: JSON.stringify(access) }),
  joinBotSlackChannel: (id: string, channel: string) => req<{ ok: boolean }>(
    `/api/bots/${encodeURIComponent(id)}/slack/channels`, { method: "POST", body: JSON.stringify({ channel }) }),
  listBots: (scope?: "mine") => req<{ bots: Bot[] }>(scope ? "/api/bots?scope=mine" : "/api/bots"),
  /** The third-party panels the server allows on the session side panel. Checked by the caller, so typed loosely. */
  pluginPanels: (signal?: AbortSignal) => req<{ panels?: unknown }>("/api/plugin-panels", { signal }),
  sharingGroups: (signal?: AbortSignal) => req<SharingGroups>("/api/sharing-groups", { signal }),
  catalogScopes: (signal?: AbortSignal) => req<CatalogScopes>("/api/catalog/scopes", { signal }),
  people: (q: string) => req<{ people: WorkspacePerson[] }>(`/api/people?q=${encodeURIComponent(q)}`),
  createBot: (body: Partial<Bot> & { name: string }) =>
    req<{ bot: Bot }>("/api/bots", { method: "POST", body: JSON.stringify(body) }),
  updateBot: (bot: Bot, body: Partial<Bot> & { chatAccess?: BotChatAccessChange; expectedWorkspaceEdit?: string }) =>
    req<{ bot: Bot }>(`/api/bots/${encodeURIComponent(bot.id)}`, {
      method: "PATCH", body: JSON.stringify({ ...body, expectedUpdatedAt: bot.updatedAt }),
    }),
  deleteBot: (id: string) => req<{ ok: boolean }>(`/api/bots/${id}`, { method: "DELETE" }),
  botSecretNames: (id: string) => req<{ names: string[] }>(`/api/bots/${encodeURIComponent(id)}/secrets`),
  changeBotSecret: (id: string, name: string, value: string | null) =>
    req<{ ok: true }>(`/api/bots/${encodeURIComponent(id)}/secrets`, { method: "PUT", body: JSON.stringify({ name, value }) }),
  openBotChat: (botId: string) => req<{ session: Session }>(`/api/bots/${botId}/chat`, { method: "POST" }),

  listOutcomes: () => req<{ outcomes: OutcomeSummary[] }>("/api/outcomes"),
  outcome: (id: string) => req<OutcomeDetail>(`/api/outcomes/${encodeURIComponent(id)}`),
  updateOutcome: (id: string, body: Partial<Pick<Outcome, "statement" | "state" | "cronExpression" | "timezone">>) =>
    req<{ outcome: Outcome }>(`/api/outcomes/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteOutcome: (id: string) => req<{ ok: boolean }>(`/api/outcomes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runOutcome: (id: string) =>
    req<{ ok: boolean; sessionId: string | null }>(`/api/outcomes/${encodeURIComponent(id)}/run`, { method: "POST" }),

  listAutomations: (signal?: AbortSignal) => req<{
    automations: Automation[]
    /** Names for the people on shared automations, by user ID. */
    people?: Record<string, string>
    /** What runs can reach through each bot, by bot ID. */
    botReach?: Record<string, BotReach>
    schedulerTimezone?: string
    nextRuns?: Record<string, string | null>
    sessionWakes?: LiveSessionWake[]
  }>("/api/automations", { signal }),
  automationRuns: (id: string, signal?: AbortSignal) =>
    req<{ statuses: Record<string, Run["status"]> }>(`/api/automations/${encodeURIComponent(id)}/runs`, { signal }),
  createAutomation: (body: Partial<Automation>) =>
    req<{ automation: Automation; webhookUrl?: string | null }>("/api/automations", { method: "POST", body: JSON.stringify(body) }),
  updateAutomation: (id: string, body: Partial<Automation> & { takeOver?: true; expectedUpdatedAt?: string }) =>
    req<{ automation: Automation; webhookUrl?: string | null }>(`/api/automations/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteAutomation: (id: string) =>
    req<{ ok: boolean }>(`/api/automations/${id}`, { method: "DELETE" }),
  cancelSessionWake: (id: string) =>
    req<{ ok: boolean }>(`/api/automations/wakes/${id}`, { method: "DELETE" }),
  runAutomation: (id: string) =>
    req<{ ok: boolean; sessionId: string | null }>(`/api/automations/${id}/run`, { method: "POST" }),

  teamsStatus: () => req<TeamsStatus>("/api/admin/integrations/teams"),
  /** Saves verified bot credentials, or disconnects without them. */
  saveTeams: (revision: string | null, credentials?: { clientId: string; tenantId: string; clientSecret: string }) =>
    req<TeamsStatus>("/api/admin/integrations/teams", {
      method: credentials ? "PUT" : "DELETE", body: JSON.stringify({ revision, ...credentials }),
    }),
  /** "Add to Microsoft Teams": starts a Microsoft device code sign-in. Moyai then creates and saves the bot. */
  startTeamsSetup: (revision: string | null) =>
    req<TeamsSetupView>("/api/admin/integrations/teams/setup", { method: "POST", body: JSON.stringify({ revision }) }),
  teamsSetup: (id: string) => req<TeamsSetupView>(`/api/admin/integrations/teams/setup/${encodeURIComponent(id)}`),
  chooseTeamsSubscription: (id: string, subscriptionId: string) =>
    req<TeamsSetupView>(`/api/admin/integrations/teams/setup/${encodeURIComponent(id)}/subscription`, {
      method: "PUT", body: JSON.stringify({ subscriptionId }),
    }),
  cancelTeamsSetup: (id: string) =>
    fetch(`/api/admin/integrations/teams/setup/${encodeURIComponent(id)}`, { method: "DELETE" }).then(() => undefined, () => undefined),
  /** The Teams app ZIP for the saved bot, for uploading as a custom app. */
  teamsPackageUrl: "/api/admin/integrations/teams/package",
  slackStatus: () => req<SlackStatus>("/api/admin/integrations/slack"),
  saveSlackApp: (revision: string | null, credentials: { clientId: string; clientSecret: string; signingSecret: string }) =>
    req<SlackStatus>("/api/admin/integrations/slack", { method: "PUT", body: JSON.stringify({ revision, ...credentials }) }),
  startSlackOAuth: () =>
    req<{ url: string }>("/api/admin/integrations/slack/oauth/start", { method: "POST" }),
  disconnectSlack: (revision: string) =>
    req<SlackStatus>("/api/admin/integrations/slack", { method: "DELETE", body: JSON.stringify({ revision }) }).then(slackChanged),
  slackBot: () => req<{
    available: boolean; bot: string | null; workspace: string | null; linked: boolean
    allowChannelTools?: boolean; allowOrganization?: boolean
  }>("/api/integrations/slack"),
  setSlackPreferences: (changes: { allowChannelTools?: boolean; allowOrganization?: boolean }) =>
    req("/api/integrations/slack/preferences", { method: "PATCH", body: JSON.stringify(changes) }),
  slackSessions: (signal: AbortSignal) => req<{ sessions: string[] }>("/api/integrations/slack/threads", { signal }),
  slackSync: (id: string) => req<SlackSync>(`/api/integrations/slack/threads/${encodeURIComponent(id)}/sync`),
  syncToSlack: (id: string, body: SlackSyncRequest) =>
    req<SlackSync>(`/api/integrations/slack/threads/${encodeURIComponent(id)}/sync`,
      { method: "POST", body: JSON.stringify(body) }).then(slackChanged),
  slackChannel: (id: string, signal: AbortSignal) =>
    req<{ name?: string }>(`/api/integrations/slack/channels/${encodeURIComponent(id)}`, { signal }),
  slackUser: (id: string, signal: AbortSignal) =>
    req<{ name?: string }>(`/api/integrations/slack/users/${encodeURIComponent(id)}`, { signal }),
  slackAvatar: () => req<{ avatarUrl?: string }>("/api/integrations/slack/avatar"),
  slackThread: (id: string, signal: AbortSignal, cursor?: string, oldest?: string) => {
    const query = new URLSearchParams()
    if (cursor) query.set("cursor", cursor)
    if (oldest) query.set("oldest", oldest)
    return req<SlackThreadPage>(`/api/integrations/slack/threads/${encodeURIComponent(id)}?${query}`, { signal })
  },
  linkSlack: (code: string, allowTools: boolean) =>
    req<{ ok: true; allowOrganization: boolean }>("/api/integrations/slack/link", {
      method: "POST", body: JSON.stringify({ code, allowTools, allowChannelTools: allowTools }),
    }).then(slackChanged),
  /** AgentChat surfaces with the shared linking routes, such as Microsoft Teams. 404 when the surface is off. */
  chatSurfaceStatus: (surface: string) =>
    req<{ available: boolean; linked: boolean; openUrl?: string }>(`/api/integrations/${encodeURIComponent(surface)}`),
  chatSurfaceSharing: (surface: string, sessionId: string) =>
    req<{ shared: boolean }>(`/api/integrations/${encodeURIComponent(surface)}/sessions/${encodeURIComponent(sessionId)}`),
  linkChatSurface: (surface: string, code: string, allowTools: boolean) =>
    req<{ ok: true; allowOrganization: boolean }>(`/api/integrations/${encodeURIComponent(surface)}/link`, {
      method: "POST", body: JSON.stringify({ code, allowTools, allowChannelTools: allowTools }),
    }),
  confirmChatSignIn: (surface: string, token: string) =>
    req<{ ok: true; resuming?: boolean }>(`/api/integrations/${encodeURIComponent(surface)}/sign-in`, { method: "POST", body: JSON.stringify({ token }) }),
  confirmSlackSignIn: (token: string) =>
    req<{ ok: true; resuming?: boolean }>("/api/integrations/slack/sign-in", { method: "POST", body: JSON.stringify({ token }) }),
  previewSlackProfileLink: (token: string) =>
    req<SlackProfileLinkPreview>("/api/integrations/slack/profile-link/preview", { method: "POST", body: JSON.stringify({ token }) }),
  confirmSlackProfileLink: (token: string, allowTools: boolean) =>
    req<{ ok: true; resuming: boolean }>("/api/integrations/slack/profile-link", {
      method: "POST", body: JSON.stringify({ token, allowTools }),
    }).then(slackChanged),
  listGatewayAgents: () => req<{ agents: GatewayAgent[] }>("/api/integrations/agents"),
  listGatewayMcps: (signal?: AbortSignal, botId?: string) =>
    req<{ mcps: GatewayMcpServer[]; catalog?: CatalogConnector[]; dashboardUrl?: string; connectUrl?: string }>(
      `/api/integrations/mcps${botId ? `?botId=${encodeURIComponent(botId)}` : ""}`, { signal }),
  saveConnectorOAuthClient: (serverId: string, client: { clientId: string; clientSecret: string }) =>
    req<{ saved: true }>(`/api/integrations/mcps/${encodeURIComponent(serverId)}/oauth-client`, { method: "PUT", body: JSON.stringify(client) }),
  gatewayModels: () => req<GatewayModelsView>("/api/integrations/gateway-models"),
  gatewayModelCatalog: (provider: string) =>
    req<GatewayModelCatalogView>(`/api/integrations/gateway-model-catalog?provider=${encodeURIComponent(provider)}`),
  addGatewayProvider: (body: GatewayProviderInput) =>
    req<{ saved: true }>("/api/integrations/gateway-providers", { method: "POST", body: JSON.stringify(body) }),
  removeGatewayProvider: (name: string) =>
    req<{ deleted: true }>(`/api/integrations/gateway-providers/${encodeURIComponent(name)}`, { method: "DELETE" }),
  addGatewayModel: (body: GatewayModelInput) =>
    req<{ saved: true }>("/api/integrations/gateway-models", { method: "POST", body: JSON.stringify(body) }),
  removeGatewayModel: (id: string) =>
    req<{ deleted: true }>(`/api/integrations/gateway-models/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listGatewayTools: (signal: AbortSignal, serverId: string) =>
    req<{ tools: { name: string; description?: string }[] }>(`/api/integrations/mcps/${encodeURIComponent(serverId)}/tools`, { signal }),
  listConnections: () => req<{ connections: Connection[] }>("/api/connections"),
  createConnection: (body: { provider: Connection["provider"]; displayName: string; scope?: Connection["scope"] }) =>
    req<{ connection: Connection }>("/api/connections", { method: "POST", body: JSON.stringify(body) }),
  deleteConnection: (id: string) => req<{ ok: boolean }>(`/api/connections/${id}`, { method: "DELETE" }),
  getUsageAnalytics: (
    params: {
      days?: UsageAnalyticsDays
      scope?: UsageAnalyticsScope
      feature?: UsageAnalyticsFeature
      teamId?: string
      harnessId?: string
      timeZone?: string
      refresh?: boolean
    } = {},
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams()
    if (params.days) query.set("days", String(params.days))
    if (params.scope) query.set("scope", params.scope)
    if (params.feature) query.set("feature", params.feature)
    if (params.teamId) query.set("teamId", params.teamId)
    if (params.harnessId) query.set("harnessId", params.harnessId)
    if (params.timeZone) query.set("timeZone", params.timeZone)
    if (params.refresh) query.set("refresh", "1")
    const suffix = query.toString() ? `?${query.toString()}` : ""
    return req<UsageAnalyticsResponse>(`/api/analytics/usage${suffix}`, { signal })
  },
}

export type StreamState = "connecting" | "open" | "reconnecting" | "closed"

// The server sends a heartbeat this often. Two missed in a row mean the connection is dead.
const STREAM_HEARTBEAT_MS = 15_000
const STREAM_SILENCE_MS = 2 * STREAM_HEARTBEAT_MS + 5_000
// A page that was put aside is handed the frames it missed a moment after it returns, so silence is judged after that.
const STREAM_SETTLE_MS = 1_500
// A connection attempt still unanswered after this long is on a network that is not answering.
const STREAM_CONNECT_MS = 10_000

/**
 * An EventSource that comes back as soon as the device can reach the server again. Left alone, the browser
 * waits out its own three second timer after a drop and never retries a stream the server refused, so a phone
 * that returns from the background or changes network shows stale work for seconds, or until a reload.
 * `url` is read on every connection, so a stream with a cursor resumes after the last event it received.
 */
function followStream(
  url: () => string,
  onData: (data: string) => void,
  onStateChange?: (state: StreamState) => void,
): () => void {
  let closedByCaller = false
  let openedOnce = false
  let dropped = false
  let startedAt = 0
  // When the server last proved the connection alive. Only a server that sends heartbeats can go quiet:
  // `pings` says the server has sent one on some connection, `pinged` that it has on this one.
  let heardAt = 0
  let pings = false
  let pinged = false
  let watch: ReturnType<typeof setTimeout> | undefined
  let settle: ReturnType<typeof setTimeout> | undefined
  let es: EventSource
  const connect = () => {
    if (closedByCaller) return
    const source = new EventSource(url())
    es = source
    dropped = false
    pinged = false
    startedAt = heardAt = Date.now()
    source.onopen = () => {
      if (closedByCaller || source !== es) return
      openedOnce = true
      dropped = false
      heardAt = Date.now()
      onStateChange?.("open")
    }
    source.addEventListener("ping", () => {
      if (closedByCaller || source !== es) return
      pings = pinged = true
      heardAt = Date.now()
      // Armed by the first heartbeat, so a server that sends none is never taken for a dead connection.
      watchSilence()
    })
    source.onerror = () => {
      if (closedByCaller || source !== es) return
      dropped = true
      if (source.readyState === EventSource.CLOSED) {
        onStateChange?.("closed")
      } else if (openedOnce || source.readyState === EventSource.CONNECTING) {
        onStateChange?.("reconnecting")
      }
    }
    source.onmessage = (msg) => {
      if (closedByCaller || source !== es) return
      heardAt = Date.now()
      onData(msg.data)
    }
  }
  const page = typeof window !== "undefined" && typeof window.addEventListener === "function" && window.document ? window : undefined
  const hidden = () => page?.document.visibilityState === "hidden"
  // A connection can die without an error, as when a phone changes network: the server then goes quiet.
  const silent = () => pings && es.readyState === EventSource.OPEN && Date.now() - heardAt > STREAM_SILENCE_MS
  const replace = () => {
    clearTimeout(settle)
    settle = undefined
    es.close()
    onStateChange?.("reconnecting")
    connect()
  }
  // Silence alone is judged a moment later: the frames a page missed while it was put aside arrive first,
  // and a connection they arrive on is alive.
  const suspect = () => {
    if (closedByCaller || hidden() || !silent() || settle !== undefined) return
    settle = setTimeout(() => {
      settle = undefined
      if (closedByCaller || hidden() || !silent()) return
      // A connection that never sent a heartbeat may be to a server that sends none. It is replaced this
      // once, and the next one is not judged until it has sent one.
      if (!pinged) pings = false
      replace()
    }, STREAM_SETTLE_MS)
  }
  // Looks again at the moment the silence would be too long, not on a fixed beat, so a dead connection is
  // replaced as soon as it can be known to be dead. Past that moment it looks again a heartbeat later.
  const watchSilence = () => {
    if (watch !== undefined || closedByCaller) return
    const left = heardAt + STREAM_SILENCE_MS - Date.now()
    watch = setTimeout(() => {
      watch = undefined
      suspect()
      watchSilence()
    }, left >= 0 ? left + 1 : STREAM_HEARTBEAT_MS)
  }
  // The page is in front again or the network is back: a stream that dropped, was refused, was closed by the
  // browser without an error, or is still trying to connect long after it should have, reconnects now.
  const wake = () => {
    if (closedByCaller || hidden()) return
    const connecting = es.readyState === EventSource.CONNECTING && Date.now() - startedAt > STREAM_CONNECT_MS
    if (dropped || connecting || es.readyState === EventSource.CLOSED) replace()
    else suspect()
  }
  onStateChange?.("connecting")
  connect()
  page?.addEventListener("online", wake)
  page?.addEventListener("pageshow", wake)
  page?.document.addEventListener("visibilitychange", wake)
  return () => {
    closedByCaller = true
    clearTimeout(watch)
    clearTimeout(settle)
    page?.removeEventListener("online", wake)
    page?.removeEventListener("pageshow", wake)
    page?.document.removeEventListener("visibilitychange", wake)
    es.close()
  }
}

/**
 * Follows the session list. Each change names the rows that changed, or null when the whole list has to
 * be loaded again. A server that predates signals sends the whole list in every frame, which reads as null.
 */
export function subscribeSessions(
  /** The rows that changed, with the new and the removed ones beside them, or null for the whole list. */
  onChanged: (ids: string[] | null, also?: { added: string[]; removed: string[] }) => void,
  onStateChange?: (state: StreamState) => void,
): () => void {
  // `rows=1` says this page can place a new row and drop a removed one, so those are named too.
  // A server that predates it sends the whole-list signal for them, as before.
  return followStream(() => "/api/sessions/stream?signal=1&ping=1&rows=1", (text) => {
    try {
      const data = JSON.parse(text) as { sessions?: unknown; changed?: unknown; added?: unknown; removed?: unknown }
      const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === "string")
      if (ids(data?.changed)) onChanged(data.changed, { added: ids(data.added) ? data.added : [], removed: ids(data.removed) ? data.removed : [] })
      else if (data?.changed === "all" || Array.isArray(data?.sessions)) onChanged(null)
    } catch {
      // ignore malformed frames
    }
  }, onStateChange)
}

export function subscribeSessionEvents(
  sessionId: string,
  afterSeq: number,
  onEvent: (evt: SessionEvent) => void,
  onStateChange?: (state: StreamState) => void,
): () => void {
  // A connection opened here starts after the last event this one delivered, so nothing is replayed or skipped.
  let cursor = afterSeq
  return followStream(() => `/api/sessions/${encodeURIComponent(sessionId)}/events?afterSeq=${cursor}&ping=1`, (text) => {
    try {
      const evt = JSON.parse(text) as SessionEvent
      if (typeof evt.seq === "number" && evt.seq > cursor) cursor = evt.seq
      onEvent(evt)
    } catch {
      // ignore
    }
  }, onStateChange)
}
