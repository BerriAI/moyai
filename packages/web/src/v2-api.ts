import type {
  Approval,
  Automation,
  Blueprint,
  Bot,
  Connection,
  GatewayMcpServer,
  GitHubRepository,
  GitHubStatus,
  HarnessEntry,
  HarnessFlavor,
  Run,
  Session,
  SessionEvent,
  SetupScriptsView,
  SlackStatus,
} from "@moyai/shared"

export type EditableHarness = HarnessEntry & { editable?: boolean }

export type { GitHubRepository, GitHubStatus } from "@moyai/shared"

export interface ModelItem {
  id: string
  provider: string
}

export interface PoolStatus {
  provider: string
  profile: string
  warmAvailable: number
  boundActive: number
  totalCapacity: number
}

export interface TriggerStatus {
  verificationRequired: boolean
  triggers: Array<{
    provider: "slack" | "webhook"
    configured: boolean
    verification: "slack-signature" | "bearer-token"
    endpoint: string
    accepting: boolean
  }>
}

let signingOut = false

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  })
  if (res.status === 401 && !signingOut) window.dispatchEvent(new Event("moyai-session-ended"))
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error((body as { error?: string }).error ?? `Request failed (${res.status})`)
  }
  return res.json() as Promise<T>
}

export const api = {
  authConfig: () => req<{ mode: string; oidcEnabled?: boolean; oidcIssuer?: string | null }>("/api/auth/config"),
  startGatewayLogin: () => req<{ url: string }>("/api/auth/litellm/start", { method: "POST" }),
  startOidcLogin: () => req<{ url: string }>("/api/auth/oidc/start", { method: "POST" }),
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
  githubRepositories: () => req<{ repositories: GitHubRepository[]; organization: string }>("/api/github/repositories"),
  health: () => req<{ status: string; version: string; runtimeProfile: string }>("/api/health"),
  harnesses: () => req<{ harnesses: EditableHarness[]; settings?: { defaultHarness: string; personalHarnesses: boolean } }>("/api/harnesses"),
  createHarness: (body: {
    name: string
    flavor: HarnessFlavor
    command: string
    args?: string[]
    installScript?: string
    scope?: "personal" | "organization"
    disableNativeSubagents?: boolean
    description?: string
  }) => req<{ harness: EditableHarness }>("/api/harnesses", { method: "POST", body: JSON.stringify(body) }),
  deleteHarness: (id: string) => req<{ ok: boolean }>(`/api/harnesses/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getSetupScripts: () => req<{ setup: SetupScriptsView }>("/api/setup-scripts"),
  saveSetupScripts: (body: { organization?: string; personal?: string; personalEnabled?: boolean }) =>
    req<{ setup: SetupScriptsView }>("/api/setup-scripts", { method: "PUT", body: JSON.stringify(body) }),
  blueprints: () => req<{ blueprints: Blueprint[] }>("/api/blueprints"),
  models: () => req<{ models: ModelItem[] }>("/api/models"),
  runtimeStatus: () => req<{ pool: PoolStatus }>("/api/runtime/status"),

  listSessions: () => req<{ sessions: Session[] }>("/api/sessions"),
  getSession: (id: string) =>
    req<{ session: Session; events: SessionEvent[]; runs: Run[]; approvals: Approval[] }>(
      `/api/sessions/${id}`,
    ),
  createSession: (body: {
    title?: string
    prompt?: string
    harnessId: string
    blueprintId?: string
    modelId: string
    parentSessionId?: string | null
    operationKey?: string
  }) => req<{ session: Session; run: Run | null }>("/api/sessions", { method: "POST", body: JSON.stringify(body) }),
  deleteSession: (id: string) => req<{ ok: boolean }>(`/api/sessions/${id}`, { method: "DELETE" }),
  sendMessage: (sessionId: string, content: string, modelId?: string) =>
    req<{ run: Run; deduplicated: boolean }>(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ content, modelId, operationKey: `op-${crypto.randomUUID()}` }),
    }),
  interruptSession: (sessionId: string) =>
    req<{ ok: boolean }>(`/api/sessions/${sessionId}/interrupt`, { method: "POST" }),
  checkpointSession: (sessionId: string) =>
    req<{ ok: boolean; checkpointKey: string }>(`/api/sessions/${sessionId}/checkpoint`, {
      method: "POST",
    }),
  switchHarness: (sessionId: string, harnessId: string, modelId?: string) =>
    req<{ session: Session }>(`/api/sessions/${sessionId}/switch-harness`, {
      method: "POST",
      body: JSON.stringify({ harnessId, modelId }),
    }),
  decideApproval: (approvalId: string, approved: boolean) =>
    req<{ approval: Approval }>(`/api/approvals/${approvalId}/decide`, {
      method: "POST",
      body: JSON.stringify({ approved }),
    }),

  listBots: () => req<{ bots: Bot[] }>("/api/bots"),
  createBot: (body: Partial<Bot> & { name: string }) =>
    req<{ bot: Bot }>("/api/bots", { method: "POST", body: JSON.stringify(body) }),
  updateBot: (id: string, body: Partial<Bot>) =>
    req<{ bot: Bot }>(`/api/bots/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  openBotChat: (botId: string) => req<{ session: Session }>(`/api/bots/${botId}/chat`, { method: "POST" }),
  delegateBot: (botId: string, prompt: string, operationKey: string, parentSessionId?: string) =>
    req<{ session: Session; run: Run }>(`/api/bots/${botId}/delegate`, {
      method: "POST",
      body: JSON.stringify({ prompt, operationKey, parentSessionId }),
    }),

  listAutomations: () => req<{ automations: Automation[]; schedulerTimezone?: string; nextRuns?: Record<string, string | null> }>("/api/automations"),
  createAutomation: (body: Partial<Automation> & { name: string; prompt: string }) =>
    req<{ automation: Automation }>("/api/automations", { method: "POST", body: JSON.stringify(body) }),
  updateAutomation: (id: string, body: Partial<Automation>) =>
    req<{ automation: Automation }>(`/api/automations/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  runAutomation: (id: string) =>
    req<{ ok: boolean; sessionId: string | null }>(`/api/automations/${id}/run`, { method: "POST" }),

  slackStatus: () => req<SlackStatus>("/api/admin/integrations/slack"),
  connectSlack: (revision: string | null, botToken: string, appToken: string) =>
    req<SlackStatus>("/api/admin/integrations/slack", { method: "PUT", body: JSON.stringify({ revision, botToken, appToken }) }),
  disconnectSlack: (revision: string) =>
    req<SlackStatus>("/api/admin/integrations/slack", { method: "DELETE", body: JSON.stringify({ revision }) }),
  slackBot: () => req<{ bot: string | null; workspace: string | null }>("/api/integrations/slack"),
  linkSlack: (code: string, allowTools: boolean) =>
    req("/api/integrations/slack/link", { method: "POST", body: JSON.stringify({ code, allowTools }) }),
  listGatewayMcps: () => req<{ mcps: GatewayMcpServer[]; gatewayBaseUrl: string }>("/api/integrations/mcps"),
  triggerStatus: () => req<TriggerStatus>("/api/integrations/triggers/status"),
  listConnections: () => req<{ connections: Connection[] }>("/api/connections"),
  createConnection: (body: { provider: Connection["provider"]; displayName: string; scope?: Connection["scope"] }) =>
    req<{ connection: Connection }>("/api/connections", { method: "POST", body: JSON.stringify(body) }),
  deleteConnection: (id: string) => req<{ ok: boolean }>(`/api/connections/${id}`, { method: "DELETE" }),
}

export function subscribeSessionEvents(
  sessionId: string,
  afterSeq: number,
  onEvent: (evt: SessionEvent) => void,
): () => void {
  const es = new EventSource(`/api/sessions/${sessionId}/events?afterSeq=${afterSeq}`)
  es.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(msg.data) as SessionEvent)
    } catch {
      // ignore
    }
  }
  return () => es.close()
}
