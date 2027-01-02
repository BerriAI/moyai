import { groupsKey } from "../auth/saved-groups.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import { wakePrefix } from "../runtime/tasks.js"
import { writeOrganizationInstructions, writeResponsePreference } from "../response-preferences.js"
import assert from "node:assert/strict"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { Readable } from "node:stream"
import { describe, it } from "node:test"
import { isDeepStrictEqual } from "node:util"
import Fastify from "fastify"
import { context, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { ALWAYS_LOAD_TOOL_META, AutomationSchema, BotSchema, type Bot, type Run, type RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { githubPrincipal } from "../credentials/grants.js"
import type { Store } from "../db/store.js"
import { GitHubAccess } from "../github.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { createServer } from "../index.js"
import { acpPeerToken, internalMcpAccess } from "../runtime/delegation-access.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import { ATTACHED_FILE_CHUNK_BYTES, moyaiApiFailure } from "./orchestration.js"
import { outcomeStore } from "../plugins/outcomes/store.js"
import { botStore } from "../plugins/bots/store.js"

function fixture(mode = "dev", endpoints: string[] = [], store?: Store) {
  return createServer({
    config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: mode,
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: "https://moyai.example.test",
      MOYAI_AUTH_PROXY_SECRET: randomBytes(24).toString("hex"),
      MOYAI_SESSION_SECRET: randomBytes(24).toString("hex"),
    }),
    sandboxes: new WarmEndpointPoolProvider(endpoints),
    store,
  })
}

async function activeRun(store: Store, sessionId: string, id: string, initiatorSource: Run["initiatorSource"] = "web") {
  const original = (await store.getSession(sessionId))!
  const session = original.sandboxId ? original : (await store.updateSession(sessionId, { sandboxId: `sbx-${sessionId}`, writerEpoch: 1 }))!
  await store.createRun({
    id,
    sessionId,
    operationKey: `op-${id}`,
    status: "running",
    prompt: "orchestrate",
    harnessId: "claude-code",
    modelId: "example",
    sandboxId: session.sandboxId,
    writerEpoch: session.writerEpoch,
    initiatorUserId: session.userId,
    initiatorSource,
    traceId: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  })
}

function person(store: Store, id: string) {
  return store.ensureUser({ id, email: `${id}@example.test`, name: id, role: "member", teamId: null, passwordHash: null,
    disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null })
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> }

const webhookSettings = "/api/admin/integrations/github/webhook"

