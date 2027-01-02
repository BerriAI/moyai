import assert from "node:assert/strict"
import { describe, it } from "node:test"
import pg from "pg"
import type { RunnerTurnRequest, Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { botStore } from "../plugins/bots/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

function fixture(mode = "dev") {
  return createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: mode, MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_AUTH_PROXY_SECRET: "test-only-session-lookup-fixture-32" }),
    sandboxes: new WarmEndpointPoolProvider([]),
  })
}

async function activeRun(store: Store, sessionId: string, id: string) {
  const original = (await store.getSession(sessionId))!
  const session = original.sandboxId ? original : (await store.updateSession(sessionId, { sandboxId: `sbx-${sessionId}`, writerEpoch: 1 }))!
  await store.createRun({
    initiatorUserId: session.userId, initiatorSource: "web",
    id, sessionId, operationKey: `op-${id}`, status: "running", prompt: "inspect", harnessId: "claude-code",
    modelId: "example", sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, traceId: null, error: null,
    startedAt: new Date().toISOString(), finishedAt: null,
  })
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> }

function toolCaller(app: { inject: (opts: object) => Promise<{ statusCode: number; body: string }> }, config: ReturnType<typeof loadConfig>, store: Store) {
  return async (runId: string, token: string | undefined, name: string, args: Record<string, unknown>) => {
    const run = token === undefined ? await store.getRun(runId) : undefined
    const authorization = token ?? internalMcpAccess(config, "session-lookup", {
      runId, sessionId: run?.sessionId ?? "missing", userId: run?.initiatorUserId ?? "alex",
      writerEpoch: run?.writerEpoch ?? 1, sandboxId: run?.sandboxId ?? "sbx-missing",
    }).token
    const response = await app.inject({
      method: "POST", url: `/api/internal/session-lookup/${runId}`,
      headers: {
        authorization: `Bearer ${authorization}`,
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
    const call = toolCaller(app, config, store)
    assert.equal((await app.inject({ method: "GET", url: "/api/sessions" })).statusCode, 401)
    assert.equal((await call("run-protected", "wrong", "search_sessions", {})).statusCode, 401)
    assert.equal((await call("run-protected", undefined, "search_sessions", {})).statusCode, 200)
  })

  it("lists by last activity, keeps to a recency window and pages past the limit", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)
    const at = (hoursAgo: number) => new Date(Date.parse("2026-12-24T05:00:00Z") - hoursAgo * 3_600_000).toISOString()
    const caller = await orchestrator.createSession({ userId: "alex", title: "Nightly review" })
    const stale = await orchestrator.createSession({ userId: "alex", title: "Deploy fix from two days ago" })
    const recent = await orchestrator.createSession({ userId: "alex", title: "Deploy fix from this morning" })
    const runs = await Promise.all([1, 2, 3].map(n => orchestrator.createSession({ userId: "alex", title: `[Auto] deploy check ${n}` })))
    await store.updateSession(caller.id, { lastActiveAt: at(0) })
    await store.updateSession(recent.id, { lastActiveAt: at(20) })
    for (const [index, run] of runs.entries()) await store.updateSession(run.id, { lastActiveAt: at(index + 1) })
    // A checkpoint is the stale session's latest write, so the store lists it first.
    await store.updateSession(stale.id, { lastActiveAt: at(50), updatedAt: new Date(Date.now() + 60_000).toISOString() })
    await activeRun(store, caller.id, "run-window")
    const list = async (args: Record<string, unknown>) => {
      const response = await call("run-window", undefined, "search_sessions", args)
      assert.notEqual(response.result!.isError, true)
      const body = JSON.parse(response.result!.content[0].text) as { sessions: Array<{ id: string }>; hasMore: boolean }
      return { ids: body.sessions.map(session => session.id), hasMore: body.hasMore }
    }

    const everything = await list({})
    assert.deepEqual(everything, { ids: [caller.id, ...runs.map(run => run.id), recent.id, stale.id], hasMore: false })

    // Frequent automation runs fill the first page; the window drops the stale session and paging reaches the rest.
    const window = { activeSince: at(24), limit: 3 }
    const first = await list(window)
    assert.deepEqual(first, { ids: [caller.id, runs[0].id, runs[1].id], hasMore: true })
    assert.deepEqual(await list({ ...window, offset: 3 }), { ids: [runs[2].id, recent.id], hasMore: false })

    // The window and paging apply to text search too.
    assert.deepEqual(await list({ query: "deploy", activeSince: at(24), limit: 2 }), { ids: [runs[0].id, runs[1].id], hasMore: true })
    assert.deepEqual(await list({ query: "deploy", activeSince: at(24), limit: 2, offset: 2 }), { ids: [runs[2].id, recent.id], hasMore: false })
    assert.deepEqual((await list({ query: "deploy fix" })).ids, [recent.id, stale.id])

    // Query-only pages come from one activity-ordered list: none repeats and none is skipped,
    // even though the stale session is the most recently written.
    const paged: string[] = []
    for (let offset = 0; ; offset += 2) {
      const page = await list({ query: "deploy", limit: 2, offset })
      paged.push(...page.ids)
      if (!page.hasMore) break
      assert.ok(offset < 10, "paging ends")
    }
    assert.deepEqual(paged, [...runs.map(run => run.id), recent.id, stale.id])
    assert.deepEqual((await list({ query: "deploy", limit: 1 })).ids, [runs[0].id])

    const invalid = await call("run-window", undefined, "search_sessions", { activeSince: "yesterday" })
    assert.equal(invalid.result!.isError, true)
  })

  it("scopes search and reads to the calling session's owner and requires an active interactive run", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)

    const mine = await orchestrator.createSession({ userId: "alex", title: "Fix kubernetes deploy" })
    const secret = await store.createSession({ ...mine, id: "sess-secret", title: "private", incognito: true })
    const other = await orchestrator.createSession({ userId: "alex", title: "Investigate flaky tests" })
    const foreign = await orchestrator.createSession({ userId: "sam", title: "Secret kubernetes work" })
    await store.appendEvent(other.id, null, "user_message", { text: "The retry loop in dispatch.ts is flaky" })
    await store.appendEvent(other.id, null, "assistant_message", { text: "Fixed by pinning the temporal timeout" })
    await store.appendEvent(foreign.id, null, "user_message", { text: "sam private message about kubernetes" })
    await activeRun(store, mine.id, "run-mine")

    // Authentication: a bad token and a token for a different run are rejected before any lookup.
    assert.equal((await call("run-mine", "wrong-token", "search_sessions", {})).statusCode, 401)
    assert.equal((await call("run-mine", internalMcpAccess(config, "session-lookup", {
      runId: "run-other", sessionId: foreign.id, userId: foreign.userId, sandboxId: "sbx-other", writerEpoch: 1,
    }).token, "search_sessions", {})).statusCode, 401)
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
    // A more recent matching incognito chat never takes a result slot from an ordinary session.
    await store.appendEvent(secret.id, null, "user_message", { text: "secret note about kubernetes" })
    await store.updateSession(secret.id, { updatedAt: new Date(Date.now() + 60_000).toISOString() })
    for (const args of [{ query: "kubernetes", limit: 1 }, { limit: 1 }]) {
      const limited = await call("run-mine", undefined, "search_sessions", args)
      const ids = JSON.parse(limited.result!.content[0].text).sessions.map((s: { id: string }) => s.id)
      assert.equal(ids.length, 1)
      assert.notEqual(ids[0], secret.id)
    }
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

    // A wake is stored as a user message that replays the owner's earlier text. It is marked so a
    // reader does not take it for a new request; typed messages carry no mark.
    await store.appendEvent(other.id, null, "user_message", { text: "The retry loop in dispatch.ts is flaky", automatic: true, background: true })
    const woken = JSON.parse((await call("run-mine", undefined, "read_session", { sessionId: other.id })).result!.content[0].text)
    assert.deepEqual(woken.messages.map((m: { automatic?: boolean }) => m.automatic), [undefined, undefined, true])
    // A turn that failed left an error event instead of a reply. A reader sees why, not an unanswered prompt.
    await store.appendEvent(other.id, null, "user_message", { text: "Try again" })
    await store.appendEvent(other.id, null, "error", { message: "Credit balance is too low", status: "failed" })
    await store.appendEvent(other.id, null, "status", { message: "Interrupted", status: "interrupted" })
    const failed = await call("run-mine", undefined, "read_session", { sessionId: other.id, limit: 2 })
    assert.deepEqual(JSON.parse(failed.result!.content[0].text).messages.map((m: { role: string; text: string }) => [m.role, m.text]), [
      ["user", "Try again"],
      ["error", "Credit balance is too low"],
    ])
    // A default page clips a long reply; asking for that one message returns it whole.
    const report = "status ".repeat(400) + "PR opened: the conclusion"
    await store.appendEvent(other.id, null, "assistant_message", { text: report })
    const clipped = JSON.parse((await call("run-mine", undefined, "read_session", { sessionId: other.id })).result!.content[0].text)
      .messages.at(-1) as { seq: number; text: string }
    assert.equal(clipped.text.length, 2000)
    assert.match(clipped.text, /… \[truncated\]$/)
    const whole = JSON.parse((await call("run-mine", undefined, "read_session", { sessionId: other.id, limit: 1, beforeSeq: clipped.seq + 1 })).result!.content[0].text)
    assert.deepEqual(whole.messages.map((m: { text: string }) => m.text), [report])
    // The page as a whole still stays inside the transcript budget.
    await store.appendEvent(other.id, null, "assistant_message", { text: "x".repeat(30_000) })
    const capped = JSON.parse((await call("run-mine", undefined, "read_session", { sessionId: other.id, limit: 1 })).result!.content[0].text)
    assert.equal(capped.messages[0].text.length, 24_000)

    // Another user's session reads as missing, exactly like a nonexistent one.
    for (const sessionId of [foreign.id, secret.id, "sess-missing"]) {
      const denied = await call("run-mine", undefined, "read_session", { sessionId })
      assert.notEqual(denied.result!.isError, true)
      assert.deepEqual(JSON.parse(denied.result!.content[0].text), {
        code: "not_found_or_inaccessible",
        retryable: false,
        message: "Session not found or inaccessible. Do not retry or poll this session ID.",
      })
    }

    // Finished runs and bots configured by another user cannot use private lookup.
    await store.updateRun("run-mine", { status: "completed", finishedAt: new Date().toISOString() })
    assert.equal((await call("run-mine", undefined, "search_sessions", {})).statusCode, 403)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer" } })).json().bot
    await botStore(store).upsertBot({ ...bot, visibility: "organization" })
    const chat = await orchestrator.createSession({ userId: "alex", botId: bot.id, isBotChat: true })
    await activeRun(store, chat.id, "run-bot")
    assert.equal((await call("run-bot", undefined, "search_sessions", {})).statusCode, 403)

    const own = await orchestrator.createSession({ userId: bot.ownerId, botId: bot.id, isBotChat: true })
    await activeRun(store, own.id, "run-private")
    assert.equal((await call("run-private", undefined, "search_sessions", {})).statusCode, 200)
    const denied = await call("run-private", undefined, "read_session", { sessionId: chat.id })
    assert.equal(JSON.parse(denied.result!.content[0].text).retryable, false)
    await botStore(store).upsertBot({ ...bot, enabled: false })
    assert.equal((await call("run-private", undefined, "search_sessions", {})).statusCode, 403)
  })

  it("hands interactive turns a working lookup endpoint and withholds it from automatic turns", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config, store)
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
    const { run } = await orchestrator.startTurn({ interactive: true, userId: "alex", sessionId: session.id, prompt: "Find my checkpoint session",
      initiator: { source: "web", userId: "alex" } })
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
    // Only a queued user message carries the mark; typed messages and replies do not.
    await store.appendEvent("sess-search-b", null, "user_message", { text: "Scheduled check", automatic: true })
    await store.appendEvent("sess-search-b", null, "assistant_message", { text: "Checked", automatic: true })
    const marks = (await store.conversationPage("sess-search-b", undefined, 4, 100)).map(message => [message.text.slice(0, 15), message.automatic])
    assert.deepEqual(marks, [["Checked", undefined], ["Scheduled check", true], ["a".repeat(15), undefined], ["Please fix the ", undefined]])
    await store.appendEvent("sess-search-b", null, "error", { message: "Sandbox ran out of memory", status: "failed" })
    await store.appendEvent("sess-search-b", null, "error", { status: "failed" })
    const [failure, ...rest] = await store.conversationPage("sess-search-b", undefined, 2, 12)
    assert.deepEqual([failure.role, failure.text], ["error", "Sandbox ran "])
    assert.deepEqual(rest.map(message => message.role), ["assistant"])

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
