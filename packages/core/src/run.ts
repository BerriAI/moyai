import { spawn, spawnSync } from "node:child_process"
import { Readable, Writable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import {
  client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type RequestPermissionResponse, type SessionUpdate, type StopReason,
} from "@agentclientprotocol/sdk"
import type { HarnessDefinition } from "./harness.js"
import type { BeforeResult, HookRunner } from "./hooks.js"

export type RunOptions = {
  /** Id of a harness added with `moyai.harness()`. */
  harness: string
  model: string
  prompt: string
  /** Directory the harness runs in. Core does not isolate it. */
  workspace: string
}

/** ACP session updates as the harness sent them, then one `done`. */
export type RunEvent =
  | { type: "update"; update: SessionUpdate }
  | { type: "done"; stopReason: StopReason }

export type Run = {
  /** The turn starts when iteration starts. Leaving the loop early stops the harness. */
  events: AsyncIterable<RunEvent>
}

/** A turn, as before("turn") and after("turn") hooks see it. */
export type TurnPayload = {
  harness: string
  model: string
  workspace: string
  /** What the agent is asked. A before hook may rewrite it; after hooks keep what was asked. */
  prompt: string
  /** A before hook may add instructions. They go to the agent ahead of the prompt. */
  instructions?: string[]
  /** Only after("turn") hooks get this: how the turn ended, and its reply so far or why it failed. */
  result?: { status: "completed" | "failed" | "interrupted"; text: string }
}

/** A tool call the harness asked permission for, as before("tool") hooks see it. */
export type ToolPayload = {
  toolCallId: string
  title?: string
  kind?: string
  input?: unknown
}

export type RunPayloads = { turn: TurnPayload; tool: ToolPayload }
export type RunHooks = HookRunner<RunPayloads>

function blockedBy(what: string, { hook, reason, error }: Extract<BeforeResult<unknown>, { blocked: true }>): Error {
  const why = error instanceof Error && error.message ? error.message : reason === "timeout" ? "it timed out" : "it failed"
  return new Error(`${what} blocked by hook "${hook}": ${why}`, { cause: error })
}

/**
 * One agent turn with its hooks. before("turn") hooks run first and fail closed: a throw or timeout
 * means the harness never starts. after("turn") hooks run last, however the turn ended, and fail open.
 * A permission request is allowed only when a before("tool") hook is set (`hasToolPolicy`) and none blocks it.
 */
export async function* runTurn(
  harness: HarnessDefinition, options: RunOptions, gateway: Record<string, string>, hooks: RunHooks, hasToolPolicy: () => boolean,
): AsyncGenerator<RunEvent> {
  const asked: TurnPayload = { harness: harness.id, model: options.model, workspace: options.workspace, prompt: options.prompt }
  let status: NonNullable<TurnPayload["result"]>["status"] = "interrupted"
  let text = ""
  try {
    // A copy, so a hook that edits the turn in place cannot change what after hooks are told was asked.
    const before = await hooks.runBefore("turn", { ...asked })
    if (before.blocked) throw blockedBy("Turn", before)
    const { prompt, instructions } = before.payload ?? {}
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("Turn blocked by its hooks: they left no prompt")
    if (instructions !== undefined && !(Array.isArray(instructions) && instructions.every(line => typeof line === "string"))) {
      throw new Error("Turn blocked by its hooks: instructions must be a list of strings")
    }
    // Core cannot send a changed tool call back to the harness, so a hook that changes one has not
    // approved what will run. That call is refused.
    const allowTool = async (tool: ToolPayload, stop: AbortSignal) => {
      if (!hasToolPolicy()) return false
      const verdict = await hooks.runBefore("tool", structuredClone(tool), stop)
      return !verdict.blocked && isDeepStrictEqual(verdict.payload, tool)
    }
    const turn = { ...options, prompt: [...(instructions ?? []), prompt].filter(Boolean).join("\n\n") }
    for await (const event of harnessTurn(harness, turn, gateway, allowTool)) {
      if (event.type === "done") status = event.stopReason === "cancelled" ? "interrupted" : "completed"
      else if (event.update.sessionUpdate === "agent_message_chunk" && event.update.content.type === "text") text += event.update.content.text
      yield event
    }
  } catch (error) {
    status = "failed"
    text = error instanceof Error ? error.message : String(error)
    throw error
  } finally {
    await hooks.runAfter("turn", { ...asked, result: { status, text } })
  }
}

const STDERR_TAIL = 2000
const METHOD_NOT_FOUND = -32601
const EXIT_GRACE_MS = 1000
/** Events held for a slow reader before core stops reading from the harness. */
const QUEUE_LIMIT = 1000
const PARENT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const

/** Adapters send the useful part of an ACP error in data.details, not in the message. */
function describe(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error))
  const details = error instanceof RequestError && (error.data as { details?: unknown } | undefined)?.details
  return typeof details === "string" ? new Error(`${error.message}: ${details}`, { cause: error }) : error
}

