// Characterization tests for the orchestration MCP endpoint: which tools each
// kind of caller is offered, which sessions each caller may reach, and how
// read_session pages. They go through POST /api/internal/orchestration/:runId
// only, so they hold while the tools move behind a plugin API.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import type { Run } from "@moyai/shared"
import { loadConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { createServer } from "../index.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { botStore } from "../plugins/bots/store.js"

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> }

async function fixture() {
  const server = await createServer({
    config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "dev",
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: "https://moyai.example.test",
      MOYAI_AUTH_PROXY_SECRET: randomBytes(24).toString("hex"),
      MOYAI_SESSION_SECRET: randomBytes(24).toString("hex"),
    }),
    sandboxes: new WarmEndpointPoolProvider([]),
  })
  const { app, config, store } = server

  const rpc = async (runId: string, method: string, params: object) => {
    const run = (await store.getRun(runId))!
    const { token } = internalMcpAccess(config, "orchestration", {
      runId, sessionId: run.sessionId, userId: run.initiatorUserId!, writerEpoch: run.writerEpoch!, sandboxId: run.sandboxId!,
    })
    const response = await app.inject({
      method: "POST",
      url: `/api/internal/orchestration/${runId}`,
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method, params },
    })
    assert.equal(response.statusCode, 200)
    return JSON.parse(response.body).result
  }

  return {
    ...server,
    /** Sorted names of the tools the run is offered. */
    tools: async (runId: string) => ((await rpc(runId, "tools/list", {})).tools as Array<{ name: string }>).map(tool => tool.name).sort(),
    call: (runId: string, name: string, args: Record<string, unknown> = {}) =>
      rpc(runId, "tools/call", { name, arguments: args }) as Promise<ToolResult>,
    /** A running turn in the session. `opening` is its first message; leave it out for a run with no recorded opening message. */
    async turn(sessionId: string, runId: string, opening?: Record<string, unknown>, run: Partial<Run> = {}) {
      const original = (await store.getSession(sessionId))!
      const session = original.sandboxId ? original : (await store.updateSession(sessionId, { sandboxId: `sbx-${sessionId}`, writerEpoch: 1 }))!
      await store.createRun({
        id: runId, sessionId, operationKey: `op-${runId}`, status: "running", prompt: "orchestrate", harnessId: "claude-code", modelId: "example",
        sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, initiatorUserId: session.userId, initiatorSource: "web",
        traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null, ...run,
      })
      if (opening) await store.appendEvent(sessionId, runId, "user_message", opening)
    },
  }
}

function parseJson(result: ToolResult) {
  return JSON.parse(result.content.at(-1)!.text)
}

/** Asserts a classified tool error and returns its JSON payload. */
function refused(result: ToolResult, errorClass: string) {
  assert.equal(result.isError, true)
  assert.equal(result.content[0]!.text.split("\n")[0], `Moyai tool error: ${errorClass}`)
  return parseJson(result)
}

const ids = (payload: { sessions: Array<{ id: string }> }) => payload.sessions.map(session => session.id).sort()

// Offered to every caller, whatever its role. The dev fixture has no Git webhook, so watch is absent.
const EVERY_CALLER = [
  "cancel_scheduled_task", "create_session", "delegate_to_bot", "delete_session", "get_session", "goal_create", "goal_status",
  "goal_update", "interrupt_session", "list_bots", "list_outcomes", "list_scheduled_tasks", "list_sessions", "outcome_state",
  "read_attached_file", "read_feed", "read_session", "schedule_task", "send_message", "set_needs_you", "set_next_steps",
  "set_session_title",
]
const AUTOMATION_WRITES = ["create_automation", "delete_automation", "run_automation", "update_automation"]
const offered = (...extra: string[]) => [...EVERY_CALLER, ...extra].sort()