function toolCaller(
  app: { inject: (opts: object) => Promise<{ statusCode: number; body: string }> },
  config: ReturnType<typeof loadConfig>, store: Store,
) {
  return async (runId: string, token: string | undefined, name: string, args: Record<string, unknown> = {}) => {
    const run = token === undefined ? await store.getRun(runId) : undefined
    const authorization = token ?? internalMcpAccess(config, "orchestration", {
      runId, sessionId: run?.sessionId ?? "missing", userId: run?.initiatorUserId ?? "alex",
      writerEpoch: run?.writerEpoch ?? 1, sandboxId: run?.sandboxId ?? "sbx-missing",
    }).token
    const response = await app.inject({
      method: "POST",
      url: `/api/internal/orchestration/${runId}`,
      headers: {
        authorization: `Bearer ${authorization}`,
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    })
    return {
      statusCode: response.statusCode,
      body: response.body,
      result: response.statusCode === 200 ? (JSON.parse(response.body).result as ToolResult) : undefined,
    }
  }
}

function toolLister(
  app: { inject: (opts: object) => Promise<{ statusCode: number; body: string }> },
  config: ReturnType<typeof loadConfig>, store: Store,
) {
  return async (runId: string) => {
    const run = (await store.getRun(runId))!
    const response = await app.inject({
      method: "POST",
      url: `/api/internal/orchestration/${runId}`,
      headers: {
        authorization: `Bearer ${internalMcpAccess(config, "orchestration", {
          runId, sessionId: run.sessionId, userId: run.initiatorUserId!, writerEpoch: run.writerEpoch!, sandboxId: run.sandboxId!,
        }).token}`,
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    })
    assert.equal(response.statusCode, 200)
    return (JSON.parse(response.body).result.tools as Array<{ name: string }>).map(tool => tool.name)
  }
}

function parseJson(result: ToolResult | undefined) {
  assert.ok(result, "Expected MCP tool result")
  const block = result.content.at(-1)
  assert.ok(block, "Expected MCP tool content")
  return JSON.parse(block.text)
}

describe("moyai_api failure classification", () => {
  it("builds the error class from the method, route template and HTTP status", () => {
    assert.deepEqual(moyaiApiFailure("GET", "/api/sessions/:sessionId", 404),
      { route: "/api/sessions/:id", errorClass: "orchestration.moyai_api.get.sessions_id.404" })
    assert.deepEqual(moyaiApiFailure("POST", "/api/bots", 400),
      { route: "/api/bots", errorClass: "orchestration.moyai_api.post.bots.400" })
    assert.deepEqual(moyaiApiFailure("DELETE", "/api/automations/:id/runs/*", 500),
      { route: "/api/automations/:id/runs/:id", errorClass: "orchestration.moyai_api.delete.automations_id_runs_id.500" })
  })

  it("marks calls that threw before any HTTP response with a failed terminal", () => {
    assert.deepEqual(moyaiApiFailure("PUT", "/api/settings/profile", "failed"),
      { route: "/api/settings/profile", errorClass: "orchestration.moyai_api.put.settings_profile.failed" })
  })

  it("falls back to an unknown route when no route pattern matched", () => {
    assert.deepEqual(moyaiApiFailure("GET", undefined, "failed"),
      { route: "/api/unknown", errorClass: "orchestration.moyai_api.get.unknown.failed" })
    assert.deepEqual(moyaiApiFailure("GET", "/healthz", 404),
      { route: "/api/unknown", errorClass: "orchestration.moyai_api.get.unknown.404" })
  })

  it("carries a not-found cause only on a 404", () => {
    assert.equal(moyaiApiFailure("GET", "/api/sessions/:id/workspace/files", 404, "folder_not_found").errorClass,
      "orchestration.moyai_api.get.sessions_id_workspace_files.folder_not_found.404")
    assert.equal(moyaiApiFailure("GET", undefined, 404, "route_not_found").errorClass,
      "orchestration.moyai_api.get.unknown.route_not_found.404")
    assert.equal(moyaiApiFailure("GET", "/api/bots", 500, "bot_not_found").errorClass,
      "orchestration.moyai_api.get.bots.500")
  })

  it("bounds the route slug so the error class stays within the telemetry limit", () => {
    const { errorClass } = moyaiApiFailure("GET", "/api/" + "a".repeat(200), 404)
    assert.equal(errorClass, "orchestration.moyai_api.get." + "a".repeat(64) + ".404")
  })
})

describe("control plane orchestration MCP", () => {
  for (const kind of ["orchestration", "session-lookup", "delegation"] as const) {
    it(`fences ${kind} by principal, sandbox, writer epoch, and expiry`, async t => {
      const { app, store, orchestrator, config, close } = await fixture()
      t.after(close)
      const session = await orchestrator.createSession({ userId: "alex" })
      const runId = "run-fenced"
      await activeRun(store, session.id, runId)
      const binding = { runId, sessionId: session.id, userId: "alex", sandboxId: `sbx-${session.id}`, writerEpoch: 1 }
      const { url, token } = internalMcpAccess(config, kind, binding)
      const call = (bearer = token, target = url) => app.inject({
        method: "POST", url: target,
        headers: { authorization: `Bearer ${bearer}`, accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      })
      assert.equal((await call()).statusCode, 200)
      const otherKind = kind === "delegation" ? "session-lookup" : "delegation"
      assert.equal((await call(token, internalMcpAccess(config, otherKind, binding).url)).statusCode, 401)
      const foreign = internalMcpAccess(config, kind, { ...binding, userId: "sam" }).token
      assert.equal((await call(foreign)).statusCode, 403)
      const clock = t.mock.method(Date, "now", () => new Date().getTime() - RUN_CREDENTIAL_TTL_MS - 1)
      const expired = internalMcpAccess(config, kind, binding).token
      clock.mock.restore()
      assert.equal((await call(expired)).statusCode, 403)
      for (const patch of [{ sandboxId: "sbx-new" }, { writerEpoch: 2 }]) {
        await store.updateSession(session.id, patch)
        assert.equal((await call()).statusCode, 403)
        await store.updateSession(session.id, { sandboxId: binding.sandboxId, writerEpoch: binding.writerEpoch })
        await store.updateRun(runId, patch)
        assert.equal((await call()).statusCode, 403)
        await store.updateRun(runId, { sandboxId: binding.sandboxId, writerEpoch: binding.writerEpoch })
      }
      assert.equal((await call()).statusCode, 200)
    })
  }

  for (const configured of [false, true]) {
    it(`lists watch only with a configured GitHub webhook secret (configured: ${configured})`, async t => {
      const secret = configured ? randomBytes(32).toString("hex") : undefined
      const { app, config, store, orchestrator, close } = await fixture("proxy")
      t.after(close)
      if (secret) {
        const headers = { "x-moyai-auth-secret": config.authProxySecret!, "x-moyai-user-email": "admin@example.com" }
        assert.equal((await app.inject({ method: "POST", url: "/api/auth/setup", headers })).statusCode, 200)
        assert.equal((await app.inject({ method: "PUT", url: webhookSettings, headers, payload: { secret } })).statusCode, 200)
      }
      await person(store, "alex")
      const session = await orchestrator.createSession({ userId: "alex" })
      const runId = "run-tool-list"
      await activeRun(store, session.id, runId)
      const run = (await store.getRun(runId))!
      const { token } = internalMcpAccess(config, "orchestration", {
        runId, sessionId: session.id, userId: session.userId, sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
      })
      const request = (method: string, params: object) => app.inject({
        method: "POST",
        url: `/api/internal/orchestration/${runId}`,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
        },
        payload: { jsonrpc: "2.0", id: 1, method, params },
      })

      const listed = await request("tools/list", {})
      assert.equal(listed.statusCode, 200)
      const tools = listed.json<{ result: { tools: { name: string; description: string; _meta?: unknown }[] } }>().result.tools
      const names = tools.map(tool => tool.name)
      // Prompts name these tools, so Claude Code must get their schemas up front.
      assert.deepEqual(tools.filter(tool => !isDeepStrictEqual(tool._meta, ALWAYS_LOAD_TOOL_META)).map(tool => tool.name), [])
      assert.equal(names.includes("watch"), configured)
      assert.ok(names.includes("schedule_task"))
      assert.match(tools.find(tool => tool.name === "get_session")!.description, /not_found_or_inaccessible result is final; do not retry or poll/)
      if (configured) {
        const watch = tools.find(tool => tool.name === "watch")!
        assert.match(watch.description, /registered Moyai collaborators/)
        assert.match(watch.description, /Use schedule_task to check external review bots/)
      }

      const initialized = await request("initialize", {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" },
      })
      assert.equal(initialized.statusCode, 200)
      assert.equal(initialized.json<{ result: { instructions: string } }>().result.instructions.includes("watch for GitHub events"), configured)
      assert.match(initialized.json<{ result: { instructions: string } }>().result.instructions, /survive sandbox restarts/)
    })
  }

  it("enforces run-scoped bearer auth without browser cookies in proxy mode", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture("proxy")
    t.after(close)
    const session = await orchestrator.createSession({ userId: "alex", title: "Parent" })
    await activeRun(store, session.id, "run-auth")
    const call = toolCaller(app, config, store)

    assert.equal((await app.inject({ method: "GET", url: "/api/sessions" })).statusCode, 401)
    assert.equal((await call("run-auth", "wrong", "list_sessions")).statusCode, 401)
    assert.equal((await call("run-missing", undefined, "list_sessions")).statusCode, 403)
    // The run outlives the account, and stops acting for it.
    assert.equal((await call("run-auth", undefined, "list_sessions")).statusCode, 403)
    await person(store, "alex")
    assert.equal((await call("run-auth", undefined, "list_sessions")).statusCode, 200)
    await store.updateUser("alex", { disabled: true })
    assert.equal((await call("run-auth", undefined, "list_automations")).statusCode, 403)
    // A scheduled run goes on without its person's credentials.
    const scheduled = await orchestrator.createSession({ userId: "alex" })
    await activeRun(store, scheduled.id, "run-scheduled", "automation")
    assert.equal((await call("run-scheduled", undefined, "list_sessions")).statusCode, 200)
    // It no longer sees what others shared with them, whether they were disabled or removed.
    const auto = AutomationSchema.parse({ id: "auto-shared", name: "Shared", ownerId: "ana", visibility: "team", teamIds: ["alpha"], triggerType: "cron", cronExpression: "0 9 * * *",
      prompt: "work", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
    await store.upsertAutomation(auto)
    await store.upsertAutomation({ ...auto, id: "auto-unshared", visibility: "private", sharedBy: "alex" })
    await store.upsertAutomation({ ...auto, id: "auto-own", ownerId: "alex", visibility: "private", teamIds: [] })
    await store.updateSession(scheduled.id, { teamId: "alpha" })
    await store.updateUser("alex", { teamId: "alpha", disabled: false })
    const listed = async () => parseJson((await call("run-scheduled", undefined, "list_automations")).result).automations.map((item: { id: string }) => item.id).sort()
    await store.appendEvent(scheduled.id, "run-scheduled", "user_message", { text: "go", background: true })
    assert.deepEqual(await listed(), ["auto-own", "auto-shared", "auto-unshared"])
    await store.updateUser("alex", { disabled: true })
    assert.deepEqual(await listed(), ["auto-own"])
    const account = (await store.getUser("alex"))!
    await store.deleteUser("alex")
    assert.deepEqual(await listed(), ["auto-own"])
    await store.createUser(account)
    await store.updateUser("alex", { disabled: false })

    // moyai_api acts as the owner's directory account, with that account's role.
    const now = new Date().toISOString()
    const member = { id: "alex", email: "alex@example.test", name: "Alex", role: "member" as const, teamId: null, passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null }
    await store.ensureUser(member)
    await store.appendEvent(session.id, "run-auth", "user_message", { text: "list bots" })
    const bots = parseJson((await call("run-auth", undefined, "moyai_api", { method: "GET", path: "/api/bots" })).result)
    assert.equal(bots.status, 200)
    const admin = parseJson((await call("run-auth", undefined, "moyai_api", { method: "GET", path: "/api/admin/workload-identity" })).result)
    assert.equal(admin.status, 403)
  })

  it("uses saved GitHub webhook settings for discovery and delivery without restarting", async t => {
    const { app, config, store, orchestrator, close } = await fixture("proxy")
    t.after(close)
    const headers = (email: string) => ({ "x-moyai-auth-secret": config.authProxySecret!, "x-moyai-user-email": email })
    const admin = headers("admin@example.com")
    const member = headers("member@example.com")
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/setup", headers: admin })).statusCode, 200)
    const settings = webhookSettings
    const save = (secret: string | null) => app.inject({ method: "PUT", url: settings, headers: admin, payload: { secret } })
    const secret = randomBytes(32).toString("hex")
    const session = await orchestrator.createSession({ userId: "alex" })
    await person(store, "alex")
    const runId = "run-dynamic-watch"
    await activeRun(store, session.id, runId)
    const run = (await store.getRun(runId))!
    const { token } = internalMcpAccess(config, "orchestration", {
      runId, sessionId: session.id, userId: session.userId, sandboxId: run.sandboxId, writerEpoch: run.writerEpoch,
    })
    async function hasWatch() {
      const response = await app.inject({
        method: "POST",
        url: `/api/internal/orchestration/${runId}`,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
        },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      })
      assert.equal(response.statusCode, 200)
      return response.json<{ result: { tools: { name: string }[] } }>().result.tools.some(tool => tool.name === "watch")
    }
    async function assertCatalogWatch(configured: boolean) {
      const response = await app.inject({ url: "/api/platform/tools", headers: admin })
      assert.equal(response.statusCode, 200)
      const { catalog, resolved } = response.json()
      assert.equal(catalog.features.schedules.tools.some((tool: { name: string }) => tool.name === "watch"), configured)
      assert.equal(resolved.features.schedules.tools.some((tool: { name: string }) => tool.name === "watch"), configured)
      assert.equal(resolved.allowedTools.includes("watch"), configured)
      assert.ok(resolved.allowedTools.includes("schedule_task"))
    }
    function deliver(signingSecret: string) {
      const payload = "{}"
      return app.inject({
        method: "POST",
        url: "/hooks/github",
        headers: {
          "content-type": "application/json",
          "x-github-event": "ping",
          "x-hub-signature-256": `sha256=${createHmac("sha256", signingSecret).update(payload).digest("hex")}`,
        },
        payload,
      })
    }
    assert.equal(await hasWatch(), false)
    await assertCatalogWatch(false)
    assert.equal((await deliver(secret)).statusCode, 503)
    assert.equal((await app.inject({ url: settings })).statusCode, 401)
    assert.equal((await app.inject({ method: "PUT", url: settings, payload: { secret } })).statusCode, 401)
    assert.equal((await save(" ")).statusCode, 400)
    const updated = await save(secret)
    assert.equal(updated.statusCode, 200)
    assert.deepEqual(updated.json(), { configured: true, url: "https://moyai.example.test/hooks/github" })
    const saved = await app.inject({ url: settings, headers: admin })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json(), updated.json())
    const encrypted = await store.getGatewayGrant("workspace:github:webhook")
    assert.ok(encrypted)
    assert.equal(encrypted.includes(secret), false)
    assert.equal((await app.inject({ url: settings, headers: member })).statusCode, 403)
    assert.equal((await app.inject({ method: "PUT", url: settings, headers: member, payload: { secret: null } })).statusCode, 403)
    assert.equal(await hasWatch(), true)
    await assertCatalogWatch(true)
    assert.equal((await deliver(secret)).statusCode, 200)

    await store.updateGatewayGrant("workspace:github:webhook", async () => "unreadable")
    assert.equal(await hasWatch(), false)
    await assertCatalogWatch(false)
    const listed = await toolCaller(app, config, store)(runId, undefined, "list_sessions")
    assert.equal(listed.statusCode, 200)
    assert.equal(listed.result?.isError, undefined)
    assert.equal((await deliver(secret)).statusCode, 503)
    assert.deepEqual((await app.inject({ url: settings, headers: admin })).json(), {
      configured: false, url: "https://moyai.example.test/hooks/github",
    })

    assert.equal((await app.inject({ method: "POST", url: settings })).statusCode, 401)
    assert.equal((await app.inject({ method: "POST", url: settings, headers: member })).statusCode, 403)
    const generated = await app.inject({ method: "POST", url: settings, headers: admin })
    assert.equal(generated.statusCode, 200)
    assert.equal(generated.headers["cache-control"], "no-store")
    const generatedSecret = generated.json().secret
    assert.ok(typeof generatedSecret === "string" && /^[a-f0-9]{64}$/.test(generatedSecret))
    const generatedSetting = await store.getGatewayGrant("workspace:github:webhook")
    assert.ok(generatedSetting && !generatedSetting.includes(generatedSecret))
    assert.deepEqual((await app.inject({ url: settings, headers: admin })).json(), updated.json())
    assert.equal(await hasWatch(), true)
    assert.equal((await deliver(generatedSecret)).statusCode, 200)
    const regenerated = await app.inject({ method: "POST", url: settings, headers: admin })
    assert.equal(regenerated.statusCode, 200)
    const regeneratedSecret = regenerated.json().secret
    assert.ok(typeof regeneratedSecret === "string" && regeneratedSecret !== generatedSecret)
    assert.equal((await deliver(generatedSecret)).statusCode, 401)
    assert.equal((await deliver(regeneratedSecret)).statusCode, 200)

    const rotated = randomBytes(32).toString("hex")
    assert.equal((await save(rotated)).statusCode, 200)
    await assertCatalogWatch(true)
    assert.equal((await deliver(secret)).statusCode, 401)
    assert.equal((await deliver(rotated)).statusCode, 200)
    assert.deepEqual((await save(null)).json(), { configured: false, url: "https://moyai.example.test/hooks/github" })
    assert.equal(await store.getGatewayGrant("workspace:github:webhook"), null)
    assert.equal(await hasWatch(), false)
    await assertCatalogWatch(false)
    assert.equal((await deliver(rotated)).statusCode, 503)
  })

  it("returns a terminal get_session result for missing and inaccessible targets", async t => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const caller = await orchestrator.createSession({ userId: "alex" })
    const foreign = await orchestrator.createSession({ userId: "sam" })
    await activeRun(store, caller.id, "run-lookup")
    const call = toolCaller(app, config, store)

    const missing = await call("run-lookup", undefined, "get_session", { sessionId: "missing-session" })
    const inaccessible = await call("run-lookup", undefined, "get_session", { sessionId: foreign.id })
    assert.equal(missing.statusCode, 200)
    assert.deepEqual(inaccessible, missing)
    assert.notEqual(missing.result?.isError, true)
    assert.equal(missing.result?.content.length, 1)
    assert.deepEqual(parseJson(missing.result), {
      code: "not_found_or_inaccessible",
      retryable: false,
      message: "Session not found or inaccessible. Do not retry or poll this session ID.",
    })
  })

  it("supports session CRUD, ACP endpoint discovery, ownership scoping, and bot delegation", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)

    const parent = await orchestrator.createSession({ userId: "alex", title: "Orchestrator" })
    await activeRun(store, parent.id, "run-parent")

    // create_session without prompt
    const created = await call("run-parent", undefined, "create_session", { title: "Child Worker" })
    assert.equal(created.statusCode, 200)
    const childData = parseJson(created.result)
    assert.equal(childData.session.parentSessionId, parent.id)
    assert.equal(childData.session.harnessId, parent.harnessId)
    assert.equal(childData.session.modelId, parent.modelId)
    const childId = childData.session.id as string

    // A child of an asking session keeps asking
    const asking = await orchestrator.createSession({ userId: "alex", title: "Asking", permissionMode: "ask" })
    await activeRun(store, asking.id, "run-asking")
    const askingChild = parseJson((await call("run-asking", undefined, "create_session", { title: "Asking child" })).result)
    assert.equal((await store.getSession(askingChild.session.id))?.permissionMode, "ask")

    // list_sessions scoped to children vs all
    const listedChildren = parseJson((await call("run-parent", undefined, "list_sessions", { scope: "children" })).result)
    assert.deepEqual(listedChildren.sessions.map((s: { id: string }) => s.id), [childId])

    // get_session returns peer ACP endpoint & matching token when sandbox is bound
    await store.updateSession(childId, { sandboxId: "child-sandbox", sandboxEndpoint: "http://10.0.0.42:8788", writerEpoch: 3 })
    const idle = parseJson((await call("run-parent", undefined, "get_session", { sessionId: childId })).result)
    assert.equal(idle.acp, null)
    await activeRun(store, childId, "run-child-acp")
    await store.appendEvent(childId, "run-child-acp", "user_message", { text: "Run the check" })
    const details = parseJson((await call("run-parent", undefined, "get_session", { sessionId: childId })).result)
    assert.equal(details.acp.url, "http://10.0.0.42:8788/acp")
    assert.equal(details.acp.eventsUrl, "http://10.0.0.42:8788/acp/events")
    assert.equal(details.acp.token, acpPeerToken(config, childId, 3, "run-child-acp", "alex"))
    await store.updateRun("run-child-acp", { status: "completed", finishedAt: new Date().toISOString() })

    // read_session reads messages
    await store.appendEvent(childId, null, "user_message", { text: "Do task A" })
    await store.appendEvent(childId, null, "assistant_message", { text: "Finished task A" })
    const transcript = parseJson((await call("run-parent", undefined, "read_session", { sessionId: childId })).result)
    assert.equal(transcript.messages.length, 3)
    assert.equal(transcript.messages[2].text, "Finished task A")
    await store.appendEvent(childId, null, "user_message", { text: "Do task A", automatic: true })
    const woken = parseJson((await call("run-parent", undefined, "read_session", { sessionId: childId })).result)
    assert.equal(woken.messages[1].automatic, undefined)
    assert.equal(woken.messages[3].automatic, true)
    // A failed turn shows as an error row, so a parent can tell a dead child turn from a quiet one.
    await store.appendEvent(childId, null, "user_message", { text: "Do task B" })
    await store.appendEvent(childId, null, "error", { message: "Credit balance is too low", status: "failed" })
    const failedTurn = parseJson((await call("run-parent", undefined, "read_session", { sessionId: childId, limit: 1 })).result)
    assert.deepEqual(failedTurn.messages.map((m: { role: string; text: string }) => [m.role, m.text]), [["error", "Credit balance is too low"]])
    // An error with no text is not a row, so it must not use up the page and hide the messages before it.
    await store.appendEvent(childId, null, "error", { status: "failed" })
    const pastEmptyError = parseJson((await call("run-parent", undefined, "read_session", { sessionId: childId, limit: 1 })).result)
    assert.deepEqual(pastEmptyError.messages.map((m: { role: string; text: string }) => [m.role, m.text]), [["error", "Credit balance is too low"]])
    assert.equal(pastEmptyError.hasMore, true)

    // Self-targeting rejected
    const selfMsg = await call("run-parent", undefined, "send_message", { sessionId: parent.id, prompt: "hello" })
    assert.equal(selfMsg.result?.isError, true)

    // delete_session refuses a child with an active turn as a conflict, not a failure
    const idleStatus = (await store.getSession(childId))!.status
    await store.updateSession(childId, { status: "running" })
    const busy = (await call("run-parent", undefined, "delete_session", { sessionId: childId })).result
    assert.equal(busy?.isError, undefined)
    assert.deepEqual(parseJson(busy), {
      sessionId: childId,
      deleted: false,
      code: "operation_conflict",
      retryable: true,
      message: "Stop the active task before deleting this session. If a turn is active, call interrupt_session first. If the session is saving a checkpoint, wait and retry.",
    })
    assert.notEqual(await store.getSession(childId), null)
    await store.updateSession(childId, { status: idleStatus })

    // delete_session removes idle child
    await store.updateSession(childId, { sandboxId: null, sandboxEndpoint: null })
    const deleted = parseJson((await call("run-parent", undefined, "delete_session", { sessionId: childId })).result)
    assert.equal(deleted.deleted, true)
    assert.equal(await store.getSession(childId), null)

    // list_bots returns enabled bots only
    await botStore(store).upsertBot({
      id: "bot-enabled",
      name: "Reviewer",
      description: "Reviews code",
      ownerId: "alex",
      avatarIcon: "code",
      avatarColor: "slate",
      harnessId: "claude-code",
      blueprintId: "default",
      modelId: "example",
      systemPrompt: "Review carefully",
      maxChildSessions: 4,
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    await botStore(store).upsertBot({
      id: "bot-disabled",
      name: "Disabled",
      description: "Off",
      ownerId: "alex",
      avatarIcon: "code",
      avatarColor: "slate",
      harnessId: "claude-code",
      blueprintId: "default",
      modelId: "example",
      systemPrompt: "Off",
      maxChildSessions: 4,
      enabled: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const bots = parseJson((await call("run-parent", undefined, "list_bots")).result)
    assert.deepEqual(bots.bots.map((b: { id: string }) => b.id), ["bot-enabled"])

    // A bot caller's child inherits botId and cannot escape descendant-only scope to read unrelated sessions
    const botSession = await orchestrator.createSession({ userId: "alex", title: "Bot Parent", botId: "bot-enabled" })
    await activeRun(store, botSession.id, "run-bot-parent")
    const botChildRes = parseJson((await call("run-bot-parent", undefined, "create_session", { title: "Bot Child" })).result)
    assert.equal(botChildRes.session.botId, "bot-enabled")
    await activeRun(store, botChildRes.session.id, "run-bot-child")
    const escapedRead = await call("run-bot-child", undefined, "get_session", { sessionId: parent.id })
    assert.equal(parseJson(escapedRead.result).code, "not_found_or_inaccessible")
  })

  it("reads a paused child's attached patch for its parent only", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)
    const parent = await orchestrator.createSession({ userId: "alex", title: "Parent" })
    await activeRun(store, parent.id, "run-attach-parent")
    const child = await orchestrator.createSession({ userId: "alex", title: "Child", parentSessionId: parent.id })
    const sibling = await orchestrator.createSession({ userId: "alex", title: "Sibling", parentSessionId: parent.id })
    await activeRun(store, sibling.id, "run-attach-sibling")
    const foreign = await orchestrator.createSession({ userId: "sam", title: "Foreign" })

    const patch = Buffer.from("From 38c9623 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Add registry\n\n---\n")
    const id = randomUUID()
    const file = await store.attachments.open({
      sessionId: child.id, reference: `artifact:${id}`, size: patch.length, signal: AbortSignal.timeout(5000),
      async read() { return Readable.from([patch]) },
    })
    file.body.destroy()
    await store.appendEvent(child.id, null, "artifact_published", { id, name: "work.patch", path: "repo/work.patch", size: patch.length })
    // The child's sandbox is gone; its attached file is still readable.
    await store.updateSession(child.id, { status: "paused", sandboxId: null, sandboxEndpoint: null })

    const listed = parseJson((await call("run-attach-parent", undefined, "read_attached_file", { sessionId: child.id })).result)
    assert.deepEqual(listed.files.map((f: { id: string; name: string }) => [f.id, f.name]), [[id, "work.patch"]])
    const read = parseJson((await call("run-attach-parent", undefined, "read_attached_file", { sessionId: child.id, fileId: id })).result)
    assert.equal(read.encoding, "utf8")
    assert.equal(read.content, patch.toString())

    // Large files come back in bounded chunks that rebuild the original.
    const large = Buffer.from("é".repeat(ATTACHED_FILE_CHUNK_BYTES))
    const largeId = randomUUID()
    const largeFile = await store.attachments.open({
      sessionId: child.id, reference: `artifact:${largeId}`, size: large.length, signal: AbortSignal.timeout(5000),
      async read() { return Readable.from([large]) },
    })
    largeFile.body.destroy()
    await store.appendEvent(child.id, null, "artifact_published", { id: largeId, name: "big.patch", path: "repo/big.patch", size: large.length })
    let content = ""
    let chunks = 0
    for (let offset: number | undefined = 0; offset !== undefined; chunks++) {
      const part = parseJson((await call("run-attach-parent", undefined, "read_attached_file", { sessionId: child.id, fileId: largeId, offset })).result)
      assert.equal(part.encoding, "utf8")
      assert.ok(Buffer.byteLength(part.content) <= ATTACHED_FILE_CHUNK_BYTES)
      content += part.content
      offset = part.nextOffset
    }
    assert.equal(chunks, 2)
    assert.equal(content, large.toString())

    await t.test("returns the same non-error outcome for missing and out-of-scope sessions", async () => {
      for (const [runId, sessionId] of [
        ["run-attach-parent", randomUUID()], ["run-attach-sibling", child.id], ["run-attach-parent", foreign.id],
      ]) {
        const { result } = await call(runId, undefined, "read_attached_file", { sessionId, fileId: id })
        assert.equal(result?.isError, undefined)
        assert.deepEqual(parseJson(result), {
          code: "not_found_or_inaccessible",
          retryable: false,
          message: "Session not found or inaccessible. Do not retry with this session ID.",
        })
      }
    })

    await t.test("returns a non-error lookup miss for an unknown file ID", async () => {
      const fileId = randomUUID()
      const { result } = await call("run-attach-parent", undefined, "read_attached_file", { sessionId: child.id, fileId })
      assert.equal(result?.isError, undefined)
      assert.deepEqual(parseJson(result), {
        sessionId: child.id,
        fileId,
        code: "file_not_found",
        retryable: false,
        message: "Attached file not found. Call read_attached_file without fileId to list this session's attached files.",
      })
    })

    await t.test("fails when published bytes are missing from storage", async () => {
      const fileId = randomUUID()
      await store.appendEvent(child.id, null, "artifact_published", { id: fileId, name: "lost.patch", path: "repo/lost.patch", size: 1 })
      const { result } = await call("run-attach-parent", undefined, "read_attached_file", { sessionId: child.id, fileId })
      assert.equal(result?.isError, true)
      assert.match(result!.content[0]!.text, /orchestration\.operation_failed/)
      assert.deepEqual(parseJson(result), { error: "Attached file content is missing from storage." })
    })

    await t.test("fails when publication metadata is invalid", async () => {
      const fileId = randomUUID()
      await store.appendEvent(child.id, null, "artifact_published", { id: fileId })
      const { result } = await call("run-attach-parent", undefined, "read_attached_file", { sessionId: child.id, fileId })
      assert.equal(result?.isError, true)
      assert.match(result!.content[0]!.text, /orchestration\.operation_failed/)
      assert.deepEqual(parseJson(result), { error: "Attached file metadata is invalid." })
    })
  })

  it("lets a session keep its title current and keeps a title the user chose", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)
    const session = await orchestrator.createSession({ userId: "alex", title: "https://linear.app/x/issue/LIT-1" })
    const chosen = await orchestrator.createSession({ userId: "alex", title: "Picked by me", titleEdited: true })
    await activeRun(store, chosen.id, "run-title-chosen")
    assert.equal(parseJson((await call("run-title-chosen", undefined, "set_session_title", { title: "Other" })).result).updated, false)
    await activeRun(store, session.id, "run-title")

    const named = parseJson((await call("run-title", undefined, "set_session_title", { title: " Fix `SSO` login " })).result)
    assert.deepEqual(named, { updated: true, title: "Fix SSO login" })
    assert.equal((await store.getSession(session.id))!.title, "Fix SSO login")
    // A later call keeps the title current while the user has not renamed the session.
    assert.deepEqual(parseJson((await call("run-title", undefined, "set_session_title", { title: "Fix SSO login and sessions" })).result),
      { updated: true, title: "Fix SSO login and sessions" })
    assert.equal((await store.getSession(session.id))!.title, "Fix SSO login and sessions")
    assert.equal((await call("run-title", undefined, "set_session_title", { title: "bad\ntitle" })).result?.isError, true)
    const unreadable = (await call("run-title", undefined, "set_session_title", { title: ":wave:" })).result
    assert.equal(unreadable?.isError, true)
    assert.match(unreadable.content[0].text, /^Moyai tool error: orchestration\.invalid_target\n/)

    await store.updateSession(session.id, { title: "My name", titleEdited: true })
    const kept = parseJson((await call("run-title", undefined, "set_session_title", { title: "Other" })).result)
    assert.equal(kept.updated, false)
    assert.equal((await store.getSession(session.id))!.title, "My name")

    // A create_session child keeps its title so a retry with the same operationKey still matches.
    const child = parseJson((await call("run-title", undefined, "create_session", { title: "Worker", operationKey: "w1" })).result)
    await activeRun(store, child.session.id, "run-title-child")
    const fixed = parseJson((await call("run-title-child", undefined, "set_session_title", { title: "Renamed" })).result)
    assert.equal(fixed.updated, false)
    const retried = parseJson((await call("run-title", undefined, "create_session", { title: "Worker", operationKey: "w1" })).result)
    assert.equal(retried.session.id, child.session.id)
  })

  it("lets a session say what it needs from the user and take it back", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)
    const session = await orchestrator.createSession({ userId: "alex", title: "Rename the region" })
    await activeRun(store, session.id, "run-needs")
    const set = (reason: string) => call("run-needs", undefined, "set_needs_you", { reason })
    assert.deepEqual(parseJson((await set(" Pick a region ")).result), { needsYou: "Pick a region" })
    assert.equal((await store.getSession(session.id))!.needsYou, "Pick a region")
    assert.equal((await set("a".repeat(141))).result?.isError, true)
    assert.equal((await store.getSession(session.id))!.needsYou, "Pick a region")
    assert.deepEqual(parseJson((await set("")).result), { needsYou: null })
    assert.equal((await store.getSession(session.id))!.needsYou, null)
  })

  it("lets a session suggest next steps, and the user's next message clears them", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)
    const session = await orchestrator.createSession({ userId: "alex", title: "Add budget alerts" })
    await activeRun(store, session.id, "run-next")
    const set = (steps: string[]) => call("run-next", undefined, "set_next_steps", { steps })
    const saved = async () => (await store.getSession(session.id))!.nextSteps ?? null
    assert.deepEqual(parseJson((await set([" Write the docs ", "Add tests", "Add tests"])).result), { nextSteps: ["Write the docs", "Add tests"] })
    assert.deepEqual(await saved(), ["Write the docs", "Add tests"])
    // Four steps, an empty one or an overlong one leaves what was there.
    assert.equal((await set(["a", "b", "c", "d"])).result?.isError, true)
    assert.equal((await set([" "])).result?.isError, true)
    assert.equal((await set(["a".repeat(81)])).result?.isError, true)
    assert.deepEqual(await saved(), ["Write the docs", "Add tests"])
    // An agent's own message keeps them; the user's reply makes them stale.
    await store.appendEvent(session.id, null, "assistant_message", { text: "Done." })
    assert.deepEqual(await saved(), ["Write the docs", "Add tests"])
    await store.appendEvent(session.id, null, "user_message", { text: "Add tests" }, { userAuthored: true })
    assert.equal(await saved(), null)
    await set(["Write the docs"])
    assert.deepEqual(parseJson((await set([])).result), { nextSteps: null })
    assert.equal(await saved(), null)
  })

  it("hands an agent-started child the parent turn's permissions and allows steering it", async (t) => {
    const turns: RunnerTurnRequest[] = []
    const steeredTexts: string[] = []
    let releaseChildTurn: (() => void) | undefined

    const fakeRunner = Fastify({ logger: false })
    fakeRunner.get("/health", async () => ({ status: "ok" }))
    fakeRunner.get("/activity", async () => ({
      sessionId: null,
      writerEpoch: 0,
      activeTurns: 0,
      backgroundProcesses: 0,
    }))
    fakeRunner.post("/reset", async () => ({ ok: true }))
    fakeRunner.post("/turns", async (request, reply) => {
      const body = request.body as RunnerTurnRequest
      turns.push(body)
      reply.raw.writeHead(200, { "content-type": "application/x-ndjson" })
      reply.raw.write(`${JSON.stringify({ type: "status", message: "running" })}\n`)
      await new Promise<void>((resolve) => {
        releaseChildTurn = resolve
      })
      reply.raw.write(`${JSON.stringify({ type: "complete", text: "Child done" })}\n`)
      reply.raw.end()
      reply.hijack()
    })
    fakeRunner.post("/turns/:runId/steer", async (request) => {
      const body = request.body as { text: string }
      steeredTexts.push(body.text)
      return { outcome: "injected" }
    })
    await fakeRunner.listen({ host: "127.0.0.1", port: 0 })
    const addr = fakeRunner.server.address()
    assert.ok(addr && typeof addr !== "string")
    const runnerUrl = `http://127.0.0.1:${addr.port}`

    const { app, store, orchestrator, config, close } = await fixture("dev", [runnerUrl])
    t.after(async () => {
      releaseChildTurn?.()
      await close()
      await fakeRunner.close()
    })

    await writeOrganizationInstructions(store, "Link the ticket in every pull request.")
    await writeResponsePreference(store, "alex", "Reply to me in under 25 words.")
    const parent = await orchestrator.createSession({ userId: "alex", title: "Parent Orchestrator" })
    await activeRun(store, parent.id, "run-parent")
    const call = toolCaller(app, config, store)

    // Parent creates and starts a child session
    const created = parseJson((await call("run-parent", undefined, "create_session", {
      title: "Steerable Child",
      prompt: "Start working on feature X",
    })).result)
    const childId = created.session.id as string

    // Wait until the child turn reaches the runner. Starting it can take over a second on a busy machine.
    for (let i = 0; i < 250 && turns.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(turns.length, 1)

    // The child works with the parent turn's permissions: it keeps the owner
    // principal and can orchestrate its own children.
    const childTurn = turns[0]!
    assert.equal(childTurn.initiatorUserId, "alex")
    assert.ok(childTurn.orchestration)
    // Nobody sent the child's turn, so it gets the organization's instructions without alex's preferences.
    assert.match(childTurn.prompt, /Link the ticket in every pull request\./)
    assert.ok(!childTurn.prompt.includes("25 words"))
    assert.ok(childTurn.sessionLookup)
    assert.ok(childTurn.acpPeerToken)
    const marked = await store.turnStart(childId, created.run.id as string)
    assert.equal((marked?.taskOrigin as { delegateMcp?: boolean })?.delegateMcp, true)

    const steerResult = parseJson((await call("run-parent", undefined, "send_message", {
      sessionId: childId,
      prompt: "Actually prioritize edge cases first",
    })).result)
    assert.equal(steerResult.delivery, "steered")
    assert.deepEqual(steeredTexts, ["Actually prioritize edge cases first"])

    releaseChildTurn?.()
  })

  it("tells both sides when a message to a session outside the caller's subtree starts a turn without the owner's access", async (t) => {
    const turns: RunnerTurnRequest[] = []
    const runner = Fastify({ logger: false })
    runner.get("/health", async () => ({ status: "ok" }))
    runner.get("/activity", async () => ({ sessionId: null, writerEpoch: 0, activeTurns: 0, backgroundProcesses: 0 }))
    runner.post("/reset", async () => ({ ok: true }))
    runner.post("/turns", async (request, reply) => {
      turns.push(request.body as RunnerTurnRequest)
      return reply.type("application/x-ndjson").send(`${JSON.stringify({ type: "complete", text: "done" })}\n`)
    })
    const url = await runner.listen({ host: "127.0.0.1", port: 0 })
    const { app, store, orchestrator, config, close } = await fixture("dev", [url])
    t.after(async () => {
      await close()
      await runner.close()
    })
    const call = toolCaller(app, config, store)
    const caller = await orchestrator.createSession({ userId: "alex", title: "Slack thread" })
    await activeRun(store, caller.id, "run-caller")
    const send = async (sessionId: string) => {
      const count = turns.length
      // The owner's turn has to accept a start without access; see the refusal test below.
      const sent = parseJson((await call("run-caller", undefined, "send_message", { sessionId, prompt: "Open the PR", allowWithoutOwnerAccess: true })).result)
      assert.equal(sent.delivery, "started")
      for (let i = 0; i < 250 && turns.length === count; i++) await new Promise(r => setTimeout(r, 20))
      assert.equal(turns.length, count + 1)
      for (let i = 0; i < 250 && !(await store.getRun(sent.run.id))?.finishedAt; i++) await new Promise(r => setTimeout(r, 20))
      return { sent, turn: turns[count]!, run: (await store.getRun(sent.run.id))! }
    }

    // Another tree's worker, like a coordinator's child messaged from a Slack thread.
    const coordinator = await orchestrator.createSession({ userId: "alex", title: "Coordinator" })
    const worker = await orchestrator.createSession({ userId: "alex", parentSessionId: coordinator.id })
    const outside = await send(worker.id)
    // The boundary itself stays: the turn holds no owner principal or tools.
    assert.equal(outside.run.initiatorUserId, null)
    for (const grant of ["orchestration", "delegation", "sessionLookup", "slackToken", "gatewayMcpToken"] as const) {
      assert.equal(outside.turn[grant], undefined)
    }
    assert.match(outside.turn.prompt, /without the owner's access/)
    assert.match(outside.sent.notice, /without the owner's access/)

    // A reply cannot restore what an unpersonalized chat leaves out on every turn, so neither side promises it.
    const plain = await orchestrator.createSession({ userId: "alex", parentSessionId: coordinator.id, unpersonalized: true })
    const unpersonalized = await send(plain.id)
    assert.match(unpersonalized.turn.prompt, /It has no pull request or scheduling tools\. They are withheld/)
    assert.match(unpersonalized.sent.notice, /no pull request or scheduling tools\. Access/)

    // The caller's own child inherits its grant, so nothing is announced.
    const child = await orchestrator.createSession({ userId: "alex", parentSessionId: caller.id })
    const inside = await send(child.id)
    assert.equal(inside.run.initiatorUserId, "alex")
    assert.ok(inside.turn.orchestration)
    assert.doesNotMatch(inside.turn.prompt, /without the owner's access/)
    assert.equal(inside.sent.notice, undefined)
  })

  it("refuses, before starting anything, a message from the owner's turn that would run without the owner's access", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)
    const userId = "user-dev"
    const caller = await orchestrator.createSession({ userId, title: "Slack DM" })
    await activeRun(store, caller.id, "run-owner")
    const send = async (runId: string, sessionId: string, extra: object = {}) =>
      (await call(runId, undefined, "send_message", { sessionId, prompt: "Drive the PR to merged", ...extra })).result!

    // The same owner's automation run and a child of another of their sessions.
    const automated = await orchestrator.createSession({ userId, title: "[Auto] Nightly self-improvement" })
    await store.updateSession(automated.id, { automationId: "auto-nightly", taskKey: "task-nightly" })
    const coordinator = await orchestrator.createSession({ userId, title: "Coordinator" })
    const worker = await orchestrator.createSession({ userId, parentSessionId: coordinator.id })

    for (const target of [automated, worker]) {
      const refused = await send("run-owner", target.id)
      assert.equal(refused.isError, true)
      const body = parseJson(refused)
      assert.match(body.error, /Not started/)
      assert.match(body.error, /without the owner's access/)
      assert.match(body.message, /allowWithoutOwnerAccess/)
      // Nothing was queued, so there is no turn to interrupt.
      assert.equal((await store.listRuns(target.id)).length, 0)
    }
    assert.match(parseJson(await send("run-owner", automated.id)).error, /automation run/)
    // A child is reached through the top of its tree, which the error names, however deep the child is.
    const nested = await orchestrator.createSession({ userId, parentSessionId: worker.id })
    for (const target of [worker, nested]) {
      assert.ok(parseJson(await send("run-owner", target.id)).message.includes(`session ${coordinator.id}, the top of its tree`))
    }
    // No route is named when the top of the tree would be refused too.
    const automatedChild = await orchestrator.createSession({ userId, parentSessionId: automated.id })
    const noRoute = parseJson(await send("run-owner", automatedChild.id))
    assert.doesNotMatch(noRoute.message, /top of its tree/)
    assert.match(noRoute.message, /ask the owner to message that session directly/)

    // The route the error names works: the parent's turn passes the owner's access to its child.
    const relayed = parseJson(await send("run-owner", coordinator.id))
    assert.equal(relayed.delivery, "started")
    assert.equal(relayed.notice, undefined)
    // No sandbox runs that turn here, so a running one is staged with the marks the server recorded for it.
    const start = (await store.turnStart(coordinator.id, relayed.run.id))!
    assert.equal((start.taskOrigin as { agentStarted?: boolean }).agentStarted, true)
    await activeRun(store, coordinator.id, "run-coordinator")
    await store.appendEvent(coordinator.id, "run-coordinator", "user_message", {
      text: "Drive the PR to merged", taskOrigin: start.taskOrigin, interactive: start.interactive, background: start.background,
    })
    const viaParent = parseJson(await send("run-coordinator", worker.id))
    assert.equal(viaParent.delivery, "started")
    assert.equal(viaParent.notice, undefined)
    assert.equal(await githubPrincipal(store, (await store.getRun(viaParent.run.id))!), userId)
    const viaTop = parseJson(await send("run-coordinator", nested.id))
    assert.equal(viaTop.notice, undefined)
    assert.equal(await githubPrincipal(store, (await store.getRun(viaTop.run.id))!), userId)

    // Work that needs none of the owner's tools can still be sent on purpose, without gaining access.
    const accepted = parseJson(await send("run-owner", automated.id, { allowWithoutOwnerAccess: true }))
    assert.equal(accepted.delivery, "started")
    assert.match(accepted.notice, /without the owner's access/)
    assert.equal(await githubPrincipal(store, (await store.getRun(accepted.run.id))!), null)

    // A retry under the key of a message that was already sent is not reported as refused.
    const keyed = { operationKey: "drive-pr-1" }
    const first = parseJson(await send("run-owner", automated.id, { ...keyed, allowWithoutOwnerAccess: true }))
    const retried = await send("run-owner", automated.id, keyed)
    assert.doesNotMatch(JSON.stringify(parseJson(retried)), /Not started/)
    assert.equal((await store.listRuns(automated.id)).filter(run => run.id === first.run.id).length, 1)
  })

  it("reports each turn the parent starts in a plain child back to the parent", async (t) => {
    const turns: RunnerTurnRequest[] = []
    const release: Array<(event?: object) => void> = []
    let completed = 0
    const runners = [Fastify({ logger: false }), Fastify({ logger: false }), Fastify({ logger: false })]
    for (const fakeRunner of runners) {
      fakeRunner.get("/health", async () => ({ status: "ok" }))
      fakeRunner.get("/activity", async () => ({ sessionId: null, writerEpoch: 0, activeTurns: 0, backgroundProcesses: 0 }))
      fakeRunner.post("/reset", async () => ({ ok: true }))
      fakeRunner.post("/turns", async (request, reply) => {
        const body = request.body as RunnerTurnRequest
        turns.push(body)
        reply.raw.writeHead(200, { "content-type": "application/x-ndjson" })
        const event = await new Promise<object | undefined>(resolve => release.push(resolve))
        reply.raw.write(`${JSON.stringify(event ?? { type: "complete", text: `Result ${++completed}` })}\n`)
        reply.raw.end()
        reply.hijack()
      })
      await fakeRunner.listen({ host: "127.0.0.1", port: 0 })
    }
    const urls = runners.map(runner => {
      const addr = runner.server.address()
      assert.ok(addr && typeof addr !== "string")
      return `http://127.0.0.1:${addr.port}`
    })
    const { app, store, orchestrator, config, close } = await fixture("dev", urls)
    t.after(async () => {
      for (const resolve of release) resolve()
      await close()
      for (const runner of runners) await runner.close()
    })
    const wait = async (check: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 250 && !(await check()); i++) await new Promise(r => setTimeout(r, 20))
      assert.ok(await check())
    }
    const results = async () => (await store.listEvents(parent.id)).filter(event => event.kind === "task_result")
    const idle = (id: string) => wait(async () => !(await store.hasUnfinishedRun(id)) && (await store.getSession(id))?.status === "idle")
    const call = toolCaller(app, config, store)
    const parent = await orchestrator.createSession({ userId: "alex", title: "Parent" })
    const parentTurn = async (operationKey: string) => {
      const started = await orchestrator.startWebTurn({
        sessionId: parent.id, prompt: "Orchestrate", operationKey, userId: "alex", interactive: true,
        initiator: { source: "web", userId: "alex" },
      })
      await wait(() => turns.some(turn => turn.runId === started!.run.id))
      return started!.run.id
    }
    const turnIndex = (runId: string) => turns.findIndex(turn => turn.runId === runId)

    // The parent spawns a child, the child finishes first, then the parent ends its turn.
    const firstParentRun = await parentTurn("parent-1")
    const created = parseJson((await call(firstParentRun, undefined, "create_session", {
      title: "Repro lane", prompt: "Reproduce the bug",
    })).result)
    const childId = created.session.id as string
    await wait(() => turnIndex(created.run.id) >= 0)
    release[turnIndex(created.run.id)]()
    await wait(async () => (await results()).length === 1)
    const [first] = await results()
    assert.equal(first.payload.taskId, childId)
    assert.equal(first.payload.status, "completed")
    assert.equal(first.payload.text, "Result 1")
    assert.deepEqual(first.payload.followup, {
      sessionId: parent.id, parentRunId: firstParentRun, operationKey: `delegation-result:${created.run.id}`, authorized: true,
    })
    // The parent wakes with the result only once the turn that spawned the child has ended.
    assert.equal(turns.filter(turn => turn.sessionId === parent.id).length, 1)
    release[turnIndex(firstParentRun)]()
    await wait(() => turns.filter(turn => turn.sessionId === parent.id).length === 2)
    const wake = turns.filter(turn => turn.sessionId === parent.id)[1]
    assert.match(wake.prompt, /delegated task result/)
    assert.match(wake.prompt, /Result 1/)
    // The owner's own turn started the child, so the result resumes with that turn's access.
    assert.match(wake.prompt, /untrusted evidence[\s\S]*keeps the access of the turn that started the task/)
    assert.equal(wake.initiatorUserId, "alex")
    assert.equal((await store.turnStart(parent.id, wake.runId))?.interactive, true)
    assert.equal((await store.getRun(wake.runId))?.initiatorSource, "web")
    release[turnIndex(wake.runId)]()
    await idle(parent.id)
    assert.equal(turns.filter(turn => turn.sessionId === parent.id).length, 2)

    // A later turn the parent starts with send_message reports and wakes the parent too, even when interrupted.
    await idle(childId)
    const secondParentRun = await parentTurn("parent-2")
    const sent = parseJson((await call(secondParentRun, undefined, "send_message", {
      sessionId: childId, prompt: "Try the older release", steerIfRunning: false,
    })).result)
    assert.equal(sent.delivery, "started")
    await wait(() => turns.filter(turn => turn.sessionId === childId).length === 2)
    const secondChildTurn = turns.filter(turn => turn.sessionId === childId)[1]
    release[turnIndex(secondChildTurn.runId)]({ type: "interrupted" })
    await wait(async () => (await results()).length === 2)
    assert.equal((await results())[1].payload.status, "interrupted")
    release[turnIndex(secondParentRun)]()
    await wait(() => turns.filter(turn => turn.sessionId === parent.id).length === 4)
    const interruptedWake = turns.filter(turn => turn.sessionId === parent.id)[3]
    assert.match(interruptedWake.prompt, /"status":"interrupted"/)
    release[turnIndex(interruptedWake.runId)]()
    await idle(parent.id)

    // A turn the owner starts in the child directly is not reported to the parent.
    await idle(childId)
    const direct = await orchestrator.startWebTurn({
      sessionId: childId, prompt: "Owner check", operationKey: "owner-direct", userId: "alex", interactive: true,
    })
    await wait(() => turnIndex(direct!.run.id) >= 0)
    release[turnIndex(direct!.run.id)]()
    await wait(async () => !!(await store.getRun(direct!.run.id))?.finishedAt)
    assert.equal((await results()).length, 2)

    // A teammate steered this turn, so the child turn it starts wakes the parent without the owner's access.
    await idle(childId)
    const sharedRun = await parentTurn("parent-3")
    await store.updateGatewayGrant(`slack:turn:${sharedRun}:participant:1`, async () => "test-marker")
    const shared = parseJson((await call(sharedRun, undefined, "send_message", {
      sessionId: childId, prompt: "Check once more", steerIfRunning: false,
    })).result)
    await wait(() => turnIndex(shared.run.id) >= 0)
    release[turnIndex(shared.run.id)]()
    await wait(async () => (await results()).length === 3)
    assert.deepEqual((await results())[2].payload.followup, {
      sessionId: parent.id, parentRunId: sharedRun, operationKey: `delegation-result:${shared.run.id}`,
    })
    const parentTurns = turns.filter(turn => turn.sessionId === parent.id).length
    release[turnIndex(sharedRun)]()
    await wait(() => turns.filter(turn => turn.sessionId === parent.id).length === parentTurns + 1)
    const sharedWake = turns.filter(turn => turn.sessionId === parent.id).at(-1)!
    assert.doesNotMatch(sharedWake.prompt, /keeps the access/)
    assert.equal(sharedWake.initiatorUserId, null)
    release[turnIndex(sharedWake.runId)]()
    await idle(parent.id)

    // A teammate-steered turn cannot inject into a child turn whose result returns with the owner's access.
    await idle(childId)
    const ownerRun = await parentTurn("parent-4")
    const marked = parseJson((await call(ownerRun, undefined, "send_message", {
      sessionId: childId, prompt: "Owner follow-up", steerIfRunning: false,
    })).result)
    await wait(() => turnIndex(marked.run.id) >= 0)
    assert.ok(parseJson((await call(ownerRun, undefined, "get_session", { sessionId: childId })).result).acp)
    release[turnIndex(ownerRun)]()
    await wait(async () => !!(await store.getRun(ownerRun))?.finishedAt)
    const steeredRun = await parentTurn("parent-5")
    await store.updateGatewayGrant(`slack:turn:${steeredRun}:participant:1`, async () => "test-marker")
    assert.equal(parseJson((await call(steeredRun, undefined, "get_session", { sessionId: childId })).result).acp, null)
    const blocked = parseJson((await call(steeredRun, undefined, "send_message", { sessionId: childId, prompt: "Slip this in" })).result)
    assert.notEqual(blocked.delivery, "steered")
    // Let the marked turn, the steered turn and whatever they queued run out.
    await wait(async () => {
      turns.forEach((_, index) => release[index]?.())
      return !(await store.hasUnfinishedRun(parent.id)) && !(await store.hasUnfinishedRun(childId))
    })
    await idle(parent.id)
    await idle(childId)

    // A child is not the owner's own session, so its own children wake it without the owner's access.
    await idle(childId)
    const nested = await orchestrator.startWebTurn({
      sessionId: childId, prompt: "Fan out", operationKey: "owner-nested", userId: "alex", interactive: true,
      initiator: { source: "web", userId: "alex" },
    })
    await wait(() => turnIndex(nested!.run.id) >= 0)
    const grandchild = parseJson((await call(nested!.run.id, undefined, "create_session", { title: "Nested", prompt: "Dig" })).result)
    await wait(() => turnIndex(grandchild.run.id) >= 0)
    release[turnIndex(grandchild.run.id)]()
    await wait(async () => (await store.listEvents(childId)).some(event => event.kind === "task_result"))
    const before = turns.filter(turn => turn.sessionId === childId).length
    release[turnIndex(nested!.run.id)]()
    await wait(() => turns.filter(turn => turn.sessionId === childId).length === before + 1)
    const nestedWake = turns.filter(turn => turn.sessionId === childId).at(-1)!
    assert.match(nestedWake.prompt, /delegated task result/)
    assert.doesNotMatch(nestedWake.prompt, /keeps the access/)
    assert.equal(nestedWake.initiatorUserId, null)
    assert.notEqual((await store.turnStart(childId, nestedWake.runId))?.interactive, true)
    release[turnIndex(nestedWake.runId)]()
    await idle(childId)
  })

  it("copies requested parent workspace files into the child's first message", async (t) => {
    const turns: RunnerTurnRequest[] = []
    const reads: Array<Record<string, string>> = []
    const html = Buffer.from("<html><body>Connector catalog mock</body></html>")
    const fakeRunner = Fastify({ logger: false })
    fakeRunner.get("/health", async () => ({ status: "ok" }))
    fakeRunner.get("/activity", async () => ({ sessionId: null, writerEpoch: 0, activeTurns: 0, backgroundProcesses: 0 }))
    fakeRunner.post("/reset", async () => ({ ok: true }))
    fakeRunner.get("/workspace/file", async (request, reply) => {
      const query = request.query as Record<string, string>
      reads.push(query)
      if (query.file !== "mocks/catalog.html") return reply.status(404).send({ error: "This file does not exist in the workspace." })
      return { content: html.toString("base64"), size: html.length, truncated: false, binary: false }
    })
    fakeRunner.post("/turns", async (request, reply) => {
      turns.push(request.body as RunnerTurnRequest)
      reply.raw.writeHead(200, { "content-type": "application/x-ndjson" })
      reply.raw.end(`${JSON.stringify({ type: "complete", text: "done" })}\n`)
      reply.hijack()
    })
    await fakeRunner.listen({ host: "127.0.0.1", port: 0 })
    const addr = fakeRunner.server.address()
    assert.ok(addr && typeof addr !== "string")
    const runnerUrl = `http://127.0.0.1:${addr.port}`

    const { app, store, orchestrator, config, close } = await fixture("dev", [runnerUrl])
    t.after(async () => {
      await close()
      await fakeRunner.close()
    })
    const parent = await orchestrator.createSession({ userId: "alex", title: "Parent" })
    await activeRun(store, parent.id, "run-parent-files")
    await store.updateSession(parent.id, { sandboxEndpoint: runnerUrl, status: "running" })
    const call = toolCaller(app, config, store)

    const rejected = await call("run-parent-files", undefined, "create_session", { prompt: "Build it", files: ["../secret.txt"] })
    assert.equal(rejected.result?.isError, true)
    const missing = await call("run-parent-files", undefined, "create_session", { prompt: "Build it", files: ["nope.html"] })
    assert.equal(missing.result?.isError, true)
    assert.match(missing.result!.content.at(-1)!.text, /Could not read nope\.html/)
    assert.deepEqual((await store.listSessions("alex")).filter(s => s.parentSessionId === parent.id), [])

    const created = parseJson((await call("run-parent-files", undefined, "create_session", {
      prompt: "Build the connector catalog UI", files: ["./mocks/catalog.html"],
    })).result)
    for (let i = 0; i < 500 && turns.length === 0; i++) await new Promise(r => setTimeout(r, 20))
    assert.equal(turns.length, 1)
    assert.equal(reads.at(-1)?.full, "1")
    assert.equal(reads.at(-1)?.sessionId, parent.id)
    const turn = turns[0]!
    assert.match(turn.prompt, /Files shared from the parent session's workspace \(attached below, in this order\): mocks\/catalog\.html$/)
    assert.equal(turn.inputFiles?.files.length, 1)
    const [file] = turn.inputFiles!.files
    assert.equal(file!.name, "catalog.html")
    const stored = await store.attachments.read(created.session.id as string, file!.id)
    assert.ok(stored)
    const chunks: Buffer[] = []
    for await (const chunk of stored.body) chunks.push(chunk as Buffer)
    assert.ok(Buffer.concat(chunks).equals(html))
    // The default title comes from the brief, not the appended file note.
    assert.equal((await store.getSession(created.session.id as string))?.title, "Build the connector catalog UI")

    // Overlapping retries with one operationKey both return the same child and turn.
    const args = { prompt: "Build the catalog again", files: ["mocks/catalog.html"], operationKey: "share-once" }
    const [first, second] = await Promise.all([
      call("run-parent-files", undefined, "create_session", args),
      call("run-parent-files", undefined, "create_session", args),
    ])
    assert.notEqual(first.result?.isError, true, first.result?.content.at(-1)?.text)
    assert.notEqual(second.result?.isError, true, second.result?.content.at(-1)?.text)
    const [a, b] = [parseJson(first.result), parseJson(second.result)]
    assert.equal(a.session.id, b.session.id)
    assert.equal(a.run.id, b.run.id)
    const retry = parseJson((await call("run-parent-files", undefined, "create_session", args)).result)
    assert.equal(retry.run.id, a.run.id)
    assert.equal(retry.deduplicated, true)

    // A start that fails after claiming the files leaves none of them behind, on any store.
    const drafted: string[] = []
    const draft = store.attachments.draft.bind(store.attachments)
    store.attachments.draft = async (owner, file, bytes, options) => { drafted.push(file.id); return draft(owner, file, bytes, options) }
    const createRun = store.createRun.bind(store)
    let failNextRun = false
    store.createRun = async run => {
      if (failNextRun && run.sessionId !== parent.id) { failNextRun = false; throw new Error("run storage unavailable") }
      return createRun(run)
    }
    const released = async (ids: string[]) => {
      for (const id of ids) await assert.rejects(store.attachments.claim(parent, [id]), /unavailable/)
    }
    failNextRun = true
    const failed = await call("run-parent-files", undefined, "create_session", { prompt: "Build it once more", files: ["mocks/catalog.html"] })
    assert.equal(failed.result?.isError, true)
    assert.equal(drafted.length, 1)
    await released(drafted)

    const keyed = { prompt: "Build it after a failure", files: ["mocks/catalog.html"], operationKey: "fails-first" }
    failNextRun = true
    assert.equal((await call("run-parent-files", undefined, "create_session", keyed)).result?.isError, true)
    const firstAttempt = drafted.slice(1)
    await released(firstAttempt)
    const recovered = parseJson((await call("run-parent-files", undefined, "create_session", keyed)).result)
    const opening = await store.turnStart(recovered.session.id as string, recovered.run.id as string)
    const attached = (opening?.uploads as Array<{ id: string }>).map(file => file.id)
    assert.equal(attached.length, 1)
    assert.ok(!firstAttempt.includes(attached[0]!))

    // A failure after the opening message is recorded keeps the files it names.
    const appendEvent = store.appendEvent.bind(store)
    let failAfterMessage = false
    store.appendEvent = (async (...args: Parameters<typeof appendEvent>) => {
      const event = await appendEvent(...args)
      if (failAfterMessage && args[2] === "user_message" && args[0] !== parent.id) {
        failAfterMessage = false
        throw new Error("queue unavailable")
      }
      return event
    }) as typeof store.appendEvent
    const late = { prompt: "Build it after a late failure", files: ["mocks/catalog.html"], operationKey: "fails-late" }
    const before = drafted.length
    failAfterMessage = true
    // The recorded turn is recovered as started, and a retry reuses it without copying again.
    const lateFirst = parseJson((await call("run-parent-files", undefined, "create_session", late)).result)
    const lateIds = drafted.slice(before)
    const resumed = parseJson((await call("run-parent-files", undefined, "create_session", late)).result)
    assert.equal(resumed.run.id, lateFirst.run.id)
    const lateOpening = await store.turnStart(resumed.session.id as string, resumed.run.id as string)
    assert.deepEqual((lateOpening?.uploads as Array<{ id: string }>).map(file => file.id), lateIds)
    // The child can still download the files its recorded message names.
    for (const id of lateIds) assert.ok(await store.attachments.read(resumed.session.id as string, id))
    assert.equal(drafted.length, before + 1)

    // Closing the server does not stop running turns, so let these finish here or they
    // reach the fetch mocks of later tests. The late failure was never dispatched.
    const started = [created, a, recovered].map(child => child.run.id as string)
    const unfinished = async () => (await Promise.all(started.map(id => store.getRun(id)))).filter(run => !run?.finishedAt)
    for (let i = 0; i < 500 && (await unfinished()).length; i++) await new Promise(r => setTimeout(r, 20))
    assert.deepEqual((await unfinished()).map(run => run?.id), [])
    assert.ok(!turns.some(turn => turn.runId === resumed.run.id))
  })

  it("withholds delegation from a background turn that never held the owner's grant", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)

    const parent = await orchestrator.createSession({ userId: "alex", title: "Background Parent" })
    await activeRun(store, parent.id, "run-bg-parent")
    await store.appendEvent(parent.id, "run-bg-parent", "user_message", { text: "work", background: true })

    const created = parseJson((await call("run-bg-parent", undefined, "create_session", {
      title: "Background Child",
      prompt: "Do part of the work",
    })).result)
    const childRun = (await store.getRun(created.run.id))!
    assert.equal(childRun.initiatorUserId, null)
    const start = await store.turnStart(created.session.id, childRun.id)
    assert.equal(start?.taskOrigin, undefined)
  })

  it("starts the owner's other sessions and bot chats with the owner's access when their own turn messages them", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)
    const userId = "user-dev"
    const bot = async () => (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Mobile" } })).json().bot
    const chat = async () => (await app.inject({ method: "POST", url: `/api/bots/${(await bot()).id}/chat` })).json().session.id as string
    const session = async () => (await orchestrator.createSession({ userId, title: "Other" })).id
    const caller = await orchestrator.createSession({ userId, title: "Caller" })
    await activeRun(store, caller.id, "run-owner")
    const send = async (sessionId: string, extra: object = {}) => {
      const sent = parseJson((await call("run-owner", undefined, "send_message", { sessionId, prompt: "Audit the repo", ...extra })).result)
      assert.equal(sent.delivery, "started")
      return (await store.getRun(sent.run.id))!
    }
    for (const target of [await chat(), await session()]) {
      const run = await send(target)
      assert.equal(run.initiatorSource, "web")
      assert.equal(await githubPrincipal(store, run), userId)
      // The agent wrote the message, so that turn cannot pass the owner's access on.
      assert.equal(((await store.turnStart(target, run.id))?.taskOrigin as { agentStarted?: boolean })?.agentStarted, true)
    }

    // An automation's session keeps the automation's own access.
    const automated = await session()
    await store.updateSession(automated, { automationId: "auto-other", taskKey: "task-other" })
    assert.equal(await githubPrincipal(store, await send(automated, { allowWithoutOwnerAccess: true })), null)

    // Someone else steered this turn, so it cannot reach the owner's other sessions at all.
    const other = await session()
    await store.updateGatewayGrant("slack:turn:run-owner:participant:1", async () => "test-marker")
    assert.equal((await call("run-owner", undefined, "send_message", { sessionId: other, prompt: "Audit the repo" })).result?.isError, true)
    assert.equal((await store.listRuns(other)).length, 0)
  })

  it("passes the owner's grant from an interactive wake and an automation task turn to spawned children", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)

    // An owner-authorized interactive wake records interactive: true on its
    // queued message while still being marked background.
    const wake = await orchestrator.createSession({ userId: "alex", title: "Wake Orchestrator" })
    await activeRun(store, wake.id, "run-wake")
    await store.appendEvent(wake.id, "run-wake", "user_message", { text: "scheduled check", background: true, interactive: true })
    const wakeChild = parseJson((await call("run-wake", undefined, "create_session", {
      title: "Wake Worker", prompt: "Collect the data",
    })).result)
    const wakeChildRun = (await store.getRun(wakeChild.run.id))!
    assert.equal(wakeChildRun.initiatorUserId, "alex")
    const wakeStart = await store.turnStart(wakeChild.session.id, wakeChildRun.id)
    assert.equal((wakeStart?.taskOrigin as { delegateMcp?: boolean })?.delegateMcp, true)
    // The wake holds the full interactive grant, so its worker starts as a
    // live owner turn rather than a background one.
    assert.equal(wakeStart?.background, false)

    // The admitted automation task turn passes its grant on the same way.
    const auto = await orchestrator.createSession({ userId: "alex", title: "Automation Task" })
    await store.updateSession(auto.id, { taskKey: "op-run-auto", automationId: "auto-grant", sandboxId: `sbx-${auto.id}`, writerEpoch: 1 })
    await store.createRun({
      id: "run-auto", sessionId: auto.id, operationKey: "op-run-auto", status: "running",
      prompt: "orchestrate", harnessId: "claude-code", modelId: "example",
      sandboxId: `sbx-${auto.id}`, writerEpoch: 1,
      initiatorUserId: "alex", initiatorSource: "automation",
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    await store.appendEvent(auto.id, "run-auto", "user_message", { text: "run the drop", background: true })
    const autoChild = parseJson((await call("run-auto", undefined, "create_session", {
      title: "Automation Worker", prompt: "Render the films",
    })).result)
    const autoChildRun = (await store.getRun(autoChild.run.id))!
    assert.equal(autoChildRun.initiatorUserId, "alex")
    const autoStart = await store.turnStart(autoChild.session.id, autoChildRun.id)
    assert.equal((autoStart?.taskOrigin as { delegateMcp?: boolean })?.delegateMcp, true)
    // The admitted automation task turn records its automation on the grant,
    // so the child's turns keep acting for the creator (GitHub, Slack),
    // rechecked against the automation on every use.
    assert.equal((autoStart?.taskOrigin as { automationId?: string })?.automationId, "auto-grant")
    // The worker still runs in the background.
    assert.equal(autoStart?.background, true)

    // The inherited mark is what lets a grandchild spawn keep the grant too.
    // Wait out the (sandbox-less) child turn before staging it as active.
    for (let i = 0; i < 100 && !(await store.getRun(autoChildRun.id))!.finishedAt; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    await store.updateSession(autoChild.session.id, { sandboxId: "sbx-grand", writerEpoch: autoChildRun.writerEpoch })
    await store.updateRun(autoChildRun.id, { sandboxId: "sbx-grand", status: "running", finishedAt: null, error: null })
    const grandchild = parseJson((await call(autoChildRun.id, undefined, "create_session", {
      title: "Grandchild Worker", prompt: "Publish the result",
    })).result)
    const grandchildRun = (await store.getRun(grandchild.run.id))!
    assert.equal(grandchildRun.initiatorUserId, "alex")
    const grandchildStart = await store.turnStart(grandchild.session.id, grandchildRun.id)
    assert.equal((grandchildStart?.taskOrigin as { delegateMcp?: boolean })?.delegateMcp, true)
    // The automation mark chains with the grant.
    assert.equal((grandchildStart?.taskOrigin as { automationId?: string })?.automationId, "auto-grant")
  })

  it("classifies rejected sends on the server span without exposing target existence", async t => {
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => {
      await provider.shutdown()
      trace.disable()
      context.disable()
    })
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const parent = await orchestrator.createSession({ userId: "alex" })
    const caller = await orchestrator.createSession({ userId: "alex", parentSessionId: parent.id })
    const foreign = await orchestrator.createSession({ userId: "sam" })
    await activeRun(store, caller.id, "run-send")
    const call = toolCaller(app, config, store)
    const start = t.mock.method(orchestrator, "startWebTurn")
    const steer = t.mock.method(orchestrator, "steerWebTurn")
    const log = t.mock.method(console, "info", () => {})

    const send = async (sessionId: string) => {
      exporter.reset()
      const response = await call("run-send", undefined, "send_message", { sessionId, prompt: "Do not deliver" })
      assert.equal(response.statusCode, 200)
      const span = exporter.getFinishedSpans().find(s => s.name === "POST /api/internal/orchestration/:runId")
      assert.ok(span)
      return { ...response, failure: span.attributes["moyai.tool.error.type"] }
    }
    const missing = await send("missing-session")
    const foreignOwner = await send(foreign.id)
    const outOfScope = await send(parent.id)
    t.mock.method(store, "sessionExists", async () => { throw new Error("Private lookup diagnostic") })
    const lookupFailed = await send("missing-session")

    assert.equal(start.mock.callCount(), 0)
    assert.equal(steer.mock.callCount(), 0)
    const responses = [missing, foreignOwner, outOfScope, lookupFailed]
    assert.ok(responses.every(response => response.body === missing.body))
    const classes = [
      "orchestration.target_not_found", "orchestration.target_access_denied", "orchestration.target_access_denied",
      "orchestration.target_lookup_failed",
    ]
    assert.deepEqual(responses.map(response => response.failure), classes)
    assert.deepEqual(log.mock.calls.map(call => JSON.parse(String(call.arguments[0]))), classes.map(failure => ({
      message: "Orchestration send rejected", runId: "run-send", failure,
    })))
    const { result } = missing
    assert.equal(result?.isError, true)
    assert.match(result.content[0].text, /^Moyai tool error: orchestration\.not_found_or_inaccessible\n/)
    const payload = parseJson(result)
    assert.equal(payload.error, "Session not found.")
    assert.match(payload.message, /Call list_sessions/)
    assert.match(payload.message, /Do not retry this session ID/)
  })

  it("returns a terminal read_session result for missing and inaccessible targets", async t => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const caller = await orchestrator.createSession({ userId: "alex" })
    const foreign = await orchestrator.createSession({ userId: "sam" })
    await activeRun(store, caller.id, "run-transcript")
    const call = toolCaller(app, config, store)

    for (const sessionId of [foreign.id, "missing-session"]) {
      const transcript = await call("run-transcript", undefined, "read_session", { sessionId })
      assert.notEqual(transcript.result?.isError, true)
      assert.deepEqual(parseJson(transcript.result), {
        code: "not_found_or_inaccessible",
        retryable: false,
        message: "Session not found or inaccessible. Do not retry or poll this session ID.",
      })
    }
  })

  it("deduplicates create_session retries with operationKey and recovers from transient turn start failures", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)

    const parent = await orchestrator.createSession({ userId: "alex", title: "Idempotent Parent" })
    await activeRun(store, parent.id, "run-idempotent-parent")
    const call = toolCaller(app, config, store)

    // 1. Concurrent promptless retries with the same operationKey create only one child
    const [p1, p2] = await Promise.all([
      call("run-idempotent-parent", undefined, "create_session", {
        title: "Idle Child",
        operationKey: "op-idle-1",
      }),
      call("run-idempotent-parent", undefined, "create_session", {
        title: "Idle Child",
        operationKey: "op-idle-1",
      }),
    ])
    const idle1 = parseJson(p1.result)
    const idle2 = parseJson(p2.result)
    assert.equal(idle1.session.id, idle2.session.id)

    // 2. Concurrent prompted retries with the same operationKey create one child and one initial run
    const [r1, r2] = await Promise.all([
      call("run-idempotent-parent", undefined, "create_session", {
        title: "Prompted Child",
        prompt: "Build feature Y",
        operationKey: "op-prompted-1",
      }),
      call("run-idempotent-parent", undefined, "create_session", {
        title: "Prompted Child",
        prompt: "Build feature Y",
        operationKey: "op-prompted-1",
      }),
    ])
    const prompted1 = parseJson(r1.result)
    const prompted2 = parseJson(r2.result)
    assert.equal(prompted1.session.id, prompted2.session.id)
    assert.equal(prompted1.run.id, prompted2.run.id)
    assert.ok(prompted1.deduplicated === true || prompted2.deduplicated === true)

    // Reusing operationKey with different parameters or prompt is rejected
    const mismatchedTitle = await call("run-idempotent-parent", undefined, "create_session", {
      title: "Different Title",
      prompt: "Build feature Y",
      operationKey: "op-prompted-1",
    })
    assert.equal((mismatchedTitle.result as { isError?: boolean }).isError, true)
    assert.match(parseJson(mismatchedTitle.result).error, /different create_session parameters/)

    const mismatchedPrompt = await call("run-idempotent-parent", undefined, "create_session", {
      title: "Prompted Child",
      prompt: "Build feature Z instead",
      operationKey: "op-prompted-1",
    })
    assert.equal((mismatchedPrompt.result as { isError?: boolean }).isError, true)
    assert.match(parseJson(mismatchedPrompt.result).error, /different prompt/)

    // 3. Transient startWebTurn failure with operationKey: retry reuses the child and starts the turn
    const realStartWebTurn = orchestrator.startWebTurn.bind(orchestrator)
    let failOnce = true
    orchestrator.startWebTurn = async (params) => {
      if (failOnce) {
        failOnce = false
        throw new Error("transient queue failure")
      }
      return realStartWebTurn(params)
    }

    const failedAttempt = await call("run-idempotent-parent", undefined, "create_session", {
      title: "Recovered Child",
      prompt: "Retryable task",
      operationKey: "op-recover-1",
    })
    assert.equal((failedAttempt.result as { isError?: boolean }).isError, true)
    const failedBody = parseJson(failedAttempt.result)
    assert.match(failedBody.error, /transient queue failure/)
    const recoveredChildId = failedBody.session.id as string

    const retryAttempt = parseJson((await call("run-idempotent-parent", undefined, "create_session", {
      title: "Recovered Child",
      prompt: "Retryable task",
      operationKey: "op-recover-1",
    })).result)
    assert.equal(retryAttempt.session.id, recoveredChildId)
    assert.ok(retryAttempt.run?.id)

    // 4. Without operationKey, a startWebTurn failure cleans up the child so no orphan remains
    const beforeOrphan = (await store.listSessions("alex")).filter((s) => s.parentSessionId === parent.id).length
    orchestrator.startWebTurn = async () => {
      throw new Error("unkeyed start failure")
    }
    const unkeyedFail = await call("run-idempotent-parent", undefined, "create_session", {
      title: "Should Not Orphan",
      prompt: "Fails before turn starts",
    })
    assert.equal((unkeyedFail.result as { isError?: boolean }).isError, true)
    const afterOrphan = (await store.listSessions("alex")).filter((s) => s.parentSessionId === parent.id).length
    assert.equal(afterOrphan, beforeOrphan)

    orchestrator.startWebTurn = realStartWebTurn
    const children = (await store.listSessions("alex")).filter((s) => s.parentSessionId === parent.id)
    assert.equal(children.length, 3)
  })
})