/**
 * Starts the harness, sends the prompt and streams what it does. No sandbox and no crash recovery.
 * `gateway` holds the variables that point the harness at the model gateway.
 */
async function* harnessTurn(
  harness: HarnessDefinition, options: RunOptions, gateway: Record<string, string>, allowTool: (tool: ToolPayload, stop: AbortSignal) => Promise<boolean>,
): AsyncGenerator<RunEvent> {
  const child = spawn(harness.launch.executable, harness.launch.args, {
    cwd: options.workspace,
    // The caller's environment wins over the harness's defaults, as the registry promises.
    env: { ...harness.env, ...process.env, ...gateway },
    stdio: ["pipe", "pipe", "pipe"],
    // Its own process group, so stopping the turn also stops whatever the harness started.
    detached: process.platform !== "win32",
  })
  const gone = new Promise<void>(resolve => { child.once("exit", () => resolve()); child.once("error", () => resolve()) })
  const signal = (name: NodeJS.Signals) => {
    try {
      if (child.pid === undefined) return
      if (process.platform !== "win32") process.kill(-child.pid, name)
      // Windows has no process groups to signal, and a harness that exits first would leave what it started.
      // taskkill /T ends the whole tree at once, and running it to completion means it finishes before this process can exit.
      // If taskkill cannot run, such as when it is not on PATH, at least stop the harness itself.
      else if (spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).status !== 0) child.kill(name)
    } catch { /* already gone */ }
  }
  // The harness is outside this process's group, so Ctrl-C or an exit here would leave it running.
  const onExit = () => signal("SIGKILL")
  const onSignal = (name: NodeJS.Signals) => {
    signal("SIGKILL")
    process.off(name, onSignal)
    // Nobody else handles the signal, so finish what it asked for.
    if (process.listenerCount(name) === 0) process.kill(process.pid, name)
  }
  process.once("exit", onExit)
  for (const name of PARENT_SIGNALS) process.on(name, onSignal)
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL) })
  // A harness that dies mid-write is reported through `exited` below.
  child.stdin.on("error", () => {})

  // Events wait here until the consumer asks for them.
  const queue: RunEvent[] = []
  let failure: Error | undefined
  let stopped = false
  // Aborts when the turn stops, so a hook still deciding on a tool call is told to give up.
  const stop = new AbortController()
  let wake = () => {}
  let drained = () => {}
  let held = false
  let lastOutput = Date.now()
  const push = (event: RunEvent) => { queue.push(event); wake() }
  // A full queue stops this stream, which fills the pipe and makes the harness wait for the reader.
  const paced = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      held = true
      while (queue.length >= QUEUE_LIMIT && !stopped) await new Promise<void>(resolve => { drained = resolve })
      held = false
      lastOutput = Date.now()
      controller.enqueue(chunk)
    },
  })

  const exited = new Promise<never>((_, reject) => {
    child.once("error", error => reject(new Error(`Could not start harness '${harness.id}': ${error.message}`)))
    child.once("exit", (code, killedBy) => {
      const fail = () => reject(new Error(
        `Harness '${harness.id}' exited with code ${code ?? killedBy} before the turn finished${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
      ))
      // Its output is complete at "close", and all of it has been read once the connection closes.
      child.once("close", () => void connection.closed.then(fail))
      // A worker it left behind can hold the pipes open, so also stop once the output has gone quiet.
      // A reader that is holding the stream back has not seen the output yet, so that is not quiet.
      const quiet = () => setTimeout(() => (held || Date.now() - lastOutput < EXIT_GRACE_MS ? quiet() : fail()), EXIT_GRACE_MS).unref()
      quiet()
    })
  })

  // What the harness has said about each tool call so far.
  const tools = new Map<string, ToolPayload>()
  const describeTool = ({ toolCallId, title, kind, rawInput }: { toolCallId: string; title?: string | null; kind?: string | null; rawInput?: unknown }) => {
    const tool: ToolPayload = {
      ...tools.get(toolCallId), toolCallId,
      ...(title && { title }), ...(kind && { kind }),
      // A request can carry null input for a call whose input an earlier update gave.
      ...(rawInput != null && { input: rawInput }),
    }
    tools.set(toolCallId, tool)
    // A deep copy, so a hook that edits the input cannot change what the next hook run is shown.
    return structuredClone(tool)
  }

  const connection = client({ name: "moyai-core" })
    .onNotification(methods.client.session.update, ({ params }) => {
      const { update } = params
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") describeTool(update)
      push({ type: "update", update })
    })
    // Core has no sandbox, so nothing is allowed unless a before("tool") hook is there to decide.
    .onRequest(methods.client.session.requestPermission, async ({ params }): Promise<RequestPermissionResponse> => {
      // The request may carry only the id of a call an earlier update described, so the hook gets both.
      // A turn that was stopped while the hooks were deciding allows nothing.
      const allowed = await allowTool(describeTool(params.toolCall), stop.signal) && !stopped
      // One-time answers only: a remembered "always" would let later calls skip the hooks. Without one the request is cancelled.
      const option = params.options.find(candidate => candidate.kind === (allowed ? "allow_once" : "reject_once"))
      return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), (Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>).pipeThrough(paced)))

  const drive = async (): Promise<StopReason> => {
    const { agent } = connection
    await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })
    const { sessionId, configOptions } = await agent.request(methods.agent.session.new, { cwd: options.workspace, mcpServers: [] })
    const model = configOptions?.find(option => option.category === "model")
    if (model) {
      await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: model.id, value: options.model })
    } else {
      // Older adapters take the model here. One that takes it nowhere keeps its own default.
      await agent.request("session/set_model", { sessionId, modelId: options.model }).catch(error => {
        if (!(error instanceof RequestError) || error.code !== METHOD_NOT_FOUND) throw error
      })
    }
    const result = await agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: options.prompt }] })
    return result.stopReason
  }
  // The pipe closes just before the process reports its exit. Wait for the exit so the error says why.
  const turn = drive().catch(async error => {
    if (connection.signal.aborted) await Promise.race([exited, delay(EXIT_GRACE_MS, undefined, { ref: false })])
    throw error
  })
  void Promise.race([turn, exited]).then(
    stopReason => push({ type: "done", stopReason }),
    error => { failure = describe(error); wake() },
  )

  try {
    for (;;) {
      if (queue.length === 0 && !failure) await new Promise<void>(resolve => { wake = resolve })
      while (queue.length > 0) {
        const event = queue.shift()!
        drained()
        yield event
        if (event.type === "done") return
      }
      if (failure) throw failure
    }
  } finally {
    stopped = true
    stop.abort(new Error("The turn stopped"))
    drained()
    connection.close()
    try {
      // Ask the whole group to stop, give it a moment, then force whatever is left.
      signal("SIGTERM")
      await Promise.race([gone, delay(EXIT_GRACE_MS, undefined, { ref: false })])
      signal("SIGKILL")
      await gone
    } finally {
      // Kept until here, so an interrupt during the wait above still stops the harness.
      process.off("exit", onExit)
      for (const name of PARENT_SIGNALS) process.off(name, onSignal)
    }
  }
}
