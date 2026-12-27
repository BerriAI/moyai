import type { Run } from "@moyai/shared"
import { WebSocket } from "ws"
import { z } from "zod"
import type { AuthUser } from "../auth/auth.js"
import type { Store } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { readGatewayErrorText, sanitizeGatewayError } from "./errors.js"
import { callableModels, ModelList } from "./script-models.js"

const TTL = "60m"
const RENEW_UNDER_MS = 30 * 60_000
// The most names LiteLLM takes for one session.
const MAX_MODELS = 200

const Period = z.object({ expires_at: z.coerce.date() })
const Started = Period.extend({ id: z.string().min(1), token: z.string().min(1) })
const McpServers = z.array(z.object({ server_id: z.string().min(1) }))
const Service = z.object({
  name: z.string().min(1),
  type: z.enum(["http", "postgres"]).default("http"),
  url: z.string(),
  extra_hosts: z.array(z.string()).default([]),
  allow: z.array(z.object({ methods: z.array(z.string()), paths: z.array(z.string()), approval: z.literal("required").nullish() })),
  how_to_use: z.string().default(""),
  status: z.enum(["ready", "not_connected", "not_allowed"]),
  connect_url: z.string().nullish(),
})
export type GatewayService = z.infer<typeof Service>
// Leaves out a kind of service that only a newer LiteLLM knows.
const Services = z.object({ services: z.array(z.unknown()) }).transform(({ services }) => ({
  services: services.flatMap(service => Service.safeParse(service).data ?? []),
}))

export class ConnectionRefused extends Error {
  constructor(readonly statusCode: number, readonly code: string) {
    super("LiteLLM did not open this connection")
  }
}

interface Live { id: string; token: string; expires: number }
type AgentRun = Pick<Run, "id" | "sessionId" | "modelId">

/** Whom a run acts for. Without an email it acts for the team alone. */
export interface ActingFor { teamId: string | null; email?: string }

export function actingFor(user: Pick<AuthUser, "email" | "emailVerified" | "teamId">): ActingFor {
  // LiteLLM finds the person by email, so one the sign-in provider does not vouch for could be somebody else's.
  if (!user.email || user.emailVerified === false) {
    throw Object.assign(new Error("Your sign-in has no verified email, so LiteLLM cannot tell who this run is for."), { statusCode: 403 })
  }
  return { teamId: user.teamId, email: user.email }
}

/**
 * One LiteLLM agent session per run and whom it acts for: an automation's model calls act for the
 * team, and its tools for the person who made it. The token stays on this server: the sandbox holds a run
 * credential that only the relay accepts, and the relay sends the token on. LiteLLM then limits
 * every call to what the agent, the team and the person are all allowed.
 */
export class AgentSessions {
  private readonly box: SecretBox

  constructor(
    private readonly store: Store,
    private readonly root: () => Promise<string>,
    private readonly options: { key: string; defaultTeam?: string; sessionSecret: string },
  ) {
    this.box = new SecretBox(options.sessionSecret, "moyai-agent-sessions-v1")
  }

  /** Sends a request as the run, starting its session first if it has none. */
  async request(run: AgentRun, acting: ActingFor, path: string, init: RequestInit): Promise<Response> {
    const { token } = await this.live(run, acting)
    return this.send(token, path, init)
  }