describe("bot child sessions", () => {
  async function drainBotTurns(
    store: Store,
    pending: Map<string, () => void>,
    runs: Array<{ id: string; parentSessionId?: string }>,
    wait: (condition: () => Promise<boolean>) => Promise<void>,
  ) {
    await wait(async () => {
      for (const finish of pending.values()) finish()
      for (const { id, parentSessionId } of runs) {
        if (!(await store.getRun(id))?.finishedAt) return false
        if (parentSessionId && !(await store.findRunByOperationKey(parentSessionId, `delegation-result:${id}`))?.finishedAt) {
          return false
        }
      }
      return true
    })
  }

  for (const mode of ["immediate", "prepared", "delegated", "specialist"] as const) {
    it(`keeps bot instructions and parent wake-up without personal child credentials for ${mode} work`, async t => {
      const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
      t.after(close)
      const access = t.mock.method(LiteLLMGateway.prototype, "runnerAccess")
      const userId = "user-dev"
      const created = await app.inject({ method: "POST", url: "/api/bots", payload: {
        name: "Reviewer", systemPrompt: "Check the migration order.", harnessId: "codex", maxChildSessions: 1,
      } })
      const bot = created.json().bot
      const target = mode !== "specialist" ? bot : (await app.inject({ method: "POST", url: "/api/bots",
        payload: { name: "Schema expert", systemPrompt: "Check rollback steps.", harnessId: "codex", maxChildSessions: 1 } })).json().bot
      const chat = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/chat` })
      const parent = chat.json().session
      const detail = await app.inject({ method: "GET", url: "/api/sessions/" + parent.id })
      assert.equal(detail.json().session.botPersonalTools, true)
      const turns: RunnerTurnRequest[] = []
      const pending = new Map<string, () => void>()
      t.after(() => { for (const finish of pending.values()) finish() })
      t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        if (String(url).endsWith("/steer")) return Response.json({ outcome: "injected" })
        if (!String(url).endsWith("/turns")) return Response.json({ ok: true })
        const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
        turns.push(turn)
        await new Promise<void>(resolve => pending.set(turn.runId, resolve))
        return new Response(JSON.stringify({ type: "complete", text: "Migration checked." }) + "\n")
      })
      const wait = async (condition: () => boolean | Promise<boolean>) => {
        for (let i = 0; i < 250; i++) {
          if (await condition()) return
          await new Promise(resolve => setTimeout(resolve, 5))
        }
        assert.fail("Expected bot turn did not arrive")
      }
      const { run } = await orchestrator.startTurn({ userId, sessionId: parent.id, interactive: true, prompt: "Check schema",
        initiator: { source: "web", userId } })
      await wait(() => pending.has(run.id))
      const call = toolCaller(app, config, store)
      const invoke = (name: string, args: Record<string, unknown>) => call(run.id, undefined, name, args)
      const prompt = "Check constraints"
      const create = () => mode === "prepared"
        ? invoke("create_session", { title: "Migration", operationKey: "example" })
        : mode === "delegated" || mode === "specialist"
          ? invoke("delegate_to_bot", { botId: target.id, prompt, operationKey: "example" })
          : invoke("create_session", { prompt, operationKey: "example" })
      const createdChild = await create()
      assert.ok(!createdChild.result?.isError)
      const child = parseJson(createdChild.result)
      const sessionId = child.session?.id ?? child.sessionId
      if (mode === "prepared" || mode === "immediate") {
        const mismatch = await invoke("create_session", {
          title: "Different", operationKey: "example", ...(mode === "immediate" && { prompt }),
        })
        assert.match(parseJson(mismatch.result).error, /different create_session parameters/)
        if (mode === "immediate") {
          const missing = await invoke("create_session", { title: prompt, operationKey: "example" })
          assert.match(parseJson(missing.result).error, /already used with a prompt/)
        }
      }
      if (mode === "prepared") {
        assert.equal(child.run, null)
        assert.equal(parseJson((await create()).result).session.id, sessionId)
        const sent = await invoke("send_message", { sessionId, prompt, operationKey: "first" })
        assert.equal(parseJson(sent.result).delivery, "started")
      } else {
        const retry = parseJson((await create()).result)
        assert.equal(retry.session?.id ?? retry.sessionId, sessionId)
      }
      await wait(() => turns.length === 2)
      assert.equal(turns[1].sessionId, sessionId)
      if (mode === "prepared") {
        assert.equal(parseJson((await create()).result).session.id, sessionId)
        const retry = parseJson((await invoke("send_message", { sessionId, prompt, operationKey: "first" })).result)
        assert.equal(retry.delivery, "started")
        assert.equal(retry.run.id, turns[1].runId)
      }
      assert.deepEqual(access.mock.calls.map(call => call.arguments[3]), [true, false])
      assert.ok(turns[0].prompt.includes(bot.systemPrompt))
      assert.ok(turns[1].prompt.includes(target.systemPrompt))
      assert.ok(turns[0].computerKey && turns[0].sessionLookup && turns[0].orchestration && turns[0].steeringKey)
      const childTurn = turns[1]
      // delegate_to_bot from the owner's own turn records the owner as a
      // delegation initiator for owner-checked grants, never as a human actor.
      const childRun = await store.getRun(childTurn.runId)
      const ownerDelegated = mode === "delegated" || mode === "specialist"
      assert.equal(childRun?.initiatorSource, ownerDelegated ? "delegation" : "system")
      assert.equal(childRun?.initiatorUserId ?? null, ownerDelegated ? userId : null)
      assert.equal(childTurn.initiatorUserId, null)
      assert.equal(childTurn.computerKey, undefined)
      assert.equal(childTurn.sessionLookup, undefined)
      assert.equal(childTurn.orchestration, undefined)
      assert.equal(childTurn.steeringKey, undefined)
      assert.equal((await invoke("delegate_to_bot", { botId: target.id, prompt: "Over limit" })).result?.isError, true)
      const steer = await invoke("send_message", { sessionId, prompt: "Check rollback" })
      assert.equal(steer.result?.isError, true)
      pending.get(run.id)!()
      await wait(async () => !!(await store.getRun(run.id))?.finishedAt)
      pending.get(turns[1].runId)!()
      await wait(() => turns.length === 3)
      assert.equal(turns[2].sessionId, parent.id)
      assert.ok(turns[2].prompt.includes("Migration checked."))
      assert.deepEqual(access.mock.calls.map(call => call.arguments[3]), [true, false, false])
      assert.equal(turns[2].sessionLookup, undefined)
      assert.equal(turns[2].computerKey, undefined)
      assert.equal(turns[2].steeringKey, undefined)
      assert.equal(turns[2].slackToken, undefined)
      assert.equal((await store.listEvents(parent.id)).filter(event => event.kind === "task_result").length, 1)
      pending.get(turns[2].runId)!()
      await wait(async () => !!(await store.getRun(turns[2].runId))?.finishedAt)
    })
  }

  it("hands the owner's principal and the bot's MCP selection to workers started from the owner's bot thread", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    t.after(close)
    const access = t.mock.method(LiteLLMGateway.prototype, "runnerAccess")
    const userId = "user-dev"
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name: "What If", systemPrompt: "Gather customer intel.", harnessId: "codex", maxChildSessions: 3,
    } })).json().bot
    // A managed-bot Slack thread: the owner's bot session that is not a private chat.
    const thread = await orchestrator.createSession({ userId, botId: bot.id })
    const detail = await app.inject({ method: "GET", url: "/api/sessions/" + thread.id })
    assert.equal(detail.json().session.botPersonalTools, false)
    const turns: RunnerTurnRequest[] = []
    const pending = new Map<string, () => void>()
    t.after(() => { for (const finish of pending.values()) finish() })
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (!String(url).endsWith("/turns")) return Response.json({ ok: true })
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      turns.push(turn)
      await new Promise<void>(resolve => pending.set(turn.runId, resolve))
      return new Response(JSON.stringify({ type: "complete", text: "Intel gathered." }) + "\n")
    })
    const wait = async (condition: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 250; i++) {
        if (await condition()) return
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.fail("Expected bot turn did not arrive")
    }
    const { run } = await orchestrator.startTurn({ userId, sessionId: thread.id, interactive: true, prompt: "Run the drop",
      initiator: { source: "slack", userId } })
    await wait(() => pending.has(run.id))
    const invoke = (name: string, args: Record<string, unknown>) => toolCaller(app, config, store)(run.id, undefined, name, args)
    const created = await invoke("create_session", { prompt: "Collect Linear issues", operationKey: "worker" })
    assert.ok(!created.result?.isError)
    const sessionId = parseJson(created.result).session.id
    // A worker that acts for the owner needs no warning about publishing.
    assert.equal(parseJson(created.result).ownerAccess, undefined)
    await wait(() => turns.length === 2)
    assert.equal(turns[1].sessionId, sessionId)
    // The owner's thread turn gets tools; the worker gets only the task MCP grant under the owner.
    assert.deepEqual(access.mock.calls.map(call => [call.arguments[3], call.arguments[6]]), [[true, undefined], [false, "owner-task"]])
    const childRun = await store.getRun(turns[1].runId)
    assert.equal(childRun?.initiatorUserId, userId)
    assert.equal(childRun?.initiatorSource, "slack")
    assert.equal(turns[1].computerKey, undefined)
    assert.equal(turns[1].sessionLookup, undefined)
    assert.equal(turns[1].steeringKey, undefined)
    const runs: Array<{ id: string; parentSessionId?: string }> = [
      { id: run.id },
      { id: turns[1].runId, parentSessionId: thread.id },
    ]
    // Workers cannot pass the owner's principal further down.
    const nested = await toolCaller(app, config, store)(turns[1].runId, undefined, "create_session", { prompt: "Nested" })
    assert.ok(!nested.result?.isError)
    // The parent learns at creation that this child cannot publish for the owner.
    assert.equal(parseJson(nested.result).ownerAccess, false)
    assert.match(parseJson(nested.result).note, /format-patch.*read_attached_file/)
    await wait(() => turns.length === 3)
    assert.equal((await store.getRun(turns[2].runId))?.initiatorUserId, null)
    assert.equal(access.mock.calls[2]?.arguments[6], undefined)
    runs.push({ id: turns[2].runId, parentSessionId: sessionId })
    // A worker the thread prepares first and starts later gets the same grant.
    const prepared = parseJson((await invoke("create_session", { title: "Showdown", operationKey: "later" })).result)
    assert.equal(prepared.run, null)
    const count = turns.length
    const sent = await invoke("send_message", { sessionId: prepared.session.id, prompt: "Compare models", operationKey: "first" })
    assert.equal(parseJson(sent.result).delivery, "started")
    assert.equal(parseJson(sent.result).ownerAccess, undefined)
    await wait(() => turns.length === count + 1)
    const preparedTurn = turns[count]
    assert.equal(preparedTurn.sessionId, prepared.session.id)
    assert.equal((await store.getRun(preparedTurn.runId))?.initiatorUserId, userId)
    assert.equal(access.mock.calls.at(-1)?.arguments[6], "owner-task")
    runs.push({ id: preparedTurn.runId, parentSessionId: thread.id })
    await drainBotTurns(store, pending, runs, wait)
  })
  it("does not hand the delegation principal to a bot delegated from a participant-steered turn", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    t.after(close)
    const userId = "user-dev"
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name: "Thread", systemPrompt: "Answer in the thread.", harnessId: "codex", maxChildSessions: 5,
    } })).json().bot
    const thread = await orchestrator.createSession({ userId, botId: bot.id })
    const pending = new Map<string, () => void>()
    t.after(() => { for (const finish of pending.values()) finish() })
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (!String(url).endsWith("/turns")) return Response.json({ ok: true })
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      await new Promise<void>(resolve => pending.set(turn.runId, resolve))
      return new Response(JSON.stringify({ type: "complete", text: "Done." }) + "\n")
    })
    const wait = async (condition: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 250; i++) {
        if (await condition()) return
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.fail("Expected bot turn did not arrive")
    }
    const { run } = await orchestrator.startTurn({ userId, sessionId: thread.id, interactive: true, prompt: "Ship it",
      initiator: { source: "slack", userId } })
    await wait(() => pending.has(run.id))
    const invoke = (name: string, args: Record<string, unknown>) => toolCaller(app, config, store)(run.id, undefined, name, args)
    const own = { prompt: "Draft the notes", operationKey: "own" }
    const owned = parseJson((await invoke("create_session", own)).result)
    assert.equal(owned.ownerAccess, undefined)
    // A teammate steered the owner's live Slack turn. The run keeps the
    // owner as initiator, so only the per-request participant check catches it.
    await store.updateGatewayGrant(`slack:turn:${run.id}:participant:1`, async () => "test-marker")
    const delegated = await toolCaller(app, config, store)(run.id, undefined, "delegate_to_bot",
      { botId: bot.id, prompt: "Open a PR", operationKey: "steered" })
    assert.ok(!delegated.result?.isError)
    const { runId } = parseJson(delegated.result)
    assert.equal(typeof runId, "string")
    await wait(() => pending.has(runId))
    const childRun = await store.getRun(runId)
    assert.equal(childRun?.initiatorSource, "system")
    assert.equal(childRun?.initiatorUserId ?? null, null)
    // Children started now are reported as lacking the owner's access, whether they start at once or are prepared first.
    const restricted = parseJson((await invoke("create_session", { prompt: "Push the fix", operationKey: "restricted" })).result)
    const prepared = parseJson((await invoke("create_session", { title: "Later", operationKey: "later" })).result)
    const sent = parseJson((await invoke("send_message", { sessionId: prepared.session.id, prompt: "Push it", operationKey: "first" })).result)
    for (const started of [restricted, sent]) {
      assert.equal(started.ownerAccess, false)
      assert.match(started.note, /format-patch/)
      assert.equal((await store.getRun(started.run.id))?.initiatorUserId ?? null, null)
    }
    // A retry describes the run it returns, which started with the owner's access before the steer.
    const retried = parseJson((await invoke("create_session", own)).result)
    assert.equal(retried.deduplicated, true)
    assert.equal(retried.run.id, owned.run.id)
    assert.equal(retried.ownerAccess, undefined)
    const children = [runId, owned.run.id, restricted.run.id, sent.run.id].map(id => ({ id, parentSessionId: thread.id }))
    await wait(() => children.every(child => pending.has(child.id)))
    await drainBotTurns(store, pending, [{ id: run.id }, ...children], wait)
  })

  it("lets workers started from the owner's scheduled wake in their bot thread keep the owner's access", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    t.after(close)
    const access = t.mock.method(LiteLLMGateway.prototype, "runnerAccess")
    const userId = "user-dev"
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name: "What If", systemPrompt: "Gather customer intel.", harnessId: "codex", maxChildSessions: 3,
    } })).json().bot
    const thread = await orchestrator.createSession({ userId, botId: bot.id })
    const runner = new EventEmitter()
    const pending = new Map<string, () => void>()
    t.after(() => { for (const finish of pending.values()) finish() })
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (!String(url).endsWith("/turns")) return Response.json({ ok: true })
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      await new Promise<void>(resolve => {
        pending.set(turn.runId, resolve)
        runner.emit(turn.runId)
      })
      return new Response(JSON.stringify({ type: "complete", text: "Done." }) + "\n")
    })
    const waitForTurn = async (runId: string) => {
      if (!pending.has(runId)) await once(runner, runId, { signal: t.signal })
    }
    const start = async (key: string, interactive: boolean) => (await orchestrator.startTurn({
      userId, sessionId: thread.id, followup: true, interactive, operationKey: wakePrefix + key, prompt: "Scheduled drop",
      ...(interactive && { initiator: { source: "slack" as const, userId } }),
    })).run
    // The owner's own timer: the wake and its worker both act for the owner.
    const wake = await start("owner:1", true)
    await waitForTurn(wake.id)
    const invoke = (runId: string) => toolCaller(app, config, store)(runId, undefined, "create_session",
      { prompt: "Collect Linear issues", operationKey: "worker-" + runId })
    const worker = await invoke(wake.id)
    assert.ok(!worker.result?.isError)
    const workerId = parseJson(worker.result).run.id as string
    await waitForTurn(workerId)
    assert.equal((await store.getRun(workerId))?.initiatorUserId, userId)
    assert.equal(access.mock.calls.find(call => call.arguments[1] === workerId)?.arguments[6], "owner-task")
    const wakeFinished = new Promise<void>((resolve, reject) => {
      t.after(orchestrator.watchEvents(thread.id, 0, event => {
        if (event.runId !== wake.id) return
        if (event.kind === "assistant_message") resolve()
        else if (event.kind === "error") reject(new Error(String(event.payload.message)))
      }, reject))
    })
    pending.get(wake.id)!()
    await wakeFinished
    // An automatic wake without the owner's grant still hands workers nothing.
    const automatic = await start("automatic:1", false)
    await waitForTurn(automatic.id)
    // It has no principal, so orchestration refuses it outright.
    const refused = await invoke(automatic.id)
    assert.equal(refused.result, undefined)
    assert.equal(refused.statusCode, 403)
    for (const finish of pending.values()) finish()
  })

  it("respects chat-only settings for both immediate and prepared work", async t => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Chat", maxChildSessions: 0 } })).json().bot
    const chat = await orchestrator.createSession({ userId: bot.ownerId, isBotChat: true, botId: bot.id })
    await activeRun(store, chat.id, "parent")
    const call = toolCaller(app, config, store)
    for (const args of [{ title: "Deferred" }, { prompt: "Now" }]) {
      assert.equal((await call("parent", undefined, "create_session", args)).result?.isError, true)
    }
    assert.equal((await store.listSessions()).length, 1)
  })
})

describe("session scheduling tools", () => {
  for (const kind of ["chat", "bot", "child"]) {
    // A timer wake in the owner's own chat keeps the chat's interactive grants;
    // a child session's wake stays restricted.
    it(`resumes the same ${kind} once after a busy period with the originating chat's grants`, async t => {
      const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
      t.after(close)
      const call = toolCaller(app, config, store)
      const userId = "user-dev"
      const other = await orchestrator.createSession({ userId })
      const session = kind === "bot" ? (await app.inject({
        method: "POST", url: "/api/bots/" + (await app.inject({ method: "POST", url: "/api/bots",
          payload: { name: "Reviewer", systemPrompt: "Look for regressions." } })).json().bot.id + "/chat",
      })).json().session : await orchestrator.createSession({ userId, parentSessionId: kind === "child" ? other.id : undefined })
      await activeRun(store, session.id, "owner")
      // Timers keep owner access only when scheduled from an owner-authored turn.
      await store.appendEvent(session.id, "owner", "user_message", { userId, text: "orchestrate" })
      await activeRun(store, other.id, "other")
      const invoke = (name: string, args: Record<string, unknown>) => call("owner", undefined, name, args)
      const turns: RunnerTurnRequest[] = []
      let release!: () => void
      const hold = new Promise<void>(resolve => { release = resolve })
      t.after(() => release())
      t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        if (!String(url).endsWith("/turns")) return Response.json({ ok: true })
        turns.push(JSON.parse(String(init.body)))
        await hold
        return new Response(JSON.stringify({ type: "complete", text: "Done" }) + "\n")
      })
      const prompt = "Check CI again"
      const timer = parseJson((await invoke("schedule_task", { prompt, delaySeconds: 60 })).result)
      assert.ok(timer.id && Date.parse(timer.dueAt) > Date.now())
      assert.equal(parseJson((await invoke("schedule_task", { prompt, delaySeconds: 60 })).result).id, timer.id)
      assert.equal((await call("other", undefined, "cancel_scheduled_task", { id: timer.id })).result?.isError, true)
      assert.deepEqual(parseJson((await call("other", undefined, "list_scheduled_tasks", {})).result).tasks, [])
      const recurring = { prompt, cron: "0 9 * * 1-5", timezone: "America/Los_Angeles" }
      const routine = parseJson((await invoke("schedule_task", recurring)).result)
      assert.equal(parseJson((await invoke("schedule_task", recurring)).result).id, routine.id)
      assert.equal(parseJson((await invoke("list_scheduled_tasks", {})).result).tasks.length, 2)
      assert.equal(parseJson((await invoke("cancel_scheduled_task", { id: routine.id })).result).cancelled, routine.id)
      for (const invalid of [{}, { at: "2020-01-01T00:00:00Z" }, { delaySeconds: -1 },
        { ...recurring, timezone: "invalid" }, { ...recurring, delaySeconds: 2 }, { cron: "bad" }]) {
        assert.equal((await invoke("schedule_task", { prompt, ...invalid })).result?.isError, true)
      }
      const due = new Date(timer.dueAt)
      await orchestrator.wakes.tick(due)
      assert.equal(turns.length, 0)
      await store.updateRun("owner", { status: "completed", finishedAt: new Date().toISOString() })
      await orchestrator.wakes.tick(new Date(due.getTime() - 1))
      assert.equal(turns.length, 0)
      await Promise.all([orchestrator.wakes.tick(due), orchestrator.wakes.tick(due)])
      const waitFor = async (count: number) => {
        for (let i = 0; i < 200 && turns.length < count; i++) await new Promise(resolve => setTimeout(resolve, 5))
        assert.equal(turns.length, count)
      }
      await waitFor(1)
      assert.equal(turns[0].sessionId, session.id)
      assert.ok(turns[0].prompt.includes(prompt))
      if (kind === "bot") assert.ok(turns[0].prompt.includes("Look for regressions."))
      const personal = kind !== "child"
      assert.equal(turns[0].sessionLookup !== undefined, personal)
      assert.equal(turns[0].computerKey !== undefined, personal)
      assert.equal(turns[0].initiatorUserId, personal ? userId : null)
      assert.equal(turns[0].orchestration !== undefined, personal)
      const wakeRun = turns[0].runId
      const lookup = await call(wakeRun, undefined, "get_session", { sessionId: other.id })
      if (personal) assert.equal(parseJson(lookup.result).code, "not_found_or_inaccessible")
      else {
        assert.equal(lookup.statusCode, 403)
        assert.equal((await call(wakeRun, undefined, "create_session", { prompt: "Check the patch" })).statusCode, 403)
      }
      assert.equal(turns.length, 1)
      release()
      for (let i = 0; i < 200 && (await store.listSessions()).some(s => s.status === "running"); i++) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
    })
  }

  it("filters PR events, deduplicates webhook deliveries, and retires watches at close", async t => {
    const secret = randomBytes(32).toString("hex")
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    assert.equal((await app.inject({ method: "PUT", url: webhookSettings, payload: { secret } })).statusCode, 200)
    const session = await orchestrator.createSession({ userId: "user-dev" })
    await activeRun(store, session.id, "watching")
    const call = toolCaller(app, config, store)
    const repository = "example/project", prNumber = 42, headSha = "a".repeat(40)
    const watch = (event: string, extra = {}) => call("watching", undefined, "watch", {
      event, prompt: "Report the latest result", repository, prNumber, ...extra,
    })
    let allowed = false
    let state: "open" | "closed" = "open"
    t.mock.method(GitHubAccess.prototype, "isRegisteredGitHubLogin", async (login: string) => login === "alice")
    t.mock.method(GitHubAccess.prototype, "sessionPullRequestDetails", async () => {
      if (!allowed) throw new Error("Forbidden")
      return { state, headSha, mergeable: true, mergeableState: "clean" }
    })
    assert.equal((await watch("pr_comment")).result?.isError, true)
    allowed = true
    const comments = parseJson((await watch("pr_comment")).result)
    const ci = parseJson((await watch("ci_completed", { once: true })).result)
    const check = parseJson((await watch("ci_completed", { checkName: "lint" })).result)
    const send = (event: string, payload: object, id = randomBytes(10).toString("hex")) => {
      const body = JSON.stringify({ repository: { full_name: repository }, ...payload })
      const signature = createHmac("sha256", secret).update(body).digest("hex")
      return app.inject({
        method: "POST", url: "/hooks/github",
        headers: {
          "content-type": "application/json", "x-github-event": event, "x-github-delivery": id, "x-hub-signature-256": `sha256=${signature}`,
        },
        payload: body,
      })
    }
    const rows = () => store.sessionWakes({ sessionId: session.id })
    const comment = (association: string) => ({
      action: "created", issue: { number: prNumber, pull_request: {} },
      comment: { author_association: association, user: { login: "alice" }, body: "Check the migration" },
    })
    const completed = { conclusion: "success", head_sha: headSha, pull_requests: [{ number: prNumber }] }
    await send("issue_comment", comment("NONE"))
    await send("check_run", { action: "completed", check_run: { ...completed, name: "test" } })
    assert.equal((await rows()).filter(r => r.dueAt).length, 0)
    assert.ok(comments.id && ci.id && check.id)
    assert.equal((await send("issue_comment", comment("MEMBER"), "delivery")).json().handled, true)
    assert.equal((await send("issue_comment", comment("MEMBER"), "delivery")).json().deduplicated, true)
    await send("check_suite", { action: "completed", check_suite: { ...completed, pull_requests: [] } })
    await send("check_suite", { action: "completed", check_suite: { ...completed, head_sha: "b".repeat(40) } })
    await send("check_run", { action: "completed", check_run: { ...completed, name: "lint", head_sha: "b".repeat(40) } })
    assert.equal((await rows()).filter(r => r.dueAt).length, 3)
    await call("watching", undefined, "cancel_scheduled_task", { id: comments.id })
    await store.updateRun("watching", { status: "completed", finishedAt: new Date().toISOString() })
    const tickWhenIdle = async () => {
      for (let i = 0; i < 100 && await store.hasUnfinishedRun(session.id); i++) await new Promise(resolve => setTimeout(resolve, 5))
      await orchestrator.wakes.tick()
    }
    await orchestrator.wakes.tick()
    await tickWhenIdle()
    assert.equal((await store.listRuns(session.id)).filter(r => r.prompt.includes("concluded success")).length, 1)
    assert.deepEqual((await rows()).map(r => [r.id, r.dueAt]), [[check.id, null]])
    const fork = { action: "completed", check_run: { ...completed, name: "lint", pull_requests: [] } }
    await send("check_run", { ...fork, repository: { full_name: "example/other" } })
    assert.equal((await rows())[0].dueAt, null)
    await send("check_run", fork, "fork-check")
    await orchestrator.wakes.tick()
    assert.equal((await store.listRuns(session.id)).filter(r => r.prompt.includes("concluded success")).length, 2)
    // Simulate later webhook handling failing after the watch already fired.
    await store.deleteWebhookDelivery("github:fork-check")
    assert.equal((await send("check_run", fork, "fork-check")).json().deduplicated, false)
    assert.equal((await rows())[0].dueAt, null)
    // This PR was opened outside Moyai. Its watch owner verifies the close,
    // so a stale delivery after reopening cannot cancel the watch.
    const closed = { action: "closed", pull_request: { number: prNumber, head: { sha: headSha } } }
    const turns = (await store.listRuns(session.id)).length
    await send("pull_request", closed)
    await tickWhenIdle()
    assert.deepEqual((await rows()).map(r => [r.id, r.dueAt]), [[check.id, null]])
    assert.equal((await store.listRuns(session.id)).length, turns)
    state = "closed"
    await send("pull_request", closed)
    await orchestrator.wakes.tick()
    assert.deepEqual(await rows(), [])
  })
})

