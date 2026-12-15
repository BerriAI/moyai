import type {
  Approval,
  Automation,
  Blueprint,
  Bot,
  Connection,
  GatewayMcpServer,
  GitHubRepository,
  GitHubStatus,
  GitHubSettings,
  GitHubSettingsView,
  HarnessEntry,
  Run,
  Session,
  SessionEvent,
} from "@moyai/shared"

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

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  })
  if (res.status === 401) window.dispatchEvent(new Event("moyai-session-ended"))
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error((body as { error?: string }).error ?? `Request failed (${res.status})`)
  }
  return res.json() as Promise<T>
}

export const api = {
  authConfig: () => req<{ mode: string }>("/api/auth/config"),
  startGatewayLogin: () => req<{ url: string }>("/api/auth/litellm/start", { method: "POST" }),
  logout: () => req("/api/auth/logout", { method: "POST" }),
  githubStatus: () => req<GitHubStatus>("/api/github/status"),
  githubSettings: () => req<GitHubSettingsView>("/api/github/settings"),
  startGitHubRegistration: (revision: string, organization: string, githubMcp: boolean) =>
    req<{ url: string; manifest: object }>("/api/github/settings/manifest", {
      method: "POST", body: JSON.stringify({ revision, organization, githubMcp }),
    }),
  saveGitHubSettings: (settings: GitHubSettings, revision: string) =>
    req("/api/github/settings", { method: "PUT", body: JSON.stringify({ settings, revision }) }),
  testGitHubSettings: (settings: GitHubSettings, revision: string) =>
    req<{ url?: string; message?: string }>("/api/github/settings/test", { method: "POST", body: JSON.stringify({ settings, revision }) }),
  disconnectGitHub: () => req("/api/github/disconnect", { method: "POST" }),
  githubRepositories: () => req<{ repositories: GitHubRepository[]; organization: string | null }>("/api/github/repositories"),
  health: () => req<{ status: string; version: string; runtimeProfile: string }>("/api/health"),
  harnesses: () => req<{ harnesses: HarnessEntry[] }>("/api/harnesses"),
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
  delegateBot: (botId: string, prompt: string) =>
    req<{ session: Session; run: Run }>(`/api/bots/${botId}/delegate`, {
      method: "POST",
      body: JSON.stringify({ prompt }),
    }),

  listAutomations: () => req<{ automations: Automation[]; schedulerTimezone?: string; nextRuns?: Record<string, string | null> }>("/api/automations"),
  createAutomation: (body: Partial<Automation> & { name: string; prompt: string }) =>
    req<{ automation: Automation }>("/api/automations", { method: "POST", body: JSON.stringify(body) }),
  updateAutomation: (id: string, body: Partial<Automation>) =>
    req<{ automation: Automation }>(`/api/automations/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  runAutomation: (id: string) =>
    req<{ ok: boolean; sessionId: string | null }>(`/api/automations/${id}/run`, { method: "POST" }),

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