  /** One connection to a database, as the run. Refused with the status and headers LiteLLM gave. */
  async connect(run: AgentRun, acting: ActingFor, path: string): Promise<WebSocket> {
    const { token } = await this.live(run, acting)
    const url = new URL(await this.root() + path)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 30_000, perMessageDeflate: false })
    return new Promise((resolve, reject) => {
      socket.once("open", () => resolve(socket))
      socket.once("unexpected-response", (request, response) => {
        request.destroy()
        reject(new ConnectionRefused(response.statusCode ?? 502, String(response.headers["x-litellm-error"] ?? "")))
      })
      socket.on("error", () => reject(new ConnectionRefused(502, "")))
    })
  }

  /** Renews a session that runs out soon, for a run that only waits for a long query. */
  async keep(run: AgentRun, acting: ActingFor): Promise<void> {
    await this.live(run, acting)
  }

  async services(run: AgentRun, acting: ActingFor): Promise<GatewayService[]> {
    const response = await this.request(run, acting, "/v1/services", { signal: AbortSignal.timeout(10_000) })
    return (await this.answer(response, "list the services of this run", Services)).services
  }

  /** What the agent's models can do. LiteLLM does not show this to a session, so never pass it on to a run. */
  modelInfo(path: string, init: RequestInit): Promise<Response> {
    return this.send(this.options.key, path, init)
  }

  /** Reports what a person answered. LiteLLM refuses anyone but the person the request is for. */
  async decide(approvalId: string, email: string, approved: boolean): Promise<void> {
    await this.platform("POST", `/v1/agent_approvals/${encodeURIComponent(approvalId)}`, "take the answer", z.unknown(),
      { decision: approved ? "approved" : "denied", decided_by: { email } })
  }

  async end(runId: string): Promise<void> {
    await Promise.all([this.endOne(this.key(runId, false)), this.endOne(this.key(runId, true))])
  }

  private async endOne(key: string): Promise<void> {
    const live = this.box.open<Live>(key, await this.store.getGatewayGrant(key))
    if (!live) return
    await this.store.updateGatewayGrant(key, async () => null)
    await this.platform("DELETE", `/v1/agent_sessions/${encodeURIComponent(live.id)}`, "end the agent session", z.unknown())
  }

  private key(runId: string, person: boolean) {
    return `agent-session:${runId}:${person ? "person" : "team"}`
  }

  private async live(run: AgentRun, acting: ActingFor): Promise<Live> {
    const key = this.key(run.id, !!acting.email)
    const fresh = (live: Live | null) => live && live.expires - Date.now() > RENEW_UNDER_MS ? live : undefined
    const saved = fresh(this.box.open<Live>(key, await this.store.getGatewayGrant(key)))
    if (saved) return saved
    let live: Live | undefined
    // The row lock keeps two replicas from starting a session each.
    await this.store.updateGatewayGrant(key, async encrypted => {
      const current = this.box.open<Live>(key, encrypted)
      // One that ran out, for example during a long tool call, is over. The run itself was checked by the relay.
      live = fresh(current) ?? (current && current.expires > Date.now() ? await this.renew(current) : await this.start(run, acting))
      return this.box.seal(key, live)
    })
    return live!
  }

  /** Keeps the session as it is when LiteLLM refuses, so one that an admin ended stays ended. */
  private async renew(live: Live): Promise<Live> {
    try {
      const { expires_at } = await this.platform("POST", `/v1/agent_sessions/${encodeURIComponent(live.id)}/renew`,
        "renew the agent session", Period, { ttl: TTL })
      return { ...live, expires: expires_at.getTime() }
    } catch (error) {
      console.warn("[moyai-gateway]", error instanceof Error ? error.message : "agent session renewal failed")
      return live
    }
  }

  private async start(run: AgentRun, { teamId, email }: ActingFor): Promise<Live> {
    const team = teamId ?? this.options.defaultTeam
    if (!team) throw Object.assign(new Error("This run has no team, and LITELLM_AGENT_TEAM names none."), { statusCode: 403 })
    const listed = new URLSearchParams({ team_id: team, ...(email && { email }) })
    const [models, mcp, { services }] = await Promise.all([
      // Only a person's run can generate images or call more models from scripts.
      email ? this.platform("GET", "/v1/models", "list models", ModelList) : undefined,
      this.platform("GET", "/v1/mcp/server", "list MCP servers", McpServers),
      this.platform("GET", `/v1/services?${listed}`, "list services", Services),
    ])
    // LiteLLM leaves out whatever this team or person may not use.
    const started = await this.platform("POST", "/v1/agent_sessions", "start an agent session", Started, {
      team_id: team,
      ...(email && { on_behalf_of: { email } }),
      models: [...new Set([run.modelId, ...callableModels(models?.data ?? []).map(({ id }) => id)])].slice(0, MAX_MODELS),
      mcp_servers: mcp.map(server => server.server_id),
      services: services.map(service => service.name),
      ttl: TTL,
      metadata: { run_id: run.id, session_id: run.sessionId },
    })
    return { id: started.id, token: started.token, expires: started.expires_at.getTime() }
  }

  private async platform<T>(method: string, path: string, action: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    return this.answer(await this.send(this.options.key, path, {
      method, signal: AbortSignal.timeout(10_000),
      ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }), action, schema)
  }

  private async answer<T>(response: Response, action: string, schema: z.ZodType<T>): Promise<T> {
    if (response.ok) return schema.parse(await response.json())
    const { message } = sanitizeGatewayError(await readGatewayErrorText(response.body))
    throw Object.assign(new Error(`LiteLLM did not ${action} (HTTP ${response.status})${message ? `: ${message}` : "."}`), {
      statusCode: response.status === 403 ? 403 : 502,
    })
  }

  private async send(token: string, path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${token}`)
    return fetch(await this.root() + path, { ...init, headers, redirect: "manual" })
  }
}