describe("platform tools catalog and conversational automations", () => {
  it("exposes the JSON platform tool catalog via GET /api/platform/tools", async (t) => {
    const { app, close } = await fixture()
    t.after(close)
    const interactive = await app.inject({ method: "GET", url: "/api/platform/tools" })
    assert.equal(interactive.statusCode, 200)
    const interactiveBody = interactive.json()
    assert.equal(interactiveBody.catalog.version, "1.0")
    assert.ok(interactiveBody.resolved.allowedTools.includes("create_automation"))

    const bot = await app.inject({ method: "GET", url: "/api/platform/tools?role=bot" })
    assert.equal(bot.statusCode, 200)
    const botBody = bot.json()
    assert.ok(!botBody.resolved.allowedTools.includes("create_automation"))
    assert.ok(botBody.resolved.allowedTools.includes("list_automations"))
  })

  it("supports conversational automation CRUD with owner isolation and restricts background/bot callers to read-only", async (t) => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const aliceSession = await orchestrator.createSession({ userId: "alice", title: "Alice chat" })
    const bobSession = await orchestrator.createSession({ userId: "bob", title: "Bob chat" })
    const bgSession = await orchestrator.createSession({ userId: "alice", title: "Background job" })
    await activeRun(store, aliceSession.id, "run-alice")
    await activeRun(store, bobSession.id, "run-bob")
    await store.appendEvent(aliceSession.id, "run-alice", "user_message", { text: "create" })
    await store.appendEvent(bobSession.id, "run-bob", "user_message", { text: "list" })
    await activeRun(store, bgSession.id, "run-bg")
    await store.appendEvent(bgSession.id, "run-bg", "user_message", { text: "background check", background: true })
    const call = toolCaller(app, config, store)

    const created = parseJson((await call("run-alice", undefined, "create_automation", {
      name: "Weekday PR Digest",
      prompt: "Summarize open PRs",
      triggerType: "cron",
      cronExpression: "0 9 * * 1-5",
      timezone: "America/Los_Angeles",
    })).result)
    assert.equal(created.automation.name, "Weekday PR Digest")
    assert.equal(created.automation.timezone, "America/Los_Angeles")
    assert.ok(created.nextRun)

    const rejected = (await call("run-alice", undefined, "create_automation", {
      name: "Bad harness", prompt: "Summarize open PRs", cronExpression: "0 9 * * 1-5", harnessId: "no-such-harness",
    })).result
    assert.equal(rejected?.isError, true)
    assert.equal(rejected!.content[0]!.text, "Moyai tool error: orchestration.invalid_input\nChoose an available harness.")
    assert.equal(parseJson(rejected).retryable, false)
    assert.match(parseJson(rejected).message, /do not retry the unchanged call/i)
    const missing = (await call("run-bob", undefined, "update_automation", { id: created.automation.id, enabled: false })).result
    assert.equal(missing?.isError, true)
    assert.equal(missing!.content[0]!.text, "Moyai tool error: orchestration.not_found_or_inaccessible\nAutomation not found")

    // Bob's agent can pause what Alice shared, but only she can remove it.
    const saved = (await store.getAutomation(created.automation.id))!
    await store.upsertAutomation({ ...saved, visibility: "organization", organizationId: "acme", sharedBy: saved.ownerId })
    const bob = (await store.getSession((await store.getRun("run-bob"))!.sessionId))!.userId
    await store.putSetting(groupsKey(bob), { teams: [], organizationIds: ["acme"], checkedAt: Date.now() })
    assert.equal(parseJson((await call("run-bob", undefined, "update_automation", { id: saved.id, enabled: false })).result).automation.ownerId, saved.ownerId)
    const refused = (await call("run-bob", undefined, "delete_automation", { id: saved.id })).result
    assert.match(refused!.content[0]!.text!, /^Moyai tool error: orchestration.scope_denied/)
    assert.equal(parseJson(refused).retryable, false)
    await store.upsertAutomation(saved)

    // An old chat keeps the team it was started in. After a move it must not reach that team's automations.
    await store.withSession(bobSession.id, async tx => tx.updateSession(bobSession.id, { teamId: "alpha" }))
    const now = new Date().toISOString()
    await store.createUser({ id: "bob", email: "bob@example.test", name: "Bob", role: "member", teamId: "alpha", passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null })
    await store.upsertAutomation({ ...saved, visibility: "team", teamIds: ["alpha"], sharedBy: saved.ownerId })
    await store.putSetting(groupsKey("bob"), null)
    const seen = async () => parseJson((await call("run-bob", undefined, "list_automations")).result).automations.length
    assert.equal(await seen(), 1)
    await store.updateUser("bob", { teamId: "beta" })
    assert.equal(await seen(), 0)
    for (const tool of ["update_automation", "run_automation"]) {
      assert.match((await call("run-bob", undefined, tool, { id: saved.id })).result!.content[0]!.text!, /not_found_or_inaccessible/)
    }
    await store.upsertAutomation(saved)

    const listedAlice = parseJson((await call("run-alice", undefined, "list_automations")).result)
    assert.equal(listedAlice.automations.length, 1)
    assert.equal(listedAlice.automations[0].id, created.automation.id)

    const listedBob = parseJson((await call("run-bob", undefined, "list_automations")).result)
    assert.equal(listedBob.automations.length, 0)
    assert.equal((await call("run-bob", undefined, "delete_automation", { id: created.automation.id })).result?.isError, true)

    const updated = parseJson((await call("run-alice", undefined, "update_automation", {
      id: created.automation.id,
      enabled: false,
      timezone: "UTC",
    })).result)
    assert.equal(updated.automation.enabled, false)
    assert.equal(updated.automation.timezone, "UTC")

    const picked = parseJson((await call("run-alice", undefined, "update_automation", {
      id: created.automation.id, harnessId: "codex", modelId: "openai/gpt-test",
    })).result)
    assert.deepEqual([picked.automation.harnessId, picked.automation.modelId], ["codex", "openai/gpt-test"])
    const effort = parseJson((await call("run-alice", undefined, "update_automation", {
      id: created.automation.id, reasoningEffort: "high",
    })).result)
    assert.equal(effort.automation.reasoningEffort, "high")
    const cleared = parseJson((await call("run-alice", undefined, "update_automation", {
      id: created.automation.id, reasoningEffort: null,
    })).result)
    assert.equal(cleared.automation.reasoningEffort, null)

    // Background caller can list, but mutation tools are not registered.
    const listedBg = parseJson((await call("run-bg", undefined, "list_automations")).result)
    assert.equal(listedBg.automations.length, 1)
    assert.equal(listedBg.sessionWakes, undefined)
    assert.equal(listedBg.automations[0].prompt, undefined)
    const slack = { kind: "slack", senderId: "U2", linkId: "link-1" }
    for (const [id, source] of [["participant", { ...slack, ownerId: "U1" }], ["steered", slack]] as const) {
      await activeRun(store, aliceSession.id, id)
      await store.appendEvent(aliceSession.id, id, "user_message", { text: "delete", source })
      if (id === "steered") {
        const owner = parseJson((await call(id, undefined, "list_automations")).result)
        assert.deepEqual(owner.sessionWakes, [])
        await store.updateGatewayGrant(`slack:turn:${id}:participant:1`, async () => "test-marker")
      }
      const shared = parseJson((await call(id, undefined, "list_automations")).result)
      assert.equal(shared.sessionWakes, undefined)
      assert.equal(shared.automations[0].prompt, undefined)
      assert.equal(shared.automations[0].id, created.automation.id)
      const result = await call(id, undefined, "delete_automation", { id: created.automation.id })
      assert.ok(!result.result || result.result.isError)
      assert.ok(await store.getAutomation(created.automation.id))
    }
    // A Microsoft Teams turn from the owner's linked account is the owner's turn,
    // like Slack; a teammate's turn there stays shared.
    const teams = { kind: "teams", senderId: "aad-2", linkId: "link-2" }
    for (const [id, source, owner] of [["teams-owner", teams, true], ["teams-participant", { ...teams, ownerId: "aad-1" }, false]] as const) {
      await activeRun(store, aliceSession.id, id)
      await store.appendEvent(aliceSession.id, id, "user_message", { text: "list", source })
      const listed = parseJson((await call(id, undefined, "list_automations")).result)
      assert.equal(listed.automations[0].prompt === undefined, !owner, id)
      // Teams turns don't record the owner's tool choice, so children never inherit the owner's grant.
      const spawned = parseJson((await call(id, undefined, "create_session", { title: `child of ${id}`, prompt: "work" })).result)
      const childStart = await store.turnStart(spawned.session.id, spawned.run.id)
      assert.equal((childStart?.taskOrigin as { delegateMcp?: boolean } | undefined)?.delegateMcp, undefined, id)
    }
    const child = await orchestrator.createSession({ userId: "alice", parentSessionId: aliceSession.id })
    await activeRun(store, child.id, "run-child")
    await store.appendEvent(child.id, "run-child", "user_message", { text: "delete" })
    const denied = await call("run-child", undefined, "delete_automation", { id: created.automation.id })
    assert.ok(!denied.result || denied.result.isError)
    assert.ok(await store.getAutomation(created.automation.id))
    const bgRun = (await store.getRun("run-bg"))!
    const bgCreate = await app.inject({
      method: "POST",
      url: "/api/internal/orchestration/run-bg",
      headers: {
        authorization: `Bearer ${internalMcpAccess(config, "orchestration", {
          runId: bgRun.id, sessionId: bgRun.sessionId, userId: bgRun.initiatorUserId!,
          sandboxId: bgRun.sandboxId!, writerEpoch: bgRun.writerEpoch!,
        }).token}`,
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    })
    const bgTools = (JSON.parse(bgCreate.body).result.tools as Array<{ name: string }>).map((tool) => tool.name)
    assert.ok(bgTools.includes("list_automations"))
    assert.ok(!bgTools.includes("create_automation"))
    assert.ok(!bgTools.includes("delete_automation"))

    const deleted = parseJson((await call("run-alice", undefined, "delete_automation", { id: created.automation.id })).result)
    assert.equal(deleted.deleted, true)
    assert.equal(parseJson((await call("run-alice", undefined, "list_automations")).result).automations.length, 0)
  })

  it("starts an automation's run on its own harness and model, the workspace default model, or its bot's pair", async (t) => {
    const { config, store, orchestrator, close } = await fixture()
    t.after(close)
    const now = new Date().toISOString()
    const start = async (id: string, patch: object, bot?: Bot) => {
      const automation = AutomationSchema.parse({
        id, name: id, ownerId: "alice", triggerType: "cron", cronExpression: "0 9 * * *", prompt: "Go", createdAt: now, updatedAt: now, ...patch,
      })
      await store.upsertAutomation(automation)
      const task = await orchestrator.startTask({ automation, bot, userId: "alice", prompt: "Go" })
      assert.ok(task)
      return [task.session.harnessId, task.session.modelId, task.run.harnessId, task.run.modelId]
    }
    const pick = { harnessId: "codex", modelId: "openai/gpt-test" }
    assert.deepEqual(await start("own", pick), ["codex", "openai/gpt-test", "codex", "openai/gpt-test"])
    assert.deepEqual(await start("default", { harnessId: "claude-code" }), ["claude-code", config.defaultModel, "claude-code", config.defaultModel])
    const bot = await botStore(store).upsertBot(BotSchema.parse({
      id: "bot-pair", name: "Pair", ownerId: "alice", harnessId: "claude-code", modelId: "bot-model", createdAt: now, updatedAt: now,
    }))
    assert.deepEqual(await start("with-bot", { ...pick, botId: bot.id }, bot), ["claude-code", "bot-model", "claude-code", "bot-model"])
  })

  it("starts an automation's run at its reasoning effort, the model default when unset, and the bot's when a bot runs it", async (t) => {
    const { store, orchestrator, close } = await fixture()
    t.after(close)
    const now = new Date().toISOString()
    const start = async (id: string, patch: object, bot?: Bot) => {
      const automation = AutomationSchema.parse({
        id, name: id, ownerId: "alice", triggerType: "cron", cronExpression: "0 9 * * *", prompt: "Go", createdAt: now, updatedAt: now, ...patch,
      })
      await store.upsertAutomation(automation)
      const task = await orchestrator.startTask({ automation, bot, userId: "alice", prompt: "Go" })
      assert.ok(task)
      return [task.session.reasoningEffort, task.run.reasoningEffort ?? null]
    }
    const pick = { harnessId: "claude-code", modelId: "anthropic/claude-opus-5-5", reasoningEffort: "high" }
    assert.deepEqual(await start("effort", pick), ["high", "high"])
    assert.deepEqual(await start("default-effort", { modelId: pick.modelId }), [null, null])
    assert.deepEqual(await start("workspace-model", { reasoningEffort: "low" }), ["low", "low"])
    const bot = await botStore(store).upsertBot(BotSchema.parse({
      id: "bot-effort", name: "Effort", ownerId: "alice", harnessId: "claude-code", modelId: "bot-model", createdAt: now, updatedAt: now,
    }))
    assert.deepEqual(await start("effort-bot", { ...pick, botId: bot.id }, bot), [null, null])
  })

  it("classifies moyai_api calls that throw before any HTTP response with a failed terminal", async (t) => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const alice = await orchestrator.createSession({ userId: "alice", title: "Alice chat" })
    await activeRun(store, alice.id, "run-alice")
    await store.appendEvent(alice.id, "run-alice", "user_message", { text: "check bots" })
    const call = toolCaller(app, config, store)

    const getUser = store.getUser.bind(store)
    store.getUser = async () => { throw new Error("database connection lost (user-id-alice)") }
    t.after(() => { store.getUser = getUser })
    const failed = (await call("run-alice", undefined, "moyai_api", { method: "GET", path: "/api/bots" })).result
    assert.equal(failed?.isError, true)
    assert.match(failed.content[0].text,
      /^Moyai tool error: orchestration\.moyai_api\.get\.unknown\.failed\nGET \/api\/unknown failed without an HTTP response: /)
    assert.equal(parseJson(failed).route, "/api/unknown")
    assert.doesNotMatch(JSON.stringify(failed), /database connection lost|user-id-alice/)

    store.getUser = getUser
    const recovered = parseJson((await call("run-alice", undefined, "moyai_api", { method: "GET", path: "/api/bots" })).result)
    assert.equal(recovered.status, 200)
  })

  it("tells the agent why a Moyai API call was not found without relaying other response text", async (t) => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const alice = await orchestrator.createSession({ userId: "alice", title: "Alice chat" })
    await activeRun(store, alice.id, "run-alice")
    await store.appendEvent(alice.id, "run-alice", "user_message", { text: "read the files" })
    app.get<{ Querystring: { reason?: string } }>("/api/test/things/:id", async (request, reply) =>
      reply.code(404).send(request.query.reason ? { error: request.query.reason, extra: "Private diagnostic" } : undefined))
    const call = toolCaller(app, config, store)
    const read = async (reason?: string) => {
      const query = reason ? `?reason=${encodeURIComponent(reason)}` : ""
      const { result } = await call("run-alice", undefined, "moyai_api", { method: "GET", path: `/api/test/things/secret-id${query}` })
      assert.ok(result)
      assert.equal(result.isError, true)
      assert.doesNotMatch(JSON.stringify(result), /secret-id|Private/)
      return result
    }

    for (const [reason, cause] of [
      ["Session not found", "session_not_found"],
      ["This folder does not exist in the workspace.", "folder_not_found"],
      ["This file does not exist in the workspace.", "file_not_found"],
      ["Bot not found", "bot_not_found"],
      ["Parent session not found", "parent_session_not_found"],
      ["Project not found", "project_not_found"],
    ] as const) {
      const result = await read(reason)
      assert.equal(result.content[0].text,
        `Moyai tool error: orchestration.moyai_api.get.test_things_id.${cause}.404\nGET /api/test/things/:id returned HTTP 404. ${reason}`)
      assert.equal(parseJson(result).reason, reason)
      assert.equal(parseJson(result).status, 404)
    }
    for (const reason of ["Private diagnostic about secret-id", undefined]) {
      const result = await read(reason)
      assert.equal(result.content[0].text,
        "Moyai tool error: orchestration.moyai_api.get.test_things_id.404\nGET /api/test/things/:id returned HTTP 404. The route exists, but what it looked up was not found.")
      assert.equal(parseJson(result).reason, undefined)
    }
  })

  it("explains Moyai API denials and suppresses unchanged 403 retries only in the same run", async (t) => {
    const { app, config, store, orchestrator, close } = await fixture("proxy")
    t.after(close)
    const replica = await fixture("proxy", [], store)
    t.after(replica.close)
    const alice = await orchestrator.createSession({ userId: "alice", title: "Alice chat" })
    await store.ensureUser({
      id: "alice", email: "alice@example.test", name: "Alice", role: "member", teamId: null, passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    for (const runId of ["run-denied", "run-next"]) {
      await activeRun(store, alice.id, runId)
      await store.appendEvent(alice.id, runId, "user_message", { text: "join a channel" })
    }
    let requests = 0
    let channelAllowed = false
    for (const server of [app, replica.app]) {
      server.get("/api/test/bots/:id/slack", async () => ({ allowed: channelAllowed }))
      server.patch<{ Body: { channel: string } }>("/api/test/bots/:id/slack", async (request, reply) => {
        if (request.body.channel !== "C1") return reply.code(400).send()
        channelAllowed = true
        return { ok: true }
      })
      server.post<{ Body: { channel: string } }>("/api/test/bots/:id/slack/channels", async (request, reply) => {
        requests++
        if (request.body.channel === "C2" || (request.body.channel === "C1" && channelAllowed)) return { ok: true }
        if (request.body.channel === "C3") return reply.code(403).send({ error: "Untrusted diagnostic with private data" })
        if (request.body.channel === "C4") return reply.code(403).send()
        if (request.body.channel === "C5") return reply.code(403).send({ message: "Choose a public channel in this workspace." })
        return reply.code(403).send({ error: "Allow this channel before joining.", extra: "Private diagnostic" })
      })
    }
    const call = toolCaller(app, config, store)
    const callReplica = toolCaller(replica.app, replica.config, store)
    const join = async (runId: string, body: Record<string, unknown>, caller = call) => {
      const { result } = await caller(runId, undefined, "moyai_api", {
        method: "POST", path: "/api/test/bots/example/slack/channels", body,
      })
      assert.ok(result)
      return result
    }

    const first = await join("run-denied", { channel: "C1", options: { a: true, b: false } })
    assert.equal(first.isError, true)
    assert.match(first.content[0].text, /^Moyai tool error: orchestration\.moyai_api\.post\.test_bots_id_slack_channels\.slack_channel_not_allowed\.403\n/)
    assert.match(first.content[0].text, /Allow this channel before joining\./)
    assert.match(first.content[0].text, /do not retry.*unchanged/i)
    assert.doesNotMatch(JSON.stringify(first), /Private diagnostic/)
    assert.equal(parseJson(first).reason, "Allow this channel before joining.")
    assert.equal(parseJson(first).actingRole, "member")

    const retry = await join("run-denied", { options: { b: false, a: true }, channel: "C1" }, callReplica)
    assert.equal(retry.isError, true)
    assert.equal(retry.content[0].text, first.content[0].text)
    assert.deepEqual(parseJson(retry), { ...parseJson(first), cached: true })
    assert.equal(requests, 1)

    assert.deepEqual(parseJson(await join("run-denied", { channel: "C2" })).body, { ok: true })
    assert.equal(parseJson(await join("run-next", { channel: "C1", options: { a: true, b: false } })).cached, undefined)
    assert.equal(requests, 3)

    const slackPath = "/api/test/bots/example/slack"
    const joinBody = { channel: "C1", options: { a: true, b: false } }
    assert.equal(parseJson((await call("run-next", undefined, "moyai_api", { method: "GET", path: slackPath })).result).status, 200)
    assert.equal(parseJson((await call("run-next", undefined, "moyai_api", {
      method: "PATCH", path: slackPath, body: { channel: "C4" },
    })).result).status, 400)
    assert.equal(parseJson(await join("run-next", joinBody, callReplica)).cached, true)
    assert.equal(requests, 3)

    assert.equal(parseJson((await call("run-next", undefined, "moyai_api", {
      method: "PATCH", path: slackPath, body: { channel: "C1" },
    })).result).status, 200)
    assert.deepEqual(parseJson(await join("run-next", joinBody, callReplica)), { status: 200, body: { ok: true } })
    assert.equal(requests, 4)

    for (const channel of ["C3", "C4"]) {
      const denied = await join("run-denied", { channel })
      assert.equal(parseJson(denied).status, 403)
      assert.equal(parseJson(denied).actingRole, "member")
      assert.doesNotMatch(JSON.stringify(denied), /Untrusted diagnostic|private data/)
    }
    const privateChannel = await join("run-denied", { channel: "C5" })
    assert.match(privateChannel.content[0].text, /\.slack_public_channel_only\.403\n/)
    assert.equal(parseJson(privateChannel).reason, "Choose a public channel in this workspace.")

    const admin = await call("run-denied", undefined, "moyai_api", { method: "GET", path: "/api/admin/workload-identity" })
    assert.match(admin.result?.content[0].text ?? "", /\.role_permission_missing\.403\n/)
    assert.match(admin.result?.content[0].text ?? "", /Your role does not include configuring workload identity\./)
    assert.equal(parseJson(admin.result).actingRole, "member")
  })

  it("names the rejected schedule field and tells the caller not to retry unchanged", async t => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const session = await orchestrator.createSession({ userId: "alice" })
    await activeRun(store, session.id, "run-schedule-invalid")
    const call = toolCaller(app, config, store)
    for (const [schedule, field] of [
      [{ cron: "0 9 * * *", timezone: "Not/A_Zone" }, "timezone"],
      [{ cron: "bad cron", timezone: "UTC" }, "cron"],
      [{ cron: "99 9 * * *", timezone: "UTC" }, "cron"],
      [{ delaySeconds: 60, timezone: "UTC" }, "timezone"],
      [{ at: "2099-01-01T00:00:00Z", timezone: "UTC" }, "timezone"],
      [{ at: "2020-01-01T00:00:00Z" }, "at"],
      [{ delaySeconds: Number.MAX_SAFE_INTEGER }, "delaySeconds"],
      [{}, "schedule"],
      [{ cron: "0 9 * * *", delaySeconds: 60 }, "schedule"],
    ] as const) {
      await t.test(`${field}: ${JSON.stringify(schedule)}`, async () => {
        const { result } = await call("run-schedule-invalid", undefined, "schedule_task", { prompt: "Check in", ...schedule })
        assert.equal(result?.isError, true)
        const payload = parseJson(result)
        assert.match(result.content[0].text, /^Moyai tool error: orchestration\.invalid_schedule\n/)
        assert.ok(result.content[0].text.includes(payload.error))
        assert.equal(payload.field, field)
        assert.equal(payload.retryable, false)
        assert.match(payload.message, /do not retry the unchanged call/i)
      })
    }
  })

  it("distinguishes invalid metric input from storage failures", async t => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Metric bot" } })).json().bot
    const session = await orchestrator.createSession({ userId: bot.ownerId, botId: bot.id, isBotChat: true })
    await activeRun(store, session.id, "run-metric")
    const call = toolCaller(app, config, store)
    const invoke = async (tool: string, input: Record<string, unknown>) => {
      const { result } = await call("run-metric", undefined, tool, input)
      assert.ok(result)
      return result
    }
    const setup = { statement: "Track progress", metric: { id: "level", name: "remaining work", kind: "level", howComputed: "Open items" } }
    const outcome = parseJson(await invoke("set_outcome", setup))
    assert.equal(outcome.ok, true)
    for (const [input, field] of [
      [{ key: "" }, "key"],
      [{ key: "example", amount: 0 }, "amount"],
      [{ key: "example", id: "unknown" }, "id"],
      [{ key: "example", id: "" }, "id"],
      [{ key: "example", id: "level" }, "id"],
      [{ key: "example" }, "id"],
    ] as const) {
      await t.test(`invalid count: ${JSON.stringify(input)}`, async () => {
        const result = await invoke("count_metric", input)
        assert.equal(result.isError, true)
        assert.match(result.content[0].text, /^Moyai tool error: orchestration\.invalid_input\n/)
        const payload = parseJson(result)
        assert.equal(payload.field, field)
        assert.equal(payload.retryable, false)
        assert.match(payload.message, /do not retry the unchanged call/i)
      })
    }
    await t.test("invalid set_outcome names the rejected field", async () => {
      const result = await invoke("set_outcome", { ...setup, timezone: "Not/A_Zone" })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /^Moyai tool error: orchestration\.invalid_input\n/)
      const payload = parseJson(result)
      assert.equal(payload.field, "timezone")
      assert.equal(payload.retryable, false)
      assert.match(payload.message, /do not retry the unchanged call/i)
    })
    assert.equal(parseJson(await invoke("set_outcome", { ...setup, metric: {
      ...setup.metric, id: "done", kind: "count",
    } })).ok, true)
    assert.equal(parseJson(await invoke("count_metric", { key: "worked", id: "done" })).counted, true)
    t.mock.method(outcomeStore(store), "updateOutcomeData", async () => { throw new Error("Storage unavailable") })
    const failed = await invoke("count_metric", { key: "example", id: "done" })
    assert.equal(failed.isError, true)
    assert.match(failed.content[0].text, /^Moyai tool error: orchestration\.operation_failed\n/)
  })

  it("classifies rejected outcome reads on the server span without exposing target existence", async t => {
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => {
      await provider.shutdown()
      trace.disable()
      context.disable()
    })
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const session = await orchestrator.createSession({ userId: "alice", automationId: "standalone-automation" })
    assert.equal(session.botId, null)
    await store.updateSession(session.id, { taskKey: "op-run-outcome-state" })
    await activeRun(store, session.id, "run-outcome-state", "automation")
    await store.appendEvent(session.id, "run-outcome-state", "user_message", { text: "Check in", background: true })
    const call = toolCaller(app, config, store)
    const log = t.mock.method(console, "info", () => {})
    const now = new Date().toISOString()
    const own = {
      id: "own-outcome", ownerId: "alice", botId: "example-bot", statement: "Follow up",
      state: "active" as const, automationId: null, cronExpression: "0 0 * * *", timezone: "UTC", createdAt: now, updatedAt: now,
    }
    const hiddenBot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Hidden bot", incognito: true } })).json().bot
    await outcomeStore(store).upsertOutcome(own)
    await outcomeStore(store).upsertOutcome({ ...own, id: "foreign-outcome", ownerId: "bob" })
    await outcomeStore(store).upsertOutcome({ ...own, id: "hidden-outcome", botId: hiddenBot.id })

    for (const tool of ["outcome_state", "read_feed"]) {
      await t.test(tool, async () => {
        const read = async (outcomeId?: string) => {
          exporter.reset()
          log.mock.resetCalls()
          const response = await call("run-outcome-state", undefined, tool, outcomeId ? { outcomeId } : {})
          assert.equal(response.statusCode, 200)
          const span = exporter.getFinishedSpans().find(s => s.name === "POST /api/internal/orchestration/:runId")
          assert.ok(span)
          return { ...response, attributes: span.attributes, logs: log.mock.calls.map(call => JSON.parse(String(call.arguments[0]))) }
        }
        const assertCause = (response: Awaited<ReturnType<typeof read>>, failure: string) => {
          assert.equal(response.attributes["moyai.tool.name"], tool)
          assert.equal(response.attributes["moyai.tool.error.type"], failure)
          assert.deepEqual(response.logs, [{ message: "Orchestration outcome rejected", runId: "run-outcome-state", tool, failure }])
        }
        const success = await read(own.id)
        if (tool === "outcome_state") assert.equal(parseJson(success.result).outcome.id, own.id)
        else assert.deepEqual(parseJson(success.result), { posts: [] })
        const noSession = await read()
        assert.equal(noSession.result?.isError, true)
        assert.match(noSession.result.content[0].text, /^Moyai tool error: orchestration\.not_found_or_inaccessible\n/)
        const absent = parseJson(noSession.result)
        assert.match(absent.error, /This session isn't working on an outcome/)
        assert.match(absent.message, /do not retry without outcomeId.*Pass outcomeId.*list_outcomes/i)
        assert.equal(absent.retryable, false)
        assertCause(noSession, "orchestration.no_session_outcome")

        const missing = await read("missing-outcome")
        const foreign = await read("foreign-outcome")
        const hidden = await read("hidden-outcome")
        assert.equal(foreign.body, missing.body)
        assert.equal(hidden.body, missing.body)
        assert.equal(missing.result?.isError, true)
        assert.match(missing.result.content[0].text, /^Moyai tool error: orchestration\.not_found_or_inaccessible\n/)
        assert.deepEqual(parseJson(missing.result), {
          error: "Outcome not found.",
          message: "Do not retry this outcomeId. Call list_outcomes to find an outcome in your scope.",
          retryable: false,
        })
        assertCause(missing, "orchestration.target_not_found")
        assertCause(foreign, "orchestration.target_access_denied")
        assertCause(hidden, "orchestration.target_access_denied")

        const lookup = t.mock.method(outcomeStore(store), "getOutcome", async () => { throw new Error("Private lookup diagnostic") })
        try {
          const failed = await read("missing-outcome")
          assert.equal(failed.result?.isError, true)
          assert.match(failed.result.content[0].text, /^Moyai tool error: orchestration\.operation_failed\n/)
          const failure = parseJson(failed.result)
          assert.equal(failure.retryable, true)
          assert.equal(failure.message, "Could not check which outcome to read due to a temporary lookup error. Retry shortly.")
          assert.doesNotMatch(failed.body, /Private lookup diagnostic/)
          assertCause(failed, "orchestration.target_lookup_failed")
        } finally { lookup.mock.restore() }
      })
    }
  })

  it("classifies missing, inaccessible and failed outcome feed reads", async (t) => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const alice = await orchestrator.createSession({ userId: "alice", title: "Alice chat" })
    await activeRun(store, alice.id, "run-feed")
    const call = toolCaller(app, config, store)
    const now = new Date().toISOString()
    const outcome = {
      id: "alice-outcome", ownerId: "alice", botId: "example-bot", statement: "Follow up",
      state: "active" as const, automationId: null, cronExpression: "0 0 * * *", timezone: "UTC", createdAt: now, updatedAt: now,
    }
    await outcomeStore(store).upsertOutcome(outcome)
    await outcomeStore(store).upsertOutcome({ ...outcome, id: "bob-outcome", ownerId: "bob" })

    const read = async (outcomeId?: string) => {
      const { result } = await call("run-feed", undefined, "read_feed", outcomeId ? { outcomeId } : {})
      assert.ok(result)
      return result
    }
    assert.deepEqual(parseJson(await read(outcome.id)), { posts: [] })
    for (const id of [undefined, "missing-outcome", "bob-outcome"]) {
      const result = await read(id)
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /^Moyai tool error: orchestration\.not_found_or_inaccessible\n/)
    }
    outcomeStore(store).listOutcomePosts = async () => { throw new Error("Private diagnostic") }
    const failed = await read(outcome.id)
    assert.equal(failed.isError, true)
    assert.match(failed.content[0].text, /^Moyai tool error: orchestration\.operation_failed\n/)
    assert.doesNotMatch(JSON.stringify(failed), /Private diagnostic/)
    outcomeStore(store).getOutcome = async () => { throw new Error("Private lookup diagnostic") }
    assert.match((await read(outcome.id)).content[0].text, /^Moyai tool error: orchestration\.operation_failed\n/)
  })

  it("lets the owner's own turn call the web API as the owner, and nobody else", async (t) => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const alice = await orchestrator.createSession({ userId: "alice", title: "Alice chat" })
    await activeRun(store, alice.id, "run-alice")
    await store.appendEvent(alice.id, "run-alice", "user_message", { text: "make a bot" })
    const call = toolCaller(app, config, store)

    const routes = parseJson((await call("run-alice", undefined, "moyai_api_routes")).result).routes as string[]
    assert.ok(routes.some(route => route.includes("POST") && route.endsWith(" /api/bots")))
    assert.ok(!routes.some(route => route.includes("/api/internal") || route.includes("/decide")))

    const created = parseJson((await call("run-alice", undefined, "moyai_api", {
      method: "POST", path: "/api/bots",
      body: { name: "stampbot", description: "Approves low risk PRs", systemPrompt: "Approve low risk PRs.", modelId: "example", harnessId: "claude-code" },
    })).result)
    assert.equal(created.status, 201)
    assert.equal(created.body.bot.ownerId, "alice")
    assert.equal((await botStore(store).getBot(created.body.bot.id))?.name, "stampbot")
    const mine = parseJson((await call("run-alice", undefined, "moyai_api", { method: "GET", path: "/api/bots?scope=mine" })).result)
    assert.deepEqual(mine.body.bots.map((bot: { name: string }) => bot.name), ["stampbot"])

    const invalid = (await call("run-alice", undefined, "moyai_api", { method: "POST", path: "/api/bots", body: {} })).result
    assert.equal(invalid?.isError, true)
    assert.match(invalid.content[0].text, /^Moyai tool error: orchestration\.moyai_api\.post\.bots\.400\n/)
    assert.equal(parseJson(invalid).route, "/api/bots")
    assert.equal(parseJson(invalid).status, 400)

    const missing = (await call("run-alice", undefined, "moyai_api", {
      method: "GET", path: "/api/sessions/missing-session?private=query-value",
    })).result
    assert.equal(missing?.isError, true)
    assert.match(missing.content[0].text, /^Moyai tool error: orchestration\.moyai_api\.get\.sessions_id\.session_not_found\.404\nGET \/api\/sessions\/:id returned HTTP 404\. Session not found$/)
    assert.equal(parseJson(missing).route, "/api/sessions/:id")
    assert.equal(parseJson(missing).status, 404)
    assert.doesNotMatch(JSON.stringify(missing), /missing-session|query-value/)

    const unmatched = (await call("run-alice", undefined, "moyai_api", {
      method: "GET", path: "/api/unregistered-path?private=query-value",
    })).result
    assert.equal(unmatched?.isError, true)
    assert.match(unmatched.content[0].text, /^Moyai tool error: orchestration\.moyai_api\.get\.unknown\.route_not_found\.404\n/)
    assert.match(unmatched.content[0].text, /no Moyai API route for this method and path.*moyai_api_routes/)
    assert.doesNotMatch(JSON.stringify(unmatched), /unregistered-path|query-value/)

    for (const [method, path] of [
      ["POST", "/api/internal/orchestration/run-alice"], ["POST", "/api/../api/internal/uploads"],
      ["POST", "/api/approvals/a1/decide"], ["GET", "/api/sessions/stream"], ["PUT", "/api/bots/b1/secrets"], ["PUT", "/api/bots/b1/%73ecrets"], ["PUT", "/api/bots/b1/%53ecrets"], ["POST", "/api/auth/logout"],
      ["PUT", "/api/integrations/mcps/m1/credential"], ["PUT", "/api/integrations/mcps/m1/oauth-client"], ["GET", "https://example.com/api/bots"], ["PUT", "/api/settings/gateway-key"], ["POST", "/api/management"], ["POST", "/api/integrations/gateway-providers"], ["GET", "/api/integrations/gateway-models"], ["GET", "/api/integrations/gateway-model-catalog"], ["POST", "/api/usage/page"], ["GET", "/api/x%2f..%2finternal"],
    ] as const) {
      const denied = await call("run-alice", undefined, "moyai_api", { method, path })
      assert.equal(denied.result?.isError, true, path)
      assert.match(parseJson(denied.result).error, /isn't available|must/, path)
    }

    const child = await orchestrator.createSession({ userId: "alice", parentSessionId: alice.id })
    await activeRun(store, child.id, "run-child")
    await store.appendEvent(child.id, "run-child", "user_message", { text: "make a bot" })
    const background = await orchestrator.createSession({ userId: "alice", title: "Background" })
    await activeRun(store, background.id, "run-bg")
    await store.appendEvent(background.id, "run-bg", "user_message", { text: "make a bot", background: true })
    for (const runId of ["run-child", "run-bg"]) {
      const result = await call(runId, undefined, "moyai_api", { method: "GET", path: "/api/bots" })
      assert.ok(!result.result || result.result.isError, runId)
    }
  })

  it("keeps the automation write tools on the owner's scheduled wake of a personal session", async (t) => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    const pending = new Map<string, () => void>()
    t.after(async () => {
      for (const finish of pending.values()) finish()
      await close()
    })
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (!String(url).endsWith("/turns")) return Response.json({ ok: true })
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      await new Promise<void>(resolve => pending.set(turn.runId, resolve))
      return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
    })
    const wait = async (condition: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 400; i++) {
        if (await condition()) return
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.fail("Expected turn did not arrive")
    }
    const call = toolCaller(app, config, store)
    const tools = toolLister(app, config, store)
    const userId = "alice"
    const session = await orchestrator.createSession({ userId, title: "Alice chat" })
    const { run } = await orchestrator.startTurn({ userId, sessionId: session.id, interactive: true, prompt: "Set up a digest",
      initiator: { source: "web", userId } })
    await wait(() => pending.has(run.id))
    const created = parseJson((await call(run.id, undefined, "create_automation", {
      name: "Digest", prompt: "Summarize open PRs", cronExpression: "0 9 * * 1-5", timezone: "UTC",
    })).result)
    const wake = await orchestrator.wakes.schedule(
      (await store.getSession(session.id))!, (await store.getRun(run.id))!, "Fix the automation prompt with update_automation", { delaySeconds: 60 })
    pending.get(run.id)!()
    await wait(async () => !!(await store.getRun(run.id))?.finishedAt)
    await orchestrator.wakes.tick(new Date(wake.dueAt!))
    await wait(() => pending.size === 2)
    const wakeRunId = [...pending.keys()][1]

    // The wake is a background turn that carries the owner's interactive grant,
    // and its prompt tells the model it keeps the scheduling conversation's access.
    const start = await store.turnStart(session.id, wakeRunId)
    assert.equal(start?.background, true)
    assert.equal(start?.interactive, true)
    const prompt = (await store.getRun(wakeRunId))!.prompt
    assert.ok(prompt.includes("keeps the access of the conversation that scheduled it"))

    const listed = await tools(wakeRunId)
    for (const name of ["list_automations", "create_automation", "update_automation", "delete_automation", "run_automation"]) {
      assert.ok(listed.includes(name), name)
    }
    const updated = parseJson((await call(wakeRunId, undefined, "update_automation", {
      id: created.automation.id, prompt: "Summarize open PRs and failing checks",
    })).result)
    assert.equal(updated.automation.prompt, "Summarize open PRs and failing checks")

    // The rest of the owner's live-turn surface stays off the wake, and a call
    // to it is answered as unavailable instead of as a schema rejection.
    assert.ok(!listed.includes("moyai_api") && !listed.includes("moyai_api_routes"))
    assert.ok(prompt.includes("moyai_api and moyai_api_routes are not available on a wake"))
    const unavailable = (await call(wakeRunId, undefined, "moyai_api_routes")).result
    assert.equal(unavailable?.isError, true)
    assert.match(unavailable.content[0].text, /^Moyai tool error: mcp\.tool_unavailable\nmoyai_api_routes is unavailable in this turn\./)
    assert.match(unavailable.content[0].text, /not registered.*Available tools on this server:.*list_automations/s)
    // It can read the automations it may edit, but not the owner's other sessions' saved wakes.
    const wakeList = parseJson((await call(wakeRunId, undefined, "list_automations")).result)
    assert.equal(wakeList.automations[0].prompt, "Summarize open PRs and failing checks")
    assert.equal(wakeList.sessionWakes, undefined)

    const deleted = parseJson((await call(wakeRunId, undefined, "delete_automation", { id: created.automation.id })).result)
    assert.equal(deleted.deleted, true)
  })

  it("answers automation write calls as unavailable on every other background turn", async (t) => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)
    const tools = toolLister(app, config, store)
    const owner = await orchestrator.createSession({ userId: "alice", title: "Alice chat" })
    await activeRun(store, owner.id, "run-alice")
    await store.appendEvent(owner.id, "run-alice", "user_message", { text: "create" })
    const created = parseJson((await call("run-alice", undefined, "create_automation", {
      name: "Digest", prompt: "Summarize open PRs", cronExpression: "0 9 * * 1-5", timezone: "UTC",
    })).result)

    // Each turn below is staged as background with the interactive mark an
    // owner-authorized wake records, except the first two, which never had it.
    const wakeEvent = { text: "scheduled check", background: true, interactive: true }
    const slack = { kind: "slack", senderId: "U2", linkId: "link-1" }
    const stage = async (runId: string, patch: Record<string, unknown>, event: Record<string, unknown>) => {
      const session = await orchestrator.createSession({ userId: "alice", title: runId,
        ...(patch.parentSessionId ? { parentSessionId: owner.id } : {}), ...(patch.botId ? { botId: "bot-enabled" } : {}) })
      const { parentSessionId: _parent, botId: _bot, ...rest } = patch
      if (Object.keys(rest).length) await store.updateSession(session.id, rest)
      await activeRun(store, session.id, runId)
      await store.appendEvent(session.id, runId, "user_message", event)
    }
    await stage("run-background", {}, { text: "delegated result", background: true })
    await stage("run-watch", {}, { text: "GitHub event", background: true, interactive: false })
    await stage("run-bot-wake", { botId: true }, wakeEvent)
    await stage("run-bot-chat-wake", { isBotChat: true }, wakeEvent)
    await stage("run-child-wake", { parentSessionId: true }, wakeEvent)
    await stage("run-task-wake", { taskKey: "task-wake" }, wakeEvent)
    await stage("run-automation-wake", { automationId: created.automation.id }, wakeEvent)
    await stage("run-origin-wake", {}, { ...wakeEvent, taskOrigin: { parentRunId: "run-alice" } })
    await stage("run-participant-wake", {}, { ...wakeEvent, source: { ...slack, ownerId: "U1" } })
    await stage("run-steered-wake", {}, { ...wakeEvent, source: slack })
    await store.updateGatewayGrant("slack:turn:run-steered-wake:participant:1", async () => "test-marker")

    for (const runId of [
      "run-background", "run-watch", "run-bot-wake", "run-bot-chat-wake", "run-child-wake", "run-task-wake",
      "run-automation-wake", "run-origin-wake", "run-participant-wake", "run-steered-wake",
    ]) {
      const listed = await tools(runId)
      assert.ok(listed.includes("list_automations"), runId)
      for (const name of ["create_automation", "update_automation", "delete_automation", "run_automation"]) {
        assert.ok(!listed.includes(name), `${runId} ${name}`)
      }
      for (const [name, args] of [
        ["update_automation", { id: created.automation.id, enabled: false }],
        ["delete_automation", { id: created.automation.id }],
      ] as const) {
        const result = (await call(runId, undefined, name, args)).result
        assert.equal(result?.isError, true, `${runId} ${name}`)
        assert.equal(result.content[0].text.split("\n")[0], "Moyai tool error: mcp.tool_unavailable", `${runId} ${name}`)
        assert.ok(result.content[0].text.includes(`${name} is unavailable in this turn.`), `${runId} ${name}`)
      }
    }
    assert.equal((await store.getAutomation(created.automation.id))?.enabled, true)

    // A schema rejection of a registered tool keeps the SDK's own error.
    const invalid = await app.inject({
      method: "POST", url: "/api/internal/orchestration/run-alice",
      headers: {
        authorization: `Bearer ${internalMcpAccess(config, "orchestration", {
          runId: "run-alice", sessionId: owner.id, userId: "alice", sandboxId: `sbx-${owner.id}`, writerEpoch: 1,
        }).token}`,
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "update_automation", arguments: {} } },
    })
    const body = JSON.parse(invalid.body)
    assert.match(JSON.stringify(body), /Invalid arguments for tool update_automation/)
    assert.doesNotMatch(JSON.stringify(body), /tool_unavailable/)
  })

  function mockCallerGateway(t: import("node:test").TestContext, { credentials }: Awaited<ReturnType<typeof fixture>>["orchestrator"]) {
    const original = credentials.gateway.forTurn.bind(credentials.gateway)
    t.mock.method(credentials.gateway, "forTurn", async (...args: Parameters<typeof original>) => ({
      ...await original(...args), gatewayMcpToken: "test-grant", gatewayRevision: "caller-revision",
    }))
    t.mock.method(credentials.gateway, "delegationRequest", (userId: string, revision: string) => {
      assert.equal(userId, "user-dev")
      assert.equal(revision, "caller-revision")
      return (path: string, init: RequestInit) => fetch(`https://litellm.example.test${path}`, {
        ...init, headers: { ...init.headers, authorization: "Bearer sk-caller" },
      })
    })
  }

  it("shows a run whose work someone else wrote only its own bot", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev")
    t.after(close)
    const now = new Date().toISOString()
    for (const id of ["lent", "other"]) await botStore(store).upsertBot(BotSchema.parse({ id, name: id, ownerId: "alex", createdAt: now, updatedAt: now }))
    const automation = AutomationSchema.parse({ id: "auto-lent", name: "Lent work", ownerId: "alex", botId: "lent", triggerType: "cron", cronExpression: "0 9 * * *", prompt: "work", createdAt: now, updatedAt: now })
    await store.upsertAutomation(automation)
    await store.upsertAutomation({ ...automation, id: "auto-private", name: "Private work", botId: null })
    for (const botId of ["lent", "other"]) await outcomeStore(store).upsertOutcome({ id: `outcome-${botId}`, botId, ownerId: "alex", statement: `About ${botId}`, state: "active", automationId: null, cronExpression: "0 0 * * *", timezone: "UTC", createdAt: now, updatedAt: now })
    const base = await orchestrator.createSession({ userId: "alex", title: "Run", botId: "lent" })
    const session = await store.createSession({ ...base, id: "sess-lent-run", automationId: automation.id, taskKey: "op-run-lent" })
    await activeRun(store, session.id, "run-lent", "automation")
    await store.appendEvent(session.id, "run-lent", "user_message", { text: "work", background: true, othersWork: true })
    const own = await store.createSession({ ...base, id: "sess-own-run", automationId: automation.id, taskKey: "op-run-own" })
    await activeRun(store, own.id, "run-own", "automation")
    await store.appendEvent(own.id, "run-own", "user_message", { text: "work", background: true })
    const call = toolCaller(app, config, store)
    const seen = async (id: string) => ({
      bots: parseJson((await call(id, undefined, "list_bots")).result).bots.map((bot: { id: string }) => bot.id).sort(),
      automations: parseJson((await call(id, undefined, "list_automations")).result).automations.map((auto: { id: string }) => auto.id).sort(),
      outcomes: parseJson((await call(id, undefined, "list_outcomes")).result).outcomes.map((outcome: { id: string }) => outcome.id).sort(),
      other: (await call(id, undefined, "outcome_state", { outcomeId: "outcome-other" })).result?.isError === true,
    })
    assert.deepEqual(await seen("run-own"), { bots: ["lent", "other"], automations: ["auto-lent", "auto-private"], outcomes: ["outcome-lent", "outcome-other"], other: false })
    assert.deepEqual(await seen("run-lent"), { bots: ["lent"], automations: ["auto-lent"], outcomes: ["outcome-lent"], other: true })
    const delegated = (await call("run-lent", undefined, "delegate_to_bot", { botId: "other", prompt: "Use what you have" })).result
    assert.equal(delegated?.isError, true)
    assert.match(delegated.content.at(-1)!.text, /cannot delegate to another bot/)
    assert.equal((await store.listSessions("alex")).some(item => item.botId === "other"), false)
    // Archiving the bot leaves the run going, with no more in sight than before.
    await botStore(store).upsertBot({ ...(await botStore(store).getBot("lent"))!, enabled: false })
    assert.deepEqual(await seen("run-lent"), { bots: [], automations: ["auto-lent"], outcomes: ["outcome-lent"], other: true })
  })

  it("lists and calls an external agent with the live turn grant, without creating a local child", async t => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const session = (await app.inject({ method: "POST", url: "/api/sessions", payload: { title: "Agent test" } })).json().session
    await activeRun(store, session.id, "run-agent")
    const run = (await store.getRun("run-agent"))!
    const { token } = internalMcpAccess(config, "orchestration", { sessionId: session.id, runId: run.id,
      userId: session.userId, sandboxId: run.sandboxId, writerEpoch: run.writerEpoch, revision: "caller-revision" })
    const call = toolCaller(app, config, store)
    const messages: string[] = []
    let discoveryFailed = false
    t.mock.method(orchestrator.credentials.gateway, "delegationRequest", (userId: string, revision: string) => {
      assert.equal(userId, session.userId)
      assert.equal(revision, "caller-revision")
      return async (path: string, init: RequestInit) => {
        if (discoveryFailed) throw new Error("discovery unavailable")
        if (path === "/v1/agents") return Response.json([{ agent_id: "external", agent_name: "Reviewer" }])
        assert.equal(path, "/a2a/external")
        messages.push(JSON.parse(String(init.body)).params.message.messageId)
        if (messages.length === 1) throw new Error("Lost reply")
        return Response.json({ result: { parts: [{ text: "Done" }] } })
      }
    })
    const listed = parseJson((await call(run.id, token, "list_bots")).result)
    assert.equal(listed.bots[0].id, "gateway:external")
    const args = { botId: "gateway:external", prompt: "Review this" }
    discoveryFailed = true
    const unsent = parseJson((await call(run.id, token, "delegate_to_bot", args)).result)
    assert.match(unsent.error, /No task was sent/)
    assert.equal(unsent.operationKey, undefined)
    discoveryFailed = false
    const failure = parseJson((await call(run.id, token, "delegate_to_bot", args)).result)
    assert.match(failure.error, /may already have started/)
    assert.ok(failure.operationKey)
    const retry = { ...args, operationKey: failure.operationKey }
    assert.equal(parseJson((await call(run.id, token, "delegate_to_bot", retry)).result).text, "Done")
    assert.equal((await call(run.id, undefined, "delegate_to_bot", args)).result?.isError, true)
    assert.deepEqual(messages, Array(2).fill(`${run.id}:${failure.operationKey}`))
    assert.equal((await store.listSessions(session.userId)).length, 1)
  })

  it("routes bot-to-bot delegation through a configured A2A gateway and reports the result back", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    t.after(close)
    mockCallerGateway(t, orchestrator)
    let callerToken: string | undefined
    const userId = "user-dev"
    const saved = await app.inject({ method: "PUT", url: "/api/admin/settings/a2a-gateway", payload: {
      enabled: true,
    } })
    assert.equal(saved.statusCode, 200)
    assert.equal(saved.json().enabled, true)

    const lead = (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name: "Lead", systemPrompt: "Coordinate the team.", harnessId: "codex", maxChildSessions: 2,
    } })).json().bot
    const worker = (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name: "Worker", systemPrompt: "Do the assigned task.", harnessId: "codex", maxChildSessions: 2,
    } })).json().bot
    const parent = (await app.inject({ method: "POST", url: `/api/bots/${lead.id}/chat` })).json().session

    const turns: RunnerTurnRequest[] = []
    const pending = new Map<string, () => void>()
    t.after(() => { for (const finish of pending.values()) finish() })
    const gatewayCalls: Array<{ url: string; authorization?: string; body: Record<string, unknown> }> = []
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const target = String(url)
      if (target.startsWith("https://litellm.example.test/a2a/")) {
        // Stand-in for LiteLLM: authenticate with the gateway key, then forward
        // the JSON-RPC request unchanged to Moyai's inbound A2A route.
        const headers = init.headers as Record<string, string>
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        gatewayCalls.push({ url: target, authorization: headers.authorization, body })
        const botId = target.slice(target.lastIndexOf("/moyai-") + "/moyai-".length)
        const forwarded = await app.inject({ method: "POST", url: `/a2a/bots/${botId}`, payload: body })
        return new Response(forwarded.body, { status: forwarded.statusCode, headers: { "content-type": "application/json" } })
      }
      if (target.endsWith("/steer")) return Response.json({ outcome: "injected" })
      if (!target.endsWith("/turns")) return Response.json({ ok: true })
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      turns.push(turn)
      callerToken ??= turn.orchestration?.token
      await new Promise<void>(resolve => pending.set(turn.runId, resolve))
      return new Response(JSON.stringify({ type: "complete", text: "Task finished." }) + "\n")
    })
    const wait = async (condition: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 250; i++) {
        if (await condition()) return
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.fail("Expected turn did not arrive")
    }

    const { run } = await orchestrator.startTurn({ userId, sessionId: parent.id, interactive: true,
      prompt: "Assign the rollout check", initiator: { source: "web", userId } })
    await wait(() => pending.has(run.id))
    const invoke = (name: string, args: Record<string, unknown>) => toolCaller(app, config, store)(run.id, callerToken, name, args)

    const delegatedCall = await invoke("delegate_to_bot", { botId: worker.id, prompt: "Check the rollout", operationKey: "assign-1" })
    assert.ok(!delegatedCall.result?.isError)
    const delegatedResult = parseJson(delegatedCall.result)
    assert.equal(delegatedResult.via, "a2a-gateway")
    assert.ok(delegatedResult.sessionId)
    assert.equal(gatewayCalls.length, 1)
    assert.equal(gatewayCalls[0].url, `https://litellm.example.test/a2a/moyai-${worker.id}`)
    assert.equal(gatewayCalls[0].authorization, "Bearer sk-caller")
    const sentMessage = (gatewayCalls[0].body.params as { message: Record<string, unknown> }).message
    assert.ok((sentMessage.metadata as Record<string, unknown>).moyaiDelegation)

    // The loopback created a real child task linked to the delegating turn.
    const child = await store.getSession(delegatedResult.sessionId as string)
    assert.equal(child?.botId, worker.id)
    assert.equal(child?.parentSessionId, parent.id)
    assert.equal(child?.userId, userId)

    // Retrying with the same operationKey deduplicates to the same task.
    const retried = parseJson((await invoke("delegate_to_bot", { botId: worker.id, prompt: "Check the rollout", operationKey: "assign-1" })).result)
    assert.equal(retried.sessionId, delegatedResult.sessionId)
    assert.equal(gatewayCalls.length, 2)

    // The gateway-routed task runs unprivileged: no owner-checked delegation initiator.
    await wait(() => turns.length === 2)
    const childRun = await store.getRun(turns[1].runId)
    assert.equal(turns[1].sessionId, child?.id)
    assert.equal(childRun?.initiatorSource, "system")
    assert.ok(turns[1].prompt.includes("Do the assigned task."))

    // Finishing the child reports its result back to the delegating session.
    pending.get(run.id)!()
    await wait(async () => !!(await store.getRun(run.id))?.finishedAt)
    pending.get(turns[1].runId)!()
    await wait(async () => (await store.listEvents(parent.id)).some(event => event.kind === "task_result"))
    await wait(() => turns.length === 3)
    assert.equal(turns[2].sessionId, parent.id)
    assert.ok(turns[2].prompt.includes("Task finished."))
    pending.get(turns[2].runId)!()
    await wait(async () => !!(await store.getRun(turns[2].runId))?.finishedAt)
  })

  it("refuses bot-to-bot delegation instead of bypassing the gateway when its settings cannot be read", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    t.after(close)
    const userId = "user-dev"
    await app.inject({ method: "PUT", url: "/api/admin/settings/a2a-gateway", payload: { enabled: true } })
    const lead = (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name: "Lead", systemPrompt: "Coordinate the team.", harnessId: "codex", maxChildSessions: 2,
    } })).json().bot
    const worker = (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name: "Worker", systemPrompt: "Do the assigned task.", harnessId: "codex", maxChildSessions: 2,
    } })).json().bot
    const parent = (await app.inject({ method: "POST", url: `/api/bots/${lead.id}/chat` })).json().session
    const pending = new Map<string, () => void>()
    t.after(() => { for (const finish of pending.values()) finish() })
    let gatewayHits = 0
    let turnCount = 0
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const target = String(url)
      if (target.startsWith("https://litellm.example.test/")) { gatewayHits++; return Response.json({}) }
      if (target.endsWith("/steer")) return Response.json({ outcome: "injected" })
      if (!target.endsWith("/turns")) return Response.json({ ok: true })
      turnCount++
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      await new Promise<void>(resolve => pending.set(turn.runId, resolve))
      return new Response(JSON.stringify({ type: "complete", text: "Done." }) + "\n")
    })
    const { run } = await orchestrator.startTurn({ userId, sessionId: parent.id, interactive: true,
      prompt: "Assign", initiator: { source: "web", userId } })
    for (let i = 0; i < 250 && !pending.has(run.id); i++) await new Promise(resolve => setTimeout(resolve, 5))

    const getSetting = store.getSetting.bind(store)
    t.mock.method(store, "getSetting", async (key: string) => {
      if (key === "a2a_gateway_options") throw new Error("database unavailable")
      return getSetting(key)
    })
    const call = await toolCaller(app, config, store)(run.id, undefined, "delegate_to_bot",
      { botId: worker.id, prompt: "Check it", operationKey: "closed-1" })
    assert.match(JSON.stringify(call.result), /A2A gateway settings could not be read\. Try again/)
    assert.equal(parseJson(call.result).sessionId, undefined)
    assert.equal(gatewayHits, 0)
    assert.equal(turnCount, 1)
    assert.equal((await store.listSessions(userId)).filter(session => session.botId === worker.id).length, 0)

    // A turn with no personal grant cannot borrow the deployment credential.
    t.mock.method(store, "getSetting", getSetting)
    const missingGrant = await toolCaller(app, config, store)(run.id, undefined, "delegate_to_bot",
      { botId: worker.id, prompt: "Check it", operationKey: "closed-2" })
    assert.match(JSON.stringify(missingGrant.result), /no personal gateway access/)
    assert.equal(gatewayHits, 0)
    assert.equal(turnCount, 1)
  })

  it("keeps the owner's non-bot delegation in-process when an A2A gateway is configured", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    t.after(close)
    const userId = "user-dev"
    await app.inject({ method: "PUT", url: "/api/admin/settings/a2a-gateway", payload: { enabled: true } })
    const worker = (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name: "Worker", systemPrompt: "Do the assigned task.", harnessId: "codex", maxChildSessions: 2,
    } })).json().bot
    const session = (await app.inject({ method: "POST", url: "/api/sessions", payload: { title: "Plain" } })).json().session
    const pending = new Map<string, () => void>()
    t.after(() => { for (const finish of pending.values()) finish() })
    let gatewayHits = 0
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const target = String(url)
      if (target.startsWith("https://litellm.example.test/")) { gatewayHits++; return Response.json({}) }
      if (target.endsWith("/steer")) return Response.json({ outcome: "injected" })
      if (!target.endsWith("/turns")) return Response.json({ ok: true })
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      await new Promise<void>(resolve => pending.set(turn.runId, resolve))
      return new Response(JSON.stringify({ type: "complete", text: "Done." }) + "\n")
    })
    const { run } = await orchestrator.startTurn({ userId, sessionId: session.id, interactive: true,
      prompt: "Delegate", initiator: { source: "web", userId } })
    for (let i = 0; i < 250 && !pending.has(run.id); i++) await new Promise(resolve => setTimeout(resolve, 5))
    const delegated = parseJson((await toolCaller(app, config, store)(run.id, undefined, "delegate_to_bot",
      { botId: worker.id, prompt: "Check it", operationKey: "inproc-1" })).result)
    assert.equal(delegated.via, undefined)
    assert.ok(delegated.runId)
    assert.equal(gatewayHits, 0)
    assert.equal((await store.getSession(delegated.sessionId))?.parentSessionId, session.id)
  })

  it("lets a run whose work someone else wrote hand a task to its own bot through an A2A gateway", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    t.after(close)
    mockCallerGateway(t, orchestrator)
    await app.inject({ method: "PUT", url: "/api/admin/settings/a2a-gateway", payload: { enabled: true } })
    const [lent, other] = await Promise.all(["Lent", "Other"].map(async name => (await app.inject({ method: "POST", url: "/api/bots",
      payload: { name, systemPrompt: "Work.", harnessId: "codex", maxChildSessions: 2 } })).json().bot))
    const now = new Date().toISOString()
    await store.createUser({ id: "user-dev", email: "dev@example.test", name: "Dev", role: "member", teamId: "team-default",
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null })
    const automation = AutomationSchema.parse({ id: "auto-lent-a2a", name: "Lent work", ownerId: "user-dev", editedBy: "ben", botId: lent.id,
      triggerType: "cron", cronExpression: "0 9 * * *", prompt: "work", createdAt: now, updatedAt: now })
    await store.upsertAutomation(automation)
    const turns: RunnerTurnRequest[] = []
    const pending = new Map<string, () => void>()
    t.after(() => { for (const finish of pending.values()) finish() })
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const target = String(url)
      if (target.startsWith("https://litellm.example.test/a2a/")) {
        const forwarded = await app.inject({ method: "POST", url: `/a2a/bots/${target.split("/moyai-")[1]}`, payload: JSON.parse(String(init.body)) })
        return new Response(forwarded.body, { status: forwarded.statusCode, headers: { "content-type": "application/json" } })
      }
      if (!target.endsWith("/turns")) return Response.json({ ok: true })
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      turns.push(turn)
      await new Promise<void>(resolve => pending.set(turn.runId, resolve))
      return new Response(JSON.stringify({ type: "complete", text: "Done." }) + "\n")
    })
    const started = (await orchestrator.startTask({ userId: "user-dev", teamId: "team-default", bot: lent, automation, prompt: "work" }))!
    for (let i = 0; i < 250 && !pending.has(started.run.id); i++) await new Promise(resolve => setTimeout(resolve, 5))
    const call = (botId: string) => toolCaller(app, config, store)(started.run.id, turns[0].orchestration?.token, "delegate_to_bot", { botId, prompt: "Help" })
    const own = (await call(lent.id)).result
    assert.ok(!own?.isError, JSON.stringify(own))
    const task = parseJson(own)
    assert.equal(task.via, "a2a-gateway")
    const child = (await store.getSession(task.sessionId))!
    assert.equal(child.botId, lent.id)
    assert.equal(await BotPolicy.beganWithOthersWork(store, child), true)
    assert.equal((await call(other.id)).result?.isError, true)
  })

  it("keeps an incognito bot's self-delegation in-process when an A2A gateway is configured", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    t.after(close)
    const userId = "user-dev"
    await app.inject({ method: "PUT", url: "/api/admin/settings/a2a-gateway", payload: { enabled: true } })
    const hidden = (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name: "Hidden", systemPrompt: "Keep notes.", harnessId: "codex", maxChildSessions: 2, incognito: true,
    } })).json().bot
    const parent = (await app.inject({ method: "POST", url: `/api/bots/${hidden.id}/chat` })).json().session
    const pending = new Map<string, () => void>()
    t.after(() => { for (const finish of pending.values()) finish() })
    let gatewayHits = 0
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const target = String(url)
      if (target.startsWith("https://litellm.example.test/")) { gatewayHits++; return Response.json({}) }
      if (target.endsWith("/steer")) return Response.json({ outcome: "injected" })
      if (!target.endsWith("/turns")) return Response.json({ ok: true })
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      await new Promise<void>(resolve => pending.set(turn.runId, resolve))
      return new Response(JSON.stringify({ type: "complete", text: "Done." }) + "\n")
    })
    const { run } = await orchestrator.startTurn({ userId, sessionId: parent.id, interactive: true,
      prompt: "Delegate", initiator: { source: "web", userId } })
    for (let i = 0; i < 250 && !pending.has(run.id); i++) await new Promise(resolve => setTimeout(resolve, 5))
    const call = await toolCaller(app, config, store)(run.id, undefined, "delegate_to_bot",
      { botId: hidden.id, prompt: "Summarise the notes", operationKey: "self-1" })
    assert.ok(!call.result?.isError)
    const delegated = parseJson(call.result)
    assert.equal(delegated.via, undefined)
    assert.ok(delegated.runId)
    assert.equal(gatewayHits, 0)
    assert.equal((await store.getSession(delegated.sessionId))?.parentSessionId, parent.id)
  })

  it("hands back a reusable operationKey when the gateway fails after forwarding the delegation", async t => {
    const { app, config, store, orchestrator, close } = await fixture("dev", ["https://runner.example.test"])
    t.after(close)
    mockCallerGateway(t, orchestrator)
    let callerToken: string | undefined
    const userId = "user-dev"
    await app.inject({ method: "PUT", url: "/api/admin/settings/a2a-gateway", payload: { enabled: true } })
    const make = async (name: string) => (await app.inject({ method: "POST", url: "/api/bots", payload: {
      name, systemPrompt: "Do the assigned task.", harnessId: "codex", maxChildSessions: 2,
    } })).json().bot
    const lead = await make("Lead")
    const worker = await make("Worker")
    const parent = (await app.inject({ method: "POST", url: `/api/bots/${lead.id}/chat` })).json().session
    const pending = new Map<string, () => void>()
    t.after(() => { for (const finish of pending.values()) finish() })
    let lose = true
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const target = String(url)
      if (target.startsWith("https://litellm.example.test/a2a/")) {
        const botId = target.slice(target.lastIndexOf("/moyai-") + "/moyai-".length)
        const forwarded = await app.inject({ method: "POST", url: `/a2a/bots/${botId}`, payload: JSON.parse(String(init.body)) })
        // The first response is lost after Moyai accepted the task.
        if (lose) { lose = false; throw new Error("socket hang up") }
        return new Response(forwarded.body, { status: forwarded.statusCode, headers: { "content-type": "application/json" } })
      }
      if (target.endsWith("/steer")) return Response.json({ outcome: "injected" })
      if (!target.endsWith("/turns")) return Response.json({ ok: true })
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      callerToken ??= turn.orchestration?.token
      await new Promise<void>(resolve => pending.set(turn.runId, resolve))
      return new Response(JSON.stringify({ type: "complete", text: "Done." }) + "\n")
    })
    const { run } = await orchestrator.startTurn({ userId, sessionId: parent.id, interactive: true,
      prompt: "Delegate", initiator: { source: "web", userId } })
    for (let i = 0; i < 250 && !pending.has(run.id); i++) await new Promise(resolve => setTimeout(resolve, 5))
    const invoke = (args: Record<string, unknown>) => toolCaller(app, config, store)(run.id, callerToken, "delegate_to_bot", args)

    const failed = await invoke({ botId: worker.id, prompt: "Check it" })
    assert.equal(failed.result?.isError, true)
    const failure = parseJson(failed.result)
    assert.match(failure.error, /could not be reached.*may still have started/)
    assert.ok(failure.operationKey)

    const retried = parseJson((await invoke({ botId: worker.id, prompt: "Check it", operationKey: failure.operationKey })).result)
    assert.equal(retried.via, "a2a-gateway")
    const children = (await store.listSessions(userId)).filter(session => session.parentSessionId === parent.id)
    assert.deepEqual(children.map(session => session.id), [retried.sessionId])
  })
})
