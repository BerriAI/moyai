import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { MCP_CONSENT_PATH, McpAuthorizationRequest, McpCallbackSettings, type Automation, type Run, type Session } from "@moyai/shared"
import { serveMcp } from "@moyai/shared/mcp-http"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { actingUser, getRequestUser, injectAsUser, type AuthUser } from "../auth/auth.js"
import { MCP_PATH, McpOAuth, McpOAuthError } from "../auth/mcp-oauth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { requestSessions } from "../runtime/incognito.js"
import { mcpCreatePrefix } from "../runtime/tasks.js"
import { createAutomationInput, updateAutomationInput } from "./automation-inputs.js"
import { terminalSessionLookup, terminalSessionLookupInstruction } from "./session-lookup-result.js"
import { registerSessionLookupTools } from "./session-lookup.js"

const OUTPUT_CHARS = 8_000
const INSTRUCTIONS = [
  "Moyai runs coding agents in cloud sandboxes. These tools act as the signed-in Moyai user.",
  "create_session starts work and returns at once with a session ID. Work can take minutes to hours: tell the user it started, then call get_session for its status, output or failure, waiting at least 30 seconds between checks.",
  "Use send_message to follow up or steer. When get_session lists pendingApprovals, only the user can decide them, at the session URL.",
].join(" ")

const sessionId = z.string().trim().min(1).max(200).describe("Session ID from create_session or search_sessions.")
const harnessId = z.string().trim().min(1).max(200).optional().describe("Harness ID from list_models, such as claude-code or codex.")
const modelId = z.string().trim().min(1).max(512).optional().describe("Model ID from list_models.")
const readOnly = { readOnlyHint: true, openWorldHint: false }

const result = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] })

class RouteRefused extends Error {}

/** The OAuth server for `/api/mcp`. A deployment with a stored sign-in session lets approvals end with it. */
export function createMcpOAuth(
  config: AppConfig, store: Store, callbacks: () => Promise<string[]>,
  login?: { senderLogin: {
    account?: (userId: string, revision?: string, scope?: "sender") => Promise<unknown>
    accountForSubject?: (subject: string) => Promise<unknown>
    grantStatus?: (userId: string) => Promise<{ active: boolean; reason?: string; signedInAt?: number } | undefined>
  } },
) {
  const sender = login?.senderLogin
  // A linked subject renews past the browser session's own deadline, which a bare account lookup refuses.
  const renew = async (user: { id: string; subject?: string }) => user.subject && sender?.accountForSubject
    ? sender.accountForSubject(user.subject) : sender?.account?.(user.id, undefined, "sender")
  return new McpOAuth(config, store, callbacks, undefined, sender?.grantStatus, sender && renew)
}

const CALLBACKS_SETTING = "mcp_callbacks"

/** The callbacks an admin saved. Anything unreadable counts as none. */
export async function mcpCallbacks(store: Pick<Store, "getSetting">): Promise<string[]> {
  const saved = McpCallbackSettings.safeParse((await store.getSetting(CALLBACKS_SETTING))?.value)
  return saved.success ? saved.data.callbacks : []
}

