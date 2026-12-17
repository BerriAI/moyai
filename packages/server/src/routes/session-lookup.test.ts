import assert from "node:assert/strict"
import { describe, it } from "node:test"
import pg from "pg"
import type { RunnerTurnRequest, Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { sessionLookupAccess } from "../runtime/delegation-access.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

function fixture(mode = "dev") {
  return createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: mode, MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_AUTH_PROXY_SECRET: "test-only-session-lookup-fixture-32" }),
    sandboxes: new WarmEndpointPoolProvider([]),
  })
}

async function activeRun(store: Store, sessionId: string, id: string) {
  await store.createRun({
    id, sessionId, operationKey: `op-${id}`, status: "running", prompt: "inspect", harnessId: "claude-code",
    modelId: "example", sandboxId: null, writerEpoch: 1, traceId: null, error: null,
    startedAt: new Date().toISOString(), finishedAt: null,
  })
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> }

function toolCaller(app: { inject: (opts: object) => Promise<{ statusCode: number; body: string }> }, config: ReturnType<typeof loadConfig>) {
  return async (runId: string, token: string | undefined, name: string, args: Record<string, unknown>) => {
    const response = await app.inject({
      method: "POST", url: `/api/internal/session-lookup/${runId}`,
      headers: {
        authorization: `Bearer ${token ?? sessionLookupAccess(config, runId).token}`,
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    })
    return { statusCode: response.statusCode, result: response.statusCode === 200 ? JSON.parse(response.body).result as ToolResult : undefined }
  }
}

describe("session lookup MCP", () => {
  it("requires the active run credential without a browser session in proxy mode", async t => {
    const { app, store, orchestrator, config, close } = await fixture("proxy")
    t.after(close)
    const session = await orchestrator.createSession({ userId: "alex", title: "Notes" })
    await activeRun(store, session.id, "run-protected")
    const call = toolCaller(app, config)
    assert.equal((await app.inject({ method: "GET", url: "/api/sessions" })).statusCode, 401)
    assert.equal((await call("run-protected", "wrong", "search_sessions", {})).statusCode, 401)
    assert.equal((await call("run-protected", undefined, "search_sessions", {})).statusCode, 200)
  })

  it("scopes search and reads to the calling session's owner and requires an active interactive run", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config)

    const mine = await orchestrator.createSession({ userId: "alex", title: "Fix kubernetes deploy" })
    const other = await orchestrator.createSession({ userId: "alex", title: "Investigate flaky tests" })
    const foreign = await orchestrator.createSession({ userId: "sam", title: "Secret kubernetes work" })
    await store.appendEvent(other.id, null, "user_message", { text: "The retry loop in dispatch.ts is flaky" })
    await store.appendEvent(other.id, null, "assistant_message", { text: "Fixed by pinning the temporal timeout" })
    await store.appendEvent(foreign.id, null, "user_message", { text: "sam private message about kubernetes" })
    await activeRun(store, mine.id, "run-mine")

    // Authentication: a bad token and a token for a different run are rejected before any lookup.
    assert.equal((await call("run-mine", "wrong-token", "search_sessions", {})).statusCode, 401)
    assert.equal((await call("run-mine", sessionLookupAccess(config, "run-other").token, "search_sessions", {})).statusCode, 401)
    assert.equal((await call("run-missing", undefined, "search_sessions", {})).statusCode, 403)

    // Listing without a query returns only the owner's sessions.
    const listed = await call("run-mine", undefined, "search_sessions", {})
    assert.equal(listed.statusCode, 200)
    const sessions = JSON.parse(listed.result!.content[0].text).sessions as Array<{ id: string; title: string; current?: boolean }>
    assert.deepEqual(new Set(sessions.map(s => s.id)), new Set([mine.id, other.id]))
    assert.equal(sessions.find(s => s.id === mine.id)?.current, true)

    // Title and transcript search stay within the owner's scope.
    const byTitle = await call("run-mine", undefined, "search_sessions", { query: "kubernetes" })
    assert.deepEqual(JSON.parse(byTitle.result!.content[0].text).sessions.map((s: { id: string }) => s.id), [mine.id])
    const byContent = await call("run-mine", undefined, "search_sessions", { query: "temporal timeout" })
    const contentMatches = JSON.parse(byContent.result!.content[0].text).sessions as Array<{ id: string; match?: string }>
    assert.deepEqual(contentMatches.map(s => s.id), [other.id])
    assert.match(contentMatches[0].match ?? "", /temporal timeout/)

    // Reading returns the conversation and pages back by seq.
    const read = await call("run-mine", undefined, "read_session", { sessionId: other.id })
    const transcript = JSON.parse(read.result!.content[0].text) as { hasMore: boolean; messages: Array<{ seq: number; role: string; text: string }> }
    assert.equal(transcript.hasMore, false)
    const first = await call("run-mine", undefined, "read_session", { sessionId: other.id, limit: 1 })
    assert.equal(JSON.parse(first.result!.content[0].text).hasMore, true)
    assert.deepEqual(transcript.messages.map(m => [m.role, m.text]), [
      ["user", "The retry loop in dispatch.ts is flaky"],
      ["assistant", "Fixed by pinning the temporal timeout"],
    ])
    const paged = await call("run-mine", undefined, "read_session", { sessionId: other.id, beforeSeq: transcript.messages[1].seq })
    assert.deepEqual(JSON.parse(paged.result!.content[0].text).messages.map((m: { role: string }) => m.role), ["user"])

    // Another user's session reads as missing, exactly like a nonexistent one.
    for (const sessionId of [foreign.id, "sess-missing"]) {
      const denied = await call("run-mine", undefined, "read_session", { sessionId })
      assert.equal(denied.result!.isError, true)
      assert.match(denied.result!.content[0].text, /not found/i)
    }

    // Finished runs and bots configured by another user cannot use private lookup.
    await store.updateRun("run-mine", { status: "completed", finishedAt: new Date().toISOString() })
    assert.equal((await call("run-mine", undefined, "search_sessions", {})).statusCode, 403)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer" } })).json().bot
    const chat = await orchestrator.createSession({ userId: "alex", botId: bot.id, isBotChat: true })
    await activeRun(store, chat.id, "run-bot")
    assert.equal((await call("run-bot", undefined, "search_sessions", {})).statusCode, 403)

    const own = await orchestrator.createSession({ userId: bot.ownerId, botId: bot.id, isBotChat: true })
    await activeRun(store, own.id, "run-private")
    assert.equal((await call("run-private", undefined, "search_sessions", {})).statusCode, 200)
    assert.equal((await call("run-private", undefined, "read_session", { sessionId: chat.id })).result?.isError, true)
    await store.upsertBot({ ...bot, enabled: false })
    assert.equal((await call("run-private", undefined, "search_sessions", {})).statusCode, 403)
  })

  it("saves and corrects facts through MCP and recalls them in a new session", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config)
    const first = await orchestrator.createSession({ userId: "user-dev", teamId: "team-default" })
    await activeRun(store, first.id, "save")
    await store.appendEvent(first.id, "save", "user_message", { text: "Remember my preferences and our release day." })
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const { result } = await call("save", undefined, name, args)
      assert.ok(result && !result.isError)
      return JSON.parse(result.content[0].text)
    }
    const mine = await invoke("remember", { content: "My preferred color is cobalt" })
    assert.equal(mine.scope, "personal")
    await invoke("remember", { content: "Release day is Friday", scope: "org" })
    await invoke("update_knowledge", { id: mine.id, content: "My preferred color is teal" })
    assert.equal((await invoke("search_knowledge", { query: "teal" })).entries[0].id, mine.id)
    const settings = await app.inject("/api/settings/knowledge")
    assert.equal(settings.json().knowledge.length, 2)
    await store.updateRun("save", { status: "completed", finishedAt: new Date().toISOString() })
    assert.equal((await call("save", undefined, "remember", { content: "too late" })).statusCode, 403)

    const turns: RunnerTurnRequest[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/turns")) return new Response("{}", { status: 500 })
      turns.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
    })
    async function fresh(userId: string) {
      const session = await orchestrator.createSession({ userId, teamId: "team-default" })
      await store.updateSession(session.id, { sandboxId: session.id, sandboxEndpoint: "https://runner.example.test" })
      const { run } = await orchestrator.startTurn({ interactive: true, userId, sessionId: session.id, prompt: "What is my favorite color and when do we release?" })
      for (let i = 0; i < 200 && !(await store.getRun(run.id))?.finishedAt; i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(turns.at(-1)?.runId, run.id)
      return turns.at(-1)!.workspaceInstructions!
    }
    const owner = await fresh("user-dev")
    assert.match(owner, /teal/)
    assert.doesNotMatch(owner, /cobalt/)
    assert.match(owner, /Release day is Friday/)
    const colleague = await fresh("another-member")
    assert.match(colleague, /Release day is Friday/)
    assert.doesNotMatch(colleague, /teal/)
    const path = `/api/settings/knowledge/${mine.id}`
    assert.equal((await app.inject({ method: "PATCH", url: path, payload: { content: "My color is pearl" } })).statusCode, 200)
    assert.match(await fresh("user-dev"), /pearl/)
    assert.equal((await app.inject({ method: "DELETE", url: path })).statusCode, 200)
    assert.doesNotMatch(await fresh("user-dev"), /pearl/)
  })

  it("hands interactive turns a working lookup endpoint and withholds it from automatic turns", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config)
    const turns: RunnerTurnRequest[] = []
    const lookups: string[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/turns")) return new Response("{}", { status: 500 })
      const turn = JSON.parse(String(init?.body)) as RunnerTurnRequest
      turns.push(turn)
      if (turn.sessionLookup) {
        const searched = await call(turn.runId, turn.sessionLookup.token, "search_sessions", { query: "design" })
        assert.equal(searched.statusCode, 200)
        for (const found of JSON.parse(searched.result!.content[0].text).sessions as Array<{ id: string }>) {
          lookups.push(found.id)
        }
      }
      return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
    })

    const reference = await orchestrator.createSession({ userId: "alex", title: "Checkpoint design notes" })
    const session = await orchestrator.createSession({ userId: "alex", title: "Current work" })
    await store.updateSession(session.id, { sandboxId: "sandbox", sandboxEndpoint: "https://runner.example.test" })
    const { run } = await orchestrator.startTurn({ interactive: true, userId: "alex", sessionId: session.id, prompt: "Find my checkpoint session" })
    for (let attempt = 0; attempt < 200 && !(await store.getRun(run.id))?.finishedAt; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.ok((await store.getRun(run.id))?.finishedAt)
    assert.equal(turns.at(-1)?.sessionLookup?.url.endsWith(`/api/internal/session-lookup/${run.id}`), true)
    assert.deepEqual(lookups, [reference.id])

    // A non-interactive turn gets no lookup endpoint, and its token would be refused anyway.
    const { run: background } = await orchestrator.startTurn({ userId: "alex", sessionId: session.id, prompt: "automated follow-up" })
    for (let attempt = 0; attempt < 200 && !(await store.getRun(background.id))?.finishedAt; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(turns.at(-1)?.sessionLookup, undefined)
  })
})

