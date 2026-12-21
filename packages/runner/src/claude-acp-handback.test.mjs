import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

let ClaudeAcpAgent, SessionBackgroundWork, PromptSuggestions, SessionTitles, Pushable

before(async () => {
  const source = dirname(dirname(fileURLToPath(import.meta.resolve("@agentclientprotocol/claude-agent-acp"))))
  const temporary = mkdtempSync(join(tmpdir(), "moyai-claude-acp-"))
  after(() => rmSync(temporary, { recursive: true, force: true }))
  const adapter = join(temporary, "adapter")
  cpSync(join(source, "dist"), join(adapter, "dist"), { recursive: true })
  cpSync(join(source, "package.json"), join(adapter, "package.json"))
  symlinkSync(dirname(dirname(source)), join(temporary, "node_modules"), "dir")
  if (existsSync(join(source, "node_modules"))) {
    symlinkSync(join(source, "node_modules"), join(adapter, "node_modules"), "dir")
  }
  execFileSync("patch", ["-p1", "--forward", "--fuzz=0", "-i",
    fileURLToPath(new URL("../claude-acp-0.118.0.patch", import.meta.url))], { cwd: adapter })
  cpSync(new URL("./claude-acp-prepared-mcp.mjs", import.meta.url), join(adapter, "dist/v1/moyai-prepared-mcp.mjs"))

  const load = path => import(pathToFileURL(join(adapter, "dist", path)).href)
  ;[{ ClaudeAcpAgent }, { SessionBackgroundWork }, { PromptSuggestions }, { SessionTitles }, { Pushable }] =
    await Promise.all([load("v1/acp-agent.js"), load("v1/background-work.js"), load("prompt-suggestions.js"),
      load("session-titles.js"), load("utils.js")])
})

const sessionId = "test-session"
const interim = "Still collecting; 1 of 4 batches is back."
const answer = "The total is 42."
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const frame = fields => ({ uuid: randomUUID(), session_id: sessionId, ...fields })
const system = (subtype, fields) => frame({ type: "system", subtype, ...fields })
const task = (subtype, id, fields) => system(subtype, {
  task_id: id, tool_use_id: "toolu_" + id, ...fields,
})
const started = id => task("task_started", id, { description: "Read a batch", subagent_type: "Explore" })
const done = id => task("task_notification", id, { status: "completed", summary: "Done", output_file: "" })
const text = value => frame({
  type: "assistant",
  parent_tool_use_id: null,
  message: {
    role: "assistant", model: "claude-sonnet-4-5", stop_reason: "end_turn", usage,
    content: [{ type: "text", text: value }],
  },
})
const outcome = (autonomous = false, result = "") => frame({
  type: "result", subtype: "success", stop_reason: "end_turn", is_error: false, result,
  errors: [], duration_ms: 0, duration_api_ms: 0, num_turns: 1, total_cost_usd: 0,
  usage, modelUsage: {}, permission_denials: [],
  ...(autonomous && { origin: { kind: "task-notification" } }),
})

async function replay(drainDuringFirstFollowup, resultOnly) {
  const chunks = []
  const agent = new ClaudeAcpAgent({
    async sessionUpdate({ update }) {
      if (update.sessionUpdate === "agent_message_chunk") chunks.push(update.content.text)
    },
    async extNotification() {},
    async authStatusUpdate() {},
  }, { log() {}, error: console.error })
  const input = new Pushable()
  async function* messages() {
    const { value: u } = await input[Symbol.asyncIterator]().next()
    yield frame({ type: "user", message: u.message, parent_tool_use_id: null, uuid: u.uuid, isReplay: true })
    yield system("session_state_changed", { state: "running" })
    for (const id of ["a", "b", "c", "d"]) yield started(id)
    yield outcome()
    yield done("a")
    yield done("b")
    yield system("status", { status: "requesting" })
    if (drainDuringFirstFollowup) {
      yield done("c")
      yield done("d")
    }
    yield text(interim)
    yield outcome(true, interim)
    yield system("session_state_changed", { state: "idle" })
    if (!drainDuringFirstFollowup) {
      yield done("c")
      yield done("d")
    }
    yield system("status", { status: "requesting" })
    if (!resultOnly) yield text(answer)
    yield outcome(true, answer)
    yield system("session_state_changed", { state: "idle" })
  }
  const session = {
    query: Object.assign(messages(), { close() {}, async interrupt() {}, async setModel() {} }),
    input, cancelled: false, cwd: process.cwd(),
    titles: new SessionTitles({ client: { sessionUpdate() {} }, logger: { error() {} }, sessions: {} }, sessionId),
    modes: { currentModeId: "default", availableModes: [] },
    models: { currentModelId: "default", availableModels: [] },
    modelInfos: [], configOptions: [], agents: [], currentAgent: "default",
    settingsManager: { getSettings: () => ({}), getApiKeyHelper: () => undefined, getCwd: () => process.cwd(), dispose() {} },
    accumulatedUsage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 },
    accumulatedModelUsage: {}, lastModelUsageReading: {}, abortController: new AbortController(),
    contextWindowSize: 200000, contextWindowAuthoritative: false, providerCacheKey: "default",
    taskState: new Map(), subagentChecklists: new Set(), toolUseCache: {}, emittedToolCalls: new Set(),
    liveBackgroundTasks: new Map(), background: new SessionBackgroundWork(sessionId),
    emittedAssistantText: false, owedTrailingIdles: 0, messageIdToUuid: new Map(),
    sessionFailureState: { epoch: randomUUID(), revisions: new Map(), active: new Map() },
    promptSuggestions: PromptSuggestions.forClient({ meta: false, update: false }),
  }
  await agent.initialize({ protocolVersion: 1, clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false }, terminal: false,
    _meta: { terminal_output: true, terminal_output_delta: true },
  } })
  agent.sessions[sessionId] = session
  const answerAtPromptResponse = await agent
    .prompt({ sessionId, prompt: [{ type: "text", text: "Calculate the total" }] })
    .then(response => ({ stopReason: response.stopReason, chunks: [...chunks] }))
  await session.consumer
  return { answerAtPromptResponse, eventualChunks: chunks }
}

for (const [name, { overlap = false, resultOnly = false }] of [
  ["control: delivers a streamed follow-up answer once", {}],
  ["overlap: waits for the next follow-up if the tasks drain during an earlier request", { overlap: true }],
  ["resultOnly: delivers an answer carried only by the final follow-up result", { resultOnly: true }],
]) {
  test(name, async () => {
    const { answerAtPromptResponse, eventualChunks } = await replay(overlap, resultOnly)
    const chunks = [interim, answer]
    assert.deepEqual(answerAtPromptResponse, { stopReason: "end_turn", chunks })
    assert.deepEqual(eventualChunks, chunks)
  })
}