/** Lets a person's own MCP client, such as Claude Code, start and manage their Moyai work. */
export function registerManagementMcp(app: FastifyInstance, config: AppConfig, store: Store, oauth: McpOAuth) {
  // Every change goes through the route the web app uses, so its permission, policy and rate checks apply.
  // Acting as the person also keeps incognito chats and bots out of reach, as it does for agents inside Moyai.
  async function call<T>(user: AuthUser, method: "GET" | "POST" | "PATCH", url: string, body?: object): Promise<T> {
    const response = await injectAsUser(user, headers => app.inject({ method, url, headers, ...(body && { payload: body }) }))
    if (response.statusCode < 400) return response.json<T>()
    let reason: unknown
    try {
      const failure = response.json<{ error?: unknown; issues?: { path: (string | number)[]; message: string }[] }>()
      reason = failure.issues?.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ") || failure.error
    } catch { /* not JSON */ }
    throw new RouteRefused(response.statusCode < 500 && typeof reason === "string" ? reason
      : "Moyai could not complete this request. Check the session or automation in Moyai before trying again.")
  }

  const summary = (session: Session) => ({
    id: session.id, title: session.title, status: session.status, harnessId: session.harnessId, modelId: session.modelId,
    createdAt: session.createdAt, lastActiveAt: session.lastActiveAt,
    url: `${oauth.origin}/sessions/${encodeURIComponent(session.id)}`,
  })
  const turn = (run: Run) => ({ id: run.id, status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, error: run.error })

  function createMcp(user: AuthUser) {
    const server = new McpServer({ name: "moyai", version: "1.0.0" }, { instructions: INSTRUCTIONS })
    const sessions = () => requestSessions(store, user.id, true)
    const owned = async (id: string) => (await sessions()).find(session => session.id === id)
    async function attempt(action: () => Promise<unknown>) {
      try {
        const data = await action()
        return data === undefined ? terminalSessionLookup() : result(data)
      } catch (error) {
        const text = error instanceof RouteRefused ? error.message : "Moyai could not complete this request. Try again."
        return { isError: true, content: [{ type: "text" as const, text }] }
      }
    }

    server.registerTool("create_session", {
      title: "Start a cloud session",
      description: "Start a Moyai agent on a task in its own cloud sandbox. Returns the session ID and URL immediately, before the work finishes. A failed call may still have started work, so pass operationKey and reuse it when retrying.",
      inputSchema: {
        prompt: z.string().trim().min(1).max(200_000).describe("The complete task. The agent cannot see this conversation or local files, so name repositories, branches and expected results."),
        title: z.string().trim().min(1).max(200).optional(),
        harnessId, modelId,
        operationKey: z.string().trim().min(1).max(200).optional().describe("Reuse the same key when retrying the same prompt so only one session is started. Use a new key for new work."),
      },
    }, ({ operationKey, ...input }) => attempt(async () => {
      const { session, run } = await call<{ session: Session; run: Run | null }>(user, "POST", "/api/sessions",
        { ...input, ...(operationKey && { operationKey: mcpCreatePrefix + operationKey }) })
      return { session: summary((await store.getSession(session.id)) ?? session), turn: run && turn(run) }
    }))

    server.registerTool("get_session", {
      title: "Check a session",
      description: `Get a session's status, harness, model, latest turn, pending approvals and, once the turn ends, its final reply or error. ${terminalSessionLookupInstruction}`,
      inputSchema: { sessionId }, annotations: readOnly,
    }, input => attempt(async () => {
      const session = await owned(input.sessionId)
      if (!session) return
      const [[latest], approvals] = await Promise.all([
        store.listRuns(session.id, { authored: true }), store.listApprovals(session.id),
      ])
      // Only this turn's own reply: one that ended without replying must not show an earlier turn's.
      const output = latest?.finishedAt ? await store.runReply(session.id, latest.id, OUTPUT_CHARS + 1) : null
      return {
        session: summary(session), latestTurn: latest ? turn(latest) : null,
        // Never end on half of a character that takes two code units.
        output: output && output.length > OUTPUT_CHARS ? `${output.slice(0, OUTPUT_CHARS).replace(/[\uD800-\uDBFF]$/, "")}… [truncated]` : output,
        needsYou: session.needsYou ?? null,
        pendingApprovals: approvals.filter(approval => approval.status === "pending")
          .map(({ id, toolName, summary, createdAt }) => ({ id, toolName, summary, createdAt })),
      }
    }))

    registerSessionLookupTools(server, store, user.id, sessions)

    server.registerTool("send_message", {
      title: "Message a session",
      description: "Send a follow-up to a session. It steers the turn that is running when the harness supports that; otherwise it starts or queues a turn. Returns immediately.",
      inputSchema: {
        sessionId, message: z.string().trim().min(1).max(200_000),
        operationKey: z.string().trim().min(1).max(200).optional().describe("Reuse the same key when retrying a message so it is delivered once."),
      },
    }, input => attempt(async () => {
      if (!await owned(input.sessionId)) return
      const sent = await call<{ run?: Run; steered?: boolean; deduplicated?: boolean }>(user, "POST",
        `/api/sessions/${encodeURIComponent(input.sessionId)}/messages`, { content: input.message, operationKey: input.operationKey })
      return { sessionId: input.sessionId, delivery: sent.steered ? "steered" : sent.deduplicated ? "already_sent" : "started", turn: sent.run ? turn(sent.run) : null }
    }))

    server.registerTool("set_session_model", {
      title: "Change a session's model or harness",
      description: "Change the model, the harness or both for an idle session's next turns. When changing harness, also pass a model that harness supports. If the result has a different session ID, continue there.",
      inputSchema: { sessionId, harnessId, modelId },
    }, input => attempt(async () => {
      if (!input.harnessId && !input.modelId) throw new RouteRefused("Choose a model, a harness or both.")
      const session = await owned(input.sessionId)
      if (!session) return
      const switched = await call<{ session: Session }>(user, "POST", `/api/sessions/${encodeURIComponent(session.id)}/switch-harness`,
        { harnessId: input.harnessId ?? session.harnessId, modelId: input.modelId, inPlace: true })
      return { session: summary(switched.session) }
    }))

    server.registerTool("list_models", {
      title: "List models and harnesses",
      description: "List the harnesses and models this user can choose, and the defaults for a new session.",
      inputSchema: {}, annotations: readOnly,
    }, () => attempt(async () => {
      const [{ harnesses, defaults }, { models }] = await Promise.all([
        call<{ harnesses: { id: string; name: string }[]; defaults: object }>(user, "GET", "/api/harnesses"),
        call<{ models: { id: string; name: string; harnessIds?: string[] }[] }>(user, "GET", "/api/models"),
      ])
      return {
        defaults, harnesses: harnesses.map(({ id, name }) => ({ id, name })),
        models: models.map(({ id, name, harnessIds }) => ({ id, name, harnessIds })),
      }
    }))

    const savedAutomations = () => call<{ automations: Automation[]; nextRuns: Record<string, string | null> }>(user, "GET", "/api/automations")
    const automation = ({ webhookToken: _secret, ...saved }: Automation) => saved
    server.registerTool("list_automations", {
      title: "List automations",
      description: "List this user's automations with their schedule, instructions, next run and last run.",
      inputSchema: {}, annotations: readOnly,
    }, () => attempt(async () => {
      const { automations, nextRuns } = await savedAutomations()
      return { automations: automations.map(saved => ({ ...automation(saved), nextRunAt: nextRuns[saved.id] ?? null })) }
    }))

    // A generic webhook's token is shown once, to whoever sets the trigger. Here that would be the agent, or nobody.
    const automationNote = "Generic webhook triggers are set up in Moyai, which shows the person their private token once."
    const refuseWebhook = (next: Partial<Automation>, saved?: Automation) => {
      const generic = (item?: Partial<Automation>) => item?.triggerType === "webhook" && item.webhookProvider === "webhook"
      if (generic({ ...saved, ...next }) && !generic(saved)) {
        throw new RouteRefused("Set up a generic webhook trigger in Moyai under Automations, where its private token is shown once. Schedules, Slack and GitHub triggers work here.")
      }
    }
    server.registerTool("create_automation", {
      title: "Create an automation",
      description: `Create a scheduled (five-field cronExpression and IANA timezone) or event-driven automation that starts a new session on each run. ${automationNote}`,
      inputSchema: createAutomationInput,
    }, input => attempt(async () => {
      refuseWebhook(input)
      return { automation: automation((await call<{ automation: Automation }>(user, "POST", "/api/automations", input)).automation) }
    }))

    server.registerTool("update_automation", {
      title: "Update an automation",
      description: `Change an automation's name, instructions, schedule, model, reasoning effort or harness, or pause and resume it with enabled. ${automationNote}`,
      inputSchema: updateAutomationInput,
    }, ({ id, ...patch }) => attempt(async () => {
      if (patch.triggerType || patch.webhookProvider) refuseWebhook(patch, (await savedAutomations()).automations.find(saved => saved.id === id))
      return { automation: automation((await call<{ automation: Automation }>(user, "PATCH", `/api/automations/${encodeURIComponent(id)}`, patch)).automation) }
    }))
    return server
  }

  const metadataPath = "/.well-known/oauth-protected-resource"
  for (const path of [metadataPath, metadataPath + MCP_PATH]) {
    app.get(path, async () => ({ resource: oauth.resource, authorization_servers: [oauth.origin], bearer_methods_supported: ["header"] }))
  }
  app.get("/.well-known/oauth-authorization-server", async () => ({
    issuer: oauth.origin,
    authorization_endpoint: oauth.origin + MCP_CONSENT_PATH,
    registration_endpoint: `${oauth.resource}/oauth/register`,
    token_endpoint: `${oauth.resource}/oauth/token`,
    revocation_endpoint: `${oauth.resource}/oauth/revoke`,
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"], revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
  }))

  const bearer = (request: FastifyRequest) => /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1]
  app.route({
    method: ["GET", "POST", "DELETE"], url: MCP_PATH,
    config: { rateLimit: {
      max: 600, timeWindow: "1 minute",
      // A gateway sends everyone's calls from one address, so count by approval. Anything else counts by address.
      keyGenerator: (request: FastifyRequest) => oauth.approval(bearer(request)) ?? request.ip,
    } },
    async handler(request, reply) {
      const token = bearer(request)
      const user = token ? await oauth.authenticate(token) : null
      if (!user) {
        return reply.code(401).header("www-authenticate",
          `Bearer ${token ? 'error="invalid_token", ' : ""}resource_metadata="${oauth.origin}${metadataPath}${MCP_PATH}"`)
          .send({ error: "Connect to Moyai with OAuth." })
      }
      // The gateway forwards this header when the server is registered with it in extra_headers. A Moyai agent
      // has tools bound to its own turn, and must not swap them for its owner's full access.
      if (request.headers["x-moyai-session-id"] !== undefined) {
        return reply.code(403).send({ error: "Use this session's own Moyai tools instead." })
      }
      // Stateless: there is no stream to open and no transport session to end.
      if (request.method !== "POST") return reply.code(405).header("allow", "POST").send({ error: "Use POST." })
      return serveMcp(createMcp(user), request, reply)
    },
  })

  async function answer(reply: FastifyReply, action: () => Promise<unknown>) {
    reply.header("cache-control", "no-store")
    try { return await action() }
    catch (error) {
      if (!(error instanceof McpOAuthError)) throw error
      return reply.code(error.statusCode).send({ error: error.code, error_description: error.message })
    }
  }
  app.register(async forms => {
    forms.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))))
    })
    forms.post(`${MCP_PATH}/oauth/register`, async (request, reply) => answer(reply, async () => {
      const client = await oauth.register(request.body)
      reply.code(201)
      return client
    }))
    forms.post(`${MCP_PATH}/oauth/token`, async (request, reply) => answer(reply, () => oauth.token(request.body)))
    forms.post(`${MCP_PATH}/oauth/revoke`, async (request, reply) => answer(reply, async () => {
      const { token } = (request.body ?? {}) as { token?: unknown }
      if (typeof token !== "string") throw new McpOAuthError("invalid_request", "Expected a token.")
      await oauth.revoke(token)
      return {}
    }))
  })

  // Only a person in the browser can grant or remove access, never an agent acting for them.
  const person = (request: FastifyRequest) => actingUser(request) ? null : getRequestUser(request, config)
  const Consent = z.object({ request: McpAuthorizationRequest, approved: z.boolean().optional() }).strict()
  app.post(`${MCP_PATH}/oauth/consent`, async (request, reply) => {
    const user = person(request)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    const input = Consent.parse(request.body)
    try {
      return input.approved === undefined ? await oauth.review(input.request)
        : { url: await oauth.decide(user, input.request, input.approved) }
    } catch (error) {
      if (!(error instanceof McpOAuthError)) throw error
      return reply.code(error.statusCode).send({ error: error.message })
    }
  })
  const callbacksPath = "/api/admin/settings/mcp-callbacks"
  const admin = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage MCP client callbacks." })
  }
  app.get(callbacksPath, { preHandler: admin }, async () => ({ callbacks: await mcpCallbacks(store) }))
  app.put(callbacksPath, { preHandler: admin }, async request => {
    const callbacks = [...new Set(McpCallbackSettings.parse(request.body).callbacks)]
    await store.putSetting(CALLBACKS_SETTING, { callbacks })
    return { callbacks }
  })

  app.get(`${MCP_PATH}/connections`, async (request, reply) => {
    const user = person(request)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    return { connections: await oauth.connections(user) }
  })
  app.delete<{ Params: { id: string } }>(`${MCP_PATH}/connections/:id`, async (request, reply) => {
    const user = person(request)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (!await oauth.disconnect(user, request.params.id)) return reply.code(404).send({ error: "Connection not found" })
    return { ok: true }
  })
}