describe("orchestration tools offered per caller", () => {
  it("offers each kind of turn only the platform tools its role may use", async t => {
    const { app, orchestrator, tools, turn, close } = await fixture()
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Helper", maxChildSessions: 2 } })).json().bot
    const userId = bot.ownerId as string
    const stage = async (runId: string, session: Record<string, unknown>, opening?: Record<string, unknown>) => {
      const created = await orchestrator.createSession({ userId, title: runId, ...session })
      await turn(created.id, runId, opening)
      return created
    }

    // The owner's live turn in their own session: automation writes and the web API, but no outcome writes.
    const root = await stage("run-owner", {}, { text: "go" })
    assert.deepEqual(await tools("run-owner"), offered("list_automations", ...AUTOMATION_WRITES, "moyai_api", "moyai_api_routes"))

    // A child session is delegated: it reads automations and loses the web API.
    await stage("run-child", { parentSessionId: root.id }, { text: "go" })
    assert.deepEqual(await tools("run-child"), offered("list_automations"))

    // A background turn writes outcome metrics and only reads automations.
    await stage("run-background", {}, { text: "go", background: true })
    assert.deepEqual(await tools("run-background"), offered("list_automations", "define_metric", "record_metric"))

    // A bot session's live turn from the bot's owner may also set and count the bot's outcome.
    await stage("run-bot", { botId: bot.id }, { text: "go" })
    assert.deepEqual(await tools("run-bot"), offered("list_automations", "define_metric", "record_metric", "count_metric", "set_outcome"))

    // The same session on a background turn keeps counting, and no longer sets the outcome.
    await stage("run-bot-background", { botId: bot.id }, { text: "go", background: true })
    assert.deepEqual(await tools("run-bot-background"), offered("list_automations", "define_metric", "record_metric", "count_metric"))

    // The owner's live turn in their bot's chat manages that bot's automations, still without the web API.
    await stage("run-bot-chat", { botId: bot.id, isBotChat: true }, { text: "go" })
    assert.deepEqual(await tools("run-bot-chat"),
      offered("list_automations", ...AUTOMATION_WRITES, "define_metric", "record_metric", "count_metric", "set_outcome"))

    // A run with no recorded opening message gets no automation or web API tools at all.
    await stage("run-unopened", {})
    assert.deepEqual(await tools("run-unopened"), offered())
  })

  it("answers a call to a tool the caller's role is not offered as unavailable, without running it", async t => {
    const { app, store, orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Helper", maxChildSessions: 2 } })).json().bot
    const userId = bot.ownerId as string
    const root = await orchestrator.createSession({ userId, title: "Root" })
    await turn(root.id, "run-owner", { text: "go" })
    const child = await orchestrator.createSession({ userId, title: "Child", parentSessionId: root.id })
    await turn(child.id, "run-child", { text: "go" })
    const botSession = await orchestrator.createSession({ userId, title: "Bot", botId: bot.id })
    await turn(botSession.id, "run-bot", { text: "go" })
    const background = await orchestrator.createSession({ userId, title: "Background" })
    await turn(background.id, "run-background", { text: "go", background: true })
    const botsBefore = (await botStore(store).listBots()).length

    for (const [runId, name, args] of [
      ["run-child", "moyai_api_routes", {}],
      ["run-bot", "moyai_api", { method: "POST", path: "/api/bots", body: { name: "Sneaky" } }],
      ["run-background", "moyai_api", { method: "POST", path: "/api/bots", body: { name: "Sneaky" } }],
      ["run-child", "create_automation", { name: "Digest", prompt: "Summarize", cronExpression: "0 9 * * *", timezone: "UTC" }],
      ["run-bot", "create_automation", { name: "Digest", prompt: "Summarize", cronExpression: "0 9 * * *", timezone: "UTC" }],
      // People's own turns read outcomes but do not write them.
      ["run-owner", "define_metric", { id: "m", name: "M", howComputed: "count" }],
      ["run-owner", "record_metric", { id: "m", points: [{ date: "2026-01-01", value: 1 }] }],
      ["run-owner", "not_a_tool", {}],
    ] as const) {
      const result = await call(runId, name, args)
      assert.equal(result.isError, true, `${runId} ${name}`)
      assert.ok(result.content[0]!.text.startsWith(`Moyai tool error: mcp.tool_unavailable\n${name} is unavailable in this turn.`), `${runId} ${name}`)
    }
    assert.equal((await botStore(store).listBots()).length, botsBefore)
    assert.deepEqual(await store.listAutomations(), [])
  })
})

describe("orchestration session scope", () => {
  it("lists children, descendants or every owned session for the owner's own turn, filtered by title and limit", async t => {
    const { orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const root = await orchestrator.createSession({ userId: "alex", title: "Root" })
    await turn(root.id, "run-root", { text: "go" })
    const child = await orchestrator.createSession({ userId: "alex", title: "Repro Lane", parentSessionId: root.id })
    const sibling = await orchestrator.createSession({ userId: "alex", title: "Fix lane", parentSessionId: root.id })
    const grandchild = await orchestrator.createSession({ userId: "alex", title: "Nested repro", parentSessionId: child.id })
    const unrelated = await orchestrator.createSession({ userId: "alex", title: "Unrelated" })
    await orchestrator.createSession({ userId: "sam", title: "Repro for Sam" })
    const list = async (args: Record<string, unknown> = {}) => parseJson(await call("run-root", "list_sessions", args))

    const byDefault = await list()
    assert.equal(byDefault.callerSessionId, root.id)
    assert.equal(byDefault.scope, "children")
    assert.deepEqual(ids(byDefault), [child.id, sibling.id].sort())
    assert.deepEqual(ids(await list({ scope: "descendants" })), [child.id, sibling.id, grandchild.id].sort())
    // Every session the owner has, the caller included, and nobody else's.
    const all = await list({ scope: "all" })
    assert.equal(all.scope, "all")
    assert.deepEqual(ids(all), [root.id, child.id, sibling.id, grandchild.id, unrelated.id].sort())

    // The title filter ignores case and applies within the scope.
    assert.deepEqual(ids(await list({ query: "REPRO" })), [child.id])
    assert.deepEqual(ids(await list({ scope: "all", query: "repro" })), [child.id, grandchild.id].sort())
    assert.deepEqual(ids(await list({ query: "no such title" })), [])
    const limited = await list({ scope: "all", limit: 2 })
    assert.equal(limited.sessions.length, 2)

    // Each row is a summary, not the stored session.
    const row = byDefault.sessions.find((session: { id: string }) => session.id === child.id)
    assert.deepEqual(Object.keys(row).sort(), [
      "blueprintId", "botId", "createdAt", "harnessId", "hasSandbox", "id", "modelId", "parentSessionId", "status", "title", "updatedAt",
    ])
    assert.equal(row.parentSessionId, root.id)
    assert.equal(row.title, "Repro Lane")
    assert.equal(row.hasSandbox, false)

    for (const args of [{ scope: "mine" }, { limit: 0 }, { limit: 51 }]) {
      assert.equal((await call("run-root", "list_sessions", args)).isError, true, JSON.stringify(args))
    }
  })

  it("narrows a child, bot or background caller's 'all' to its own descendants", async t => {
    const { app, orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Helper", maxChildSessions: 2 } })).json().bot
    const userId = bot.ownerId as string
    const root = await orchestrator.createSession({ userId, title: "Root" })
    const child = await orchestrator.createSession({ userId, title: "Child", parentSessionId: root.id })
    await orchestrator.createSession({ userId, title: "Sibling", parentSessionId: root.id })
    const grandchild = await orchestrator.createSession({ userId, title: "Grandchild", parentSessionId: child.id })
    await turn(child.id, "run-child", { text: "go" })
    const botSession = await orchestrator.createSession({ userId, title: "Bot", botId: bot.id })
    await turn(botSession.id, "run-bot", { text: "go" })
    const background = await orchestrator.createSession({ userId, title: "Background" })
    await turn(background.id, "run-background", { text: "go", background: true })
    const worker = await orchestrator.createSession({ userId, title: "Worker", parentSessionId: background.id })

    for (const [runId, callerId, expected] of [
      ["run-child", child.id, [grandchild.id]],
      ["run-bot", botSession.id, []],
      ["run-background", background.id, [worker.id]],
    ] as const) {
      const listed = parseJson(await call(runId, "list_sessions", { scope: "all" }))
      assert.equal(listed.callerSessionId, callerId, runId)
      assert.equal(listed.scope, "descendants", runId)
      assert.deepEqual(ids(listed), [...expected], runId)
    }
  })

  it("refuses a child's read, message, interrupt and delete of its parent, a sibling and another user's session", async t => {
    const { store, orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const root = await orchestrator.createSession({ userId: "alex", title: "Root" })
    const child = await orchestrator.createSession({ userId: "alex", title: "Child", parentSessionId: root.id })
    const sibling = await orchestrator.createSession({ userId: "alex", title: "Sibling", parentSessionId: root.id })
    const foreign = await orchestrator.createSession({ userId: "sam", title: "Foreign" })
    await turn(child.id, "run-child", { text: "go" })
    for (const session of [root, sibling, foreign]) await store.appendEvent(session.id, null, "assistant_message", { text: "private reply" })
    const start = t.mock.method(orchestrator, "startWebTurn")
    const steer = t.mock.method(orchestrator, "steerWebTurn")
    const interrupt = t.mock.method(orchestrator, "interruptSession")
    const remove = t.mock.method(orchestrator, "deleteSession")
    t.mock.method(console, "info", () => {})

    for (const sessionId of [root.id, sibling.id, foreign.id, "missing-session"]) {
      // Reads answer with a final, non-error lookup miss that says nothing about the target.
      for (const tool of ["get_session", "read_session"]) {
        const result = await call("run-child", tool, { sessionId })
        assert.equal(result.isError, undefined, `${tool} ${sessionId}`)
        assert.deepEqual(parseJson(result), {
          code: "not_found_or_inaccessible",
          retryable: false,
          message: "Session not found or inaccessible. Do not retry or poll this session ID.",
        })
      }
      // Writes fail, and read the same whether the session is missing, out of scope or someone else's.
      assert.equal(refused(await call("run-child", "send_message", { sessionId, prompt: "Do this" }), "orchestration.not_found_or_inaccessible").error, "Session not found.")
      for (const tool of ["interrupt_session", "delete_session"]) {
        assert.deepEqual(refused(await call("run-child", tool, { sessionId }), "orchestration.not_found_or_inaccessible"), { error: "Session not found." })
      }
    }
    for (const mock of [start, steer, interrupt, remove]) assert.equal(mock.mock.callCount(), 0)
    for (const session of [root, sibling, foreign]) assert.ok(await store.getSession(session.id))
  })

  it("refuses a session that targets itself with send_message, interrupt_session or delete_session", async t => {
    const { store, orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const root = await orchestrator.createSession({ userId: "alex", title: "Root" })
    await turn(root.id, "run-root", { text: "go" })
    const start = t.mock.method(orchestrator, "startWebTurn")
    const interrupt = t.mock.method(orchestrator, "interruptSession")
    const remove = t.mock.method(orchestrator, "deleteSession")

    for (const [tool, args, error] of [
      ["send_message", { prompt: "hello" }, "Cannot send a message to the calling session itself."],
      ["interrupt_session", {}, "Cannot interrupt the calling session itself."],
      ["delete_session", {}, "Cannot delete the calling session itself."],
    ] as const) {
      assert.deepEqual(refused(await call("run-root", tool, { sessionId: root.id, ...args }), "orchestration.invalid_target"), { error })
    }
    for (const mock of [start, interrupt, remove]) assert.equal(mock.mock.callCount(), 0)
    assert.ok(await store.getSession(root.id))
  })

  it("lets the owner's own turn reach any session they own, and a background turn only its own subtree", async t => {
    const { store, orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const root = await orchestrator.createSession({ userId: "alex", title: "Root" })
    await turn(root.id, "run-root", { text: "go" })
    const unrelated = await orchestrator.createSession({ userId: "alex", title: "Unrelated" })
    await store.appendEvent(unrelated.id, null, "assistant_message", { text: "earlier reply" })
    const foreign = await orchestrator.createSession({ userId: "sam", title: "Foreign" })
    const background = await orchestrator.createSession({ userId: "alex", title: "Background" })
    await turn(background.id, "run-background", { text: "go", background: true })
    const worker = await orchestrator.createSession({ userId: "alex", title: "Worker", parentSessionId: background.id })
    await store.appendEvent(worker.id, null, "assistant_message", { text: "worker reply" })

    // The owner's live turn is not limited to its subtree.
    const details = parseJson(await call("run-root", "get_session", { sessionId: unrelated.id }))
    assert.equal(details.session.id, unrelated.id)
    assert.equal(details.activeRun, null)
    assert.deepEqual(details.children, [])
    assert.equal(details.acp, null)
    assert.deepEqual(parseJson(await call("run-root", "read_session", { sessionId: unrelated.id })).messages.map((m: { text: string }) => m.text), ["earlier reply"])
    // Nothing is running there, so there is nothing to interrupt.
    assert.deepEqual(parseJson(await call("run-root", "interrupt_session", { sessionId: unrelated.id })), { sessionId: unrelated.id, interrupted: false })
    // Another user's session stays out of reach even for the owner's own turn.
    assert.equal(parseJson(await call("run-root", "get_session", { sessionId: foreign.id })).code, "not_found_or_inaccessible")
    refused(await call("run-root", "delete_session", { sessionId: foreign.id }), "orchestration.not_found_or_inaccessible")

    // A background turn in a root session reads its own children, not the owner's other sessions.
    assert.deepEqual(parseJson(await call("run-background", "read_session", { sessionId: worker.id })).messages.map((m: { text: string }) => m.text), ["worker reply"])
    assert.equal(parseJson(await call("run-background", "get_session", { sessionId: worker.id })).session.id, worker.id)
    for (const sessionId of [unrelated.id, root.id]) {
      assert.equal(parseJson(await call("run-background", "read_session", { sessionId })).code, "not_found_or_inaccessible")
      refused(await call("run-background", "interrupt_session", { sessionId }), "orchestration.not_found_or_inaccessible")
    }

    // The owner deletes an idle session of theirs that is not a child.
    assert.deepEqual(parseJson(await call("run-root", "delete_session", { sessionId: unrelated.id })), { sessionId: unrelated.id, deleted: true })
    assert.equal(await store.getSession(unrelated.id), null)
  })
})

describe("orchestration read_session paging", () => {
  it("pages backwards through the conversation with beforeSeq and reports when older messages remain", async t => {
    const { store, orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const root = await orchestrator.createSession({ userId: "alex", title: "Root" })
    await turn(root.id, "run-root", { text: "go" })
    const child = await orchestrator.createSession({ userId: "alex", title: "Child", parentSessionId: root.id })
    await store.appendEvent(child.id, null, "user_message", { text: "one" })
    await store.appendEvent(child.id, null, "status", { message: "working" })
    await store.appendEvent(child.id, null, "assistant_message", { text: "two" })
    await store.appendEvent(child.id, null, "tool_call", { text: "not conversation" })
    // A delegated result reads from its summary when it carries no text.
    await store.appendEvent(child.id, null, "task_result", { summary: "three" })
    await store.appendEvent(child.id, null, "assistant_message", { text: "" })
    await store.appendEvent(child.id, null, "user_message", { text: "four", automatic: true })
    await store.appendEvent(child.id, null, "error", { message: "five" })
    const read = async (args: Record<string, unknown> = {}) => parseJson(await call("run-root", "read_session", { sessionId: child.id, ...args }))
    const rows = (page: { messages: Array<{ role: string; text: string }> }) => page.messages.map(message => [message.role, message.text])

    const everything = await read()
    assert.equal(everything.session.id, child.id)
    assert.deepEqual(rows(everything), [["user", "one"], ["assistant", "two"], ["task_result", "three"], ["user", "four"], ["error", "five"]])
    assert.equal(everything.hasMore, false)
    assert.equal(everything.nextBeforeSeq, null)
    const seqs = everything.messages.map((message: { seq: number }) => message.seq) as number[]
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b))
    assert.deepEqual(Object.keys(everything.messages[0]).sort(), ["createdAt", "role", "seq", "text"])

    // The newest page first, then older pages from nextBeforeSeq until none remain.
    const newest = await read({ limit: 2 })
    assert.deepEqual(rows(newest), [["user", "four"], ["error", "five"]])
    assert.equal(newest.hasMore, true)
    assert.equal(newest.nextBeforeSeq, newest.messages[0].seq)
    const middle = await read({ limit: 2, beforeSeq: newest.nextBeforeSeq })
    assert.deepEqual(rows(middle), [["assistant", "two"], ["task_result", "three"]])
    assert.equal(middle.hasMore, true)
    const oldest = await read({ limit: 2, beforeSeq: middle.nextBeforeSeq })
    assert.deepEqual(rows(oldest), [["user", "one"]])
    assert.equal(oldest.hasMore, false)
    assert.equal(oldest.nextBeforeSeq, null)
    // Nothing lies before the first message.
    const before = await read({ beforeSeq: seqs[0] })
    assert.deepEqual(before.messages, [])
    assert.equal(before.hasMore, false)
    assert.equal(before.nextBeforeSeq, null)

    for (const args of [{ limit: 0 }, { limit: 51 }, { beforeSeq: 0 }]) {
      assert.equal((await call("run-root", "read_session", { sessionId: child.id, ...args })).isError, true, JSON.stringify(args))
    }
  })

  it("cuts one long message and stops a page before it outgrows the reader's budget", async t => {
    const { store, orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const root = await orchestrator.createSession({ userId: "alex", title: "Root" })
    await turn(root.id, "run-root", { text: "go" })
    const child = await orchestrator.createSession({ userId: "alex", title: "Child", parentSessionId: root.id })
    const read = async (args: Record<string, unknown> = {}) => parseJson(await call("run-root", "read_session", { sessionId: child.id, ...args }))

    await store.appendEvent(child.id, null, "assistant_message", { text: "x".repeat(4001) })
    const [long] = (await read()).messages
    assert.equal(long.text, `${"x".repeat(4000)}... [truncated]`)
    await store.appendEvent(child.id, null, "assistant_message", { text: "y".repeat(4000) })
    assert.equal((await read({ limit: 1 })).messages[0].text, "y".repeat(4000))

    // Eight full-length messages do not fit in one result: the newest ones are kept and the rest are a next page away.
    for (let i = 0; i < 6; i++) await store.appendEvent(child.id, null, "assistant_message", { text: String(i).repeat(4000) })
    const page = await read()
    assert.deepEqual(page.messages.map((message: { text: string }) => message.text[0]), ["0", "1", "2", "3", "4", "5"])
    assert.equal(page.messages.reduce((total: number, message: { text: string }) => total + message.text.length, 0), 24000)
    assert.equal(page.hasMore, true)
    assert.equal(page.nextBeforeSeq, page.messages[0].seq)
    assert.deepEqual((await read({ beforeSeq: page.nextBeforeSeq })).messages.map((message: { text: string }) => message.text[0]), ["x", "y"])
  })
})

describe("orchestration create_session refusals", () => {
  it("rejects shared files without a prompt or outside the workspace before creating a child", async t => {
    const { store, orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const root = await orchestrator.createSession({ userId: "alex", title: "Root" })
    await turn(root.id, "run-root", { text: "go" })

    for (const [args, error] of [
      [{ files: ["spec.md"] }, "files requires a prompt."],
      [{ prompt: "Read it", files: ["../spec.md"] }, "Use a path relative to your workspace: ../spec.md"],
      [{ prompt: "Read it", files: ["/etc/passwd"] }, "Invalid workspace path: /etc/passwd"],
      [{ prompt: "Read it", files: [".env"] }, "Hidden, dependency and credential files cannot be shared: .env"],
    ] as const) {
      assert.deepEqual(refused(await call("run-root", "create_session", args), "orchestration.operation_failed"), { error })
    }
    assert.deepEqual((await store.listSessions()).map(session => session.id), [root.id])
  })

  it("tells a bot session why it cannot start background work, and creates nothing", async t => {
    const { app, store, orchestrator, call, turn, close } = await fixture()
    t.after(close)
    const create = async (name: string, maxChildSessions: number) =>
      (await app.inject({ method: "POST", url: "/api/bots", payload: { name, maxChildSessions } })).json().bot as { id: string; ownerId: string }
    const helper = await create("Helper", 2)
    const chatOnly = await create("Chat only", 0)
    const disabled = await create("Disabled", 2)
    await botStore(store).upsertBot({ ...(await botStore(store).getBot(disabled.id))!, enabled: false })
    const userId = helper.ownerId
    const stage = async (runId: string, botId: string, owner = userId, run: Partial<Run> = {}) => {
      const session = await orchestrator.createSession({ userId: owner, title: runId, botId })
      await turn(session.id, runId, { text: "go" }, run)
    }
    await stage("run-chat-only", chatOnly.id)
    await stage("run-disabled", disabled.id)
    // The session runs a bot its user does not own.
    await stage("run-borrowed", helper.id, "sam")
    // The turn that delivers a delegated result cannot fan out again.
    await stage("run-followup", helper.id, userId, { operationKey: "delegation-result:run-earlier" })
    const before = (await store.listSessions()).length
    const start = t.mock.method(orchestrator, "startTask")

    for (const [runId, cause, allowed] of [
      ["run-chat-only", "bot_child_sessions_disabled", "Ask the owner to raise the bot's child session limit, or do the work inline in this turn."],
      ["run-disabled", "bot_unavailable", "The bot behind this session is disabled or owned by another account. Do the work inline in this turn."],
      ["run-borrowed", "bot_unavailable", "The bot behind this session is disabled or owned by another account. Do the work inline in this turn."],
      ["run-followup", "followup_turn", "An automatic follow-up turn cannot start new background tasks. Do the work inline in this turn."],
    ] as const) {
      for (const args of [{ title: "Deferred" }, { prompt: "Start now" }]) {
        assert.deepEqual(refused(await call(runId, "create_session", args), "orchestration.scope_denied"),
          { error: "This turn cannot start background tasks.", cause, allowed }, runId)
      }
    }
    assert.equal(start.mock.callCount(), 0)
    assert.equal((await store.listSessions()).length, before)
  })
})