for (const mode of ["memory", "postgres"] as const) {
  it(`searches titles and transcripts case-insensitively in ${mode}`, { skip: mode === "postgres" && !databaseUrl }, async t => {
    const pool = mode === "memory" ? undefined : new pg.Pool({ connectionString: databaseUrl! })
    const store: Store = pool ? new PostgresStore(pool) : new MemoryStore()
    await store.init()
    const created: string[] = []
    t.after(async () => {
      for (const id of created) await store.deleteSession(id)
      await store.close()
    })
    const base = {
      teamId: null, folderId: null, parentSessionId: null, linkedFromSessionId: null, botId: null,
      harnessId: "claude-code", blueprintId: "portable-default", modelId: "example", runtimeProfile: "portable",
      status: "idle", nativeSessionId: null, sandboxId: null, sandboxEndpoint: null, writerEpoch: 0,
      latestCheckpointKey: null, latestEventSeq: 0,
      lastActiveAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } satisfies Partial<Session>
    const make = async (id: string, userId: string, title: string) => {
      created.push(id)
      return store.createSession({ ...base, id, userId, title } as Session)
    }
    await make("sess-search-a", "alex", "Deploy Helm Chart")
    await make("sess-search-b", "alex", "Weekly notes")
    await make("sess-search-c", "sam", "Helm experiments")
    await store.appendEvent("sess-search-b", null, "user_message", { text: "Please fix the HELM values file" })
    await store.appendEvent("sess-search-b", null, "tool_call", { text: "helm in a tool call must not match" })

    await store.appendEvent("sess-search-b", null, "assistant_message", { text: "a".repeat(5000) })
    const [last] = await store.conversationPage("sess-search-b", undefined, 1, 10)
    assert.equal(last.role, "assistant")
    assert.equal(last.text, "aaaaaaaaaa")
    const older = await store.conversationPage("sess-search-b", last.seq, 2, 100)
    assert.deepEqual(older.map(message => message.text), ["Please fix the HELM values file"])

    const results = await store.searchSessions("alex", "helm", 10)
    assert.deepEqual(results.map(r => r.session.id).sort(), ["sess-search-a", "sess-search-b"])
    assert.equal(results.find(r => r.session.id === "sess-search-a")?.match, null)
    assert.equal(results.find(r => r.session.id === "sess-search-b")?.match, "Please fix the HELM values file")
    assert.deepEqual(await store.searchSessions("alex", "experiments", 10), [])
    // LIKE wildcards in the query are literal text, not patterns.
    assert.deepEqual(await store.searchSessions("alex", "%", 10), [])
    assert.equal((await store.searchSessions("alex", "e", 1)).length, 1)
  })
}
