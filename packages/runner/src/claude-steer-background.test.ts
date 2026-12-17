import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { after, before, describe, it } from "node:test"
import { promisify } from "node:util"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge } from "./acp-bridge.js"
import { TurnSteering } from "./steering.js"

// A Claude Code CLI test double speaking the SDK's stream-json protocol: one
// turn that runs one foreground Bash command. The real CLI delivers a steered
// message (priority next) only at a tool boundary; the `background_tasks`
// control request moves the running command to the background — the tool call
// answers with a synthetic "manually backgrounded" result, the command runs
// on, and its completion later arrives as a task_notification that wakes the
// model for a follow-up cycle. Scenario controls via env:
//   FAKE_CLI_LOG            JSONL log of notable events for assertions
//   FAKE_OUTPUT_FILE        where the command's output file is written
//   FAKE_COMMAND_MS         foreground runtime before the command ends on its own
//   FAKE_BACKGROUND_MS      runtime left after a promotion to the background
//   FAKE_EXIT_CODE          the command's exit code (nonzero -> status failed)
//   FAKE_IGNORE_BACKGROUND  reply success to background_tasks but promote
//                           nothing (the command already finished: it
//                           "matched no foreground task")
const fakeClaudeCli = (initialize: string, settings: string) => `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"

if (process.argv.includes("--version")) { console.log("2.1.347 (Claude Code)"); process.exit(0) }
if (process.argv.includes("auth")) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }))
  process.exit(0)
}

const log = entry => process.env.FAKE_CLI_LOG && appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify(entry) + "\\n")
const send = frame => process.stdout.write(JSON.stringify(frame) + "\\n")
const SESSION = randomUUID()
const MODEL = "fake-model"
const EXIT = Number(process.env.FAKE_EXIT_CODE ?? "0")
const COMMAND_MS = Number(process.env.FAKE_COMMAND_MS ?? "8000")
const BACKGROUND_MS = Number(process.env.FAKE_BACKGROUND_MS ?? "700")
const OUTPUT_FILE = process.env.FAKE_OUTPUT_FILE ?? ""
const OUTPUT = "line1\\nBOOM\\n"
const STATUS = EXIT === 0 ? "completed" : "failed"
const TOOL_USE = "toolu_fake_command"
const TASK = "task-fake-1"

const base = () => ({ uuid: randomUUID(), session_id: SESSION })
const state = s => send({ type: "system", subtype: "session_state_changed", state: s, ...base() })
const usage = { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1,
  output_tokens_details: { thinking_tokens: 0 }, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: "standard", cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  iterations: [], speed: "standard", fallback_credit: null }
const assistantText = text => send({ type: "assistant", message: { model: MODEL, id: "msg_" + randomUUID().slice(0, 8),
  type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: null, usage },
  parent_tool_use_id: null, ...base() })
const result = userMessageUuid => send({ type: "result", subtype: "success", is_error: false, duration_ms: 10,
  duration_api_ms: 10, num_turns: 1, result: "", stop_reason: "end_turn", terminal_reason: "completed",
  total_cost_usd: 0, usage, modelUsage: {}, model_usage_since_last_result: {}, permission_denials: [],
  subagent_stats: { spawned: 0, requested: { background: 0, foreground: 0, unset: 0 }, started_in_background: 0,
    max_depth: 0, spawned_by_subagents: 0, completed: 0, failed: 0, killed: { parent: 0, user: 0, system: 0 },
    refused: { depth_limit: 0, concurrency_limit: 0, budget: 0 }, by_type: {} },
  safety_stops: 0, api_error_status: null, queued_turn_count: 0, result_index: 0,
  ...(userMessageUuid ? { user_message_uuid: userMessageUuid, user_message_uuids: [userMessageUuid] } : {}), ...base() })
const init = () => send({ type: "system", subtype: "init", cwd: process.cwd(), tools: ["Task", "Bash", "Read"],
  mcp_servers: [], model: MODEL, permissionMode: "auto", slash_commands: [], apiKeySource: "ANTHROPIC_API_KEY",
  claude_code_version: "2.1.347", output_style: "default", agents: [], ...base() })

let promptUuid
let steerQueue = []
let commandState = "idle" // idle | foreground | backgrounded | done
let finishTimer

const summary = () => STATUS === "completed"
  ? \`Background command "fake" completed (exit code \${EXIT})\`
  : \`Background command "fake" failed with exit code \${EXIT}\`

function drainSteers() {
  for (const steer of steerQueue.splice(0)) {
    assistantText(\`STEERWORD:\${steer.text}\`)
    // A separate message, as the real model answers: it also closes the
    // steered reply's segment for hosts that group text by message.
    assistantText("Waiting for the backgrounded command to finish.")
    result(steer.uuid)
    state("idle")
  }
}

function startTurn(message) {
  promptUuid = message.uuid
  state("running")
  init()
  // The CLI replays a queued prompt's echo back in submission order.
  send({ ...message, isReplay: true })
  send({ type: "assistant", message: { model: MODEL, id: "msg_use", type: "message", role: "assistant",
    content: [{ type: "tool_use", id: TOOL_USE, name: "Bash",
      input: { command: "echo line1 && sleep 9999 && echo BOOM && exit " + EXIT, description: "fake command" },
      caller: { type: "direct" } }], stop_reason: null, usage }, parent_tool_use_id: null, ...base() })
  send({ type: "system", subtype: "task_started", task_id: TASK, run_id: "run-1", tool_use_id: TOOL_USE,
    description: "fake command", is_backgrounded: false, task_type: "local_bash", ...base() })
  commandState = "foreground"
  finishTimer = setTimeout(finishForeground, COMMAND_MS)
}

function endTask() {
  commandState = "done"
  writeFileSync(OUTPUT_FILE, OUTPUT + \`\\n[exited with code \${EXIT}]\\n\`)
  send({ type: "system", subtype: "task_updated", task_id: TASK, run_id: "run-1",
    patch: { status: STATUS, end_time: Date.now() }, ...base() })
  send({ type: "system", subtype: "task_notification", task_id: TASK, run_id: "run-1", tool_use_id: TOOL_USE,
    status: STATUS, output_file: OUTPUT_FILE, summary: summary(), duration_ms: COMMAND_MS, ...base() })
}

function finishForeground() {
  // The command ran to its end in the foreground: the ordinary tool result.
  log({ event: "command_finished", mode: "foreground" })
  endTask()
  send({ type: "user", message: { role: "user", content: [{ tool_use_id: TOOL_USE, type: "tool_result",
    content: OUTPUT, is_error: EXIT !== 0 }] }, parent_tool_use_id: null,
    tool_use_result: { stdout: OUTPUT, stderr: "", interrupted: false, isImage: false }, ...base() })
  const steered = steerQueue.splice(0)
  for (const steer of steered) assistantText(\`STEERWORD:\${steer.text}\`)
  assistantText(\`The command finished with exit code \${EXIT}.\`)
  result(steered.at(-1)?.uuid ?? promptUuid)
  state("idle")
}

function background() {
  clearTimeout(finishTimer)
  commandState = "backgrounded"
  log({ event: "backgrounded" })
  send({ type: "system", subtype: "task_updated", task_id: TASK, run_id: "run-1",
    patch: { is_backgrounded: true }, ...base() })
  send({ type: "user", message: { role: "user", content: [{ tool_use_id: TOOL_USE, type: "tool_result",
    content: \`Command was manually backgrounded by user with ID: \${TASK}. Output is being written to: \${OUTPUT_FILE}.\`,
    is_error: false }] }, parent_tool_use_id: null,
    tool_use_result: { stdout: "", stderr: "", interrupted: false, isImage: false,
      backgroundTaskId: TASK, backgroundOutputPath: OUTPUT_FILE }, ...base() })
  drainSteers()
  finishTimer = setTimeout(finishBackgrounded, BACKGROUND_MS)
}

function finishBackgrounded() {
  log({ event: "command_finished", mode: "background" })
  endTask()
  // The notification wakes the model for a follow-up cycle.
  state("running")
  assistantText(\`The background command finished with exit code \${EXIT}.\`)
  result(null)
  state("idle")
}

createInterface({ input: process.stdin }).on("line", line => {
  let frame
  try { frame = JSON.parse(line) } catch { return }
  if (frame.type === "control_request") {
    const subtype = frame.request?.subtype
    log({ event: "control_request", subtype })
    const respond = response => send({ type: "control_response",
      response: { subtype: "success", request_id: frame.request_id, response } })
    switch (subtype) {
      case "initialize":
        return respond({ ...${initialize}, pid: process.pid })
      case "get_settings":
        return respond(${settings})
      case "get_task_output":
        return respond({ output: "", total_bytes: 0, truncated: false, task_id: frame.request?.task_id })
      case "generate_session_title":
        return respond({ title: "fake session" })
      case "background_tasks":
        if (commandState === "foreground" && process.env.FAKE_IGNORE_BACKGROUND !== "1") {
          respond({})
          return background()
        }
        return respond({})
      default:
        return respond({})
    }
  }
  if (frame.type === "user") {
    if (frame.priority === "next" || frame.priority === "now" || frame.priority === "later") {
      const content = frame.message?.content
      const text = Array.isArray(content)
        ? content.filter(block => block.type === "text").map(block => block.text).join("") : String(content ?? "")
      log({ event: "steer_received", commandState })
      steerQueue.push({ uuid: frame.uuid, text: text.slice(0, 24) })
      // With no tool boundary ahead (idle, or the command already moved to the
      // background), the queued message runs as a cycle of its own right away.
      if (commandState !== "foreground") {
        state("running")
        drainSteers()
      }
      return
    }
    log({ event: "prompt_received" })
    startTurn(frame)
  }
})
`

// The initialize/get_settings payloads mirror what Claude Code 2.1.347 answers
// (captured live); the adapter validates several of their fields at session
// start.
const INITIALIZE_RESPONSE = {
  commands: [], agents: [], output_style: "default", available_output_styles: ["default"],
  user_output_styles_dir: "/nonexistent", models: [{
    value: "default", resolvedModel: "fake-model", displayName: "Fake", description: "",
    supportsEffort: false, supportedEffortLevels: [], supportsAdaptiveThinking: false,
    supportsFastMode: false, supportsAutoMode: false, supportsThinkingOff: false,
  }],
  account: { tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
  claude_code_version: "2.1.347", current_permission_mode: "auto", hooks_applied: true,
  hook_on_failure_supported: true, hooks_when_unanswered_kept: 0, other_hook_ask_outranks_host: true,
  feedback_mode: { kind: "bundle" }, analytics_disabled: true, sandbox_enabled: false,
  remote_control_auto_enable: false, remote_control_auto_connect_default: false, remote_control_available: false,
  remote_control_auto_on_by_default: false, ide_rc_auto_enable_gate: true, fast_mode_state: "off",
  fast_mode_disabled_reason: "sdk_opt_in_required", session_state: "idle", capabilities: [],
}
const GET_SETTINGS_RESPONSE = {
  effective: {}, sources: [], served_settings_state: "ineligible",
  applied: { model: "fake-model", effort: null, advisor: null, ultracode: false, ultracodeRequested: false,
    ultracodeAvailable: false, ultrathinkAvailable: false, outsideFileToolReadsBlocked: false,
    outsideFileToolWritesBlocked: false, outsideBlocksCountLaunchFoldersOnly: false,
    launchEnvLeftOwnFilesInPlace: true, apiProvider: "firstParty" },
}

describe("Claude steering backgrounds the running foreground command", () => {
  let root: string
  let adapterDir: string
  const originalPath = process.env.PATH
  const claudeHarness = DEFAULT_HARNESSES.find(harness => harness.command === "claude-code-acp")!

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "moyai-claude-steer-"))
    const packaged = join(createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/package.json"), "..")
    // The sandbox image recipe: the published adapter, the repo patch, the two
    // Moyai helper modules (see Dockerfile).
    adapterDir = join(root, "node_modules", "@agentclientprotocol", "claude-agent-acp")
    await cp(packaged, adapterDir, { recursive: true, dereference: true })
    const patchFile = new URL("../claude-acp-0.118.0.patch", import.meta.url).pathname
    await promisify(execFile)("patch", ["-p1", "--forward", "--fuzz=0", "-i", patchFile], { cwd: adapterDir })
    for (const helper of ["prepared-mcp", "steer-background"]) {
      await cp(new URL(`claude-acp-${helper}.mjs`, import.meta.url).pathname,
        join(adapterDir, "dist", "v1", `moyai-${helper}.mjs`))
    }
    // The adapter copy resolves its dependencies through this node_modules.
    const installed = new URL("../../../node_modules/", import.meta.url).pathname
    for (const dependency of ["@agentclientprotocol/sdk", "@anthropic-ai/claude-agent-sdk", "diff", "zod"]) {
      const link = join(root, "node_modules", dependency)
      await mkdir(join(link, ".."), { recursive: true })
      await symlink(join(installed, dependency), link, "dir").catch(() => {})
    }
    const bin = join(root, "bin")
    await mkdir(bin)
    await writeFile(join(bin, "claude-code-acp"),
      `#!/bin/sh\nexec "${process.execPath}" "${join(adapterDir, "dist", "index.js")}" "$@"\n`, { mode: 0o700 })
    await writeFile(join(root, "fake-claude.mjs"),
      fakeClaudeCli(JSON.stringify(INITIALIZE_RESPONSE), JSON.stringify(GET_SETTINGS_RESPONSE)), { mode: 0o700 })
    await mkdir(join(root, "workspace"))
    process.env.PATH = [bin, originalPath].filter(Boolean).join(delimiter)
  })

  after(async () => {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    await rm(root, { recursive: true, force: true })
  })

  function request(runId: string, env: Record<string, string>) {
    return RunnerTurnRequestSchema.parse({
      sessionId: "claude-steer-session", runId, writerEpoch: 1, prompt: "run the command", harness: claudeHarness,
      modelId: "fake-model", gatewayBaseUrl: "http://127.0.0.1:9/v1", gatewayApiKey: randomUUID(),
      streamMessages: true,
      attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": "claude-steer-session",
        "x-moyai-run-id": runId, "x-moyai-harness-id": claudeHarness.id },
      env: {
        CLAUDE_CODE_EXECUTABLE: join(root, "fake-claude.mjs"),
        FAKE_CLI_LOG: join(root, `${runId}.log.jsonl`),
        FAKE_OUTPUT_FILE: join(root, `${runId}.output`),
        ...env,
      },
    })
  }

  async function runSteeredTurn(req: ReturnType<typeof request>, steers: string[]) {
    const bridge = new AcpBridge()
    const steering = new TurnSteering(req)
    const events: RunnerStreamEvent[] = []
    const outcomes: string[] = []
    let steered = false
    try {
      await bridge.runTurn({ ...req, steering }, join(root, "workspace"), new AbortController().signal, event => {
        events.push(event)
        if (event.type === "tool_call" && !steered) {
          steered = true
          void (async () => {
            for (const [index, text] of steers.entries()) {
              outcomes.push(await steering.submit(String(index + 1), text))
              // Let a steered reply land before the next steer goes out.
              await new Promise(resolve => setTimeout(resolve, 400))
            }
          })()
        }
      })
    } finally {
      await bridge.close()
    }
    return { events, outcomes }
  }

  async function cliEvents(runId: string) {
    return (await readFile(join(root, `${runId}.log.jsonl`), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as { event: string; subtype?: string; mode?: string })
  }

  it("delivers the steer before the command ends and lands its real exit and output in the turn", { timeout: 60_000 }, async () => {
    const { events, outcomes } = await runSteeredTurn(
      request("promoted", { FAKE_EXIT_CODE: "3", FAKE_COMMAND_MS: "30000", FAKE_BACKGROUND_MS: "700" }),
      ["steer me"])
    assert.deepEqual(outcomes, ["injected"])
    const messages = events.flatMap(event => event.type === "message" ? [event.text] : [])
    const steerAt = events.findIndex(event => event.type === "message" && event.text.includes("STEERWORD"))
    const results = events.flatMap((event, index) => event.type === "tool_result" ? [{ event, index }] : [])
    // Exactly one command result: the synthetic "backgrounded" answer must not
    // close the call — its real outcome does.
    assert.equal(results.length, 1)
    const [{ event: toolResult, index: resultAt }] = results
    assert.ok(steerAt >= 0, `steered reply missing from ${JSON.stringify(messages)}`)
    assert.ok(steerAt < resultAt,
      `steered reply (event ${steerAt}) must precede the command's result (event ${resultAt}): the command must not block the steer`)
    // The CLI received the steer while the command still ran (the injected
    // message and the promotion control race on the CLI's stdin, so either
    // order is sound — "done" would mean the steer waited the command out).
    const promotedCli = await cliEvents("promoted")
    const steerEntry = promotedCli.find(entry => entry.event === "steer_received") as { commandState?: string } | undefined
    assert.ok(steerEntry && steerEntry.commandState !== "done", JSON.stringify(steerEntry))
    assert.equal(toolResult.isError, true)
    assert.equal(toolResult.details?.exitCode, 3)
    assert.match(toolResult.details?.output ?? "", /BOOM/)
    assert.match(toolResult.details?.output ?? "", /\[exited with code 3\]/)
    // The command ended once, in the background, after the steer was answered.
    const cli = await cliEvents("promoted")
    assert.deepEqual(cli.filter(entry => entry.event === "backgrounded").length, 1)
    assert.deepEqual(cli.filter(entry => entry.event === "command_finished").map(entry => entry.mode), ["background"])
    // The completion follow-up landed in the same turn, after the real result.
    const followupAt = events.findIndex(event => event.type === "message" && /finished with exit code 3/.test(event.text))
    assert.ok(followupAt > resultAt, "the follow-up must land in the same turn, after the command's result")
    assert.equal(events.at(-1)?.type, "complete")
  })

  it("answers repeated steers without restarting the command or duplicating its completion", { timeout: 60_000 }, async () => {
    const { events, outcomes } = await runSteeredTurn(
      request("repeated", { FAKE_EXIT_CODE: "0", FAKE_COMMAND_MS: "30000", FAKE_BACKGROUND_MS: "1600" }),
      ["first steer", "second steer"])
    assert.deepEqual(outcomes, ["injected", "injected"])
    const messages = events.flatMap(event => event.type === "message" ? [event.text] : [])
    assert.equal(messages.filter(text => text.includes("STEERWORD")).length, 2, JSON.stringify(messages))
    const results = events.filter(event => event.type === "tool_result")
    assert.equal(results.length, 1)
    assert.equal(results[0].details?.exitCode, 0)
    const cli = await cliEvents("repeated")
    assert.equal(cli.filter(entry => entry.event === "backgrounded").length, 1)
    assert.deepEqual(cli.filter(entry => entry.event === "command_finished").map(entry => entry.mode), ["background"])
    assert.equal(events.at(-1)?.type, "complete")
  })

  it("leaves a command that finishes as the steer arrives with its ordinary result", { timeout: 60_000 }, async () => {
    // The CLI answers the promotion request but the command already ended:
    // nothing is backgrounded, the ordinary result stands, nothing restarts.
    const { events, outcomes } = await runSteeredTurn(
      request("race", { FAKE_EXIT_CODE: "0", FAKE_COMMAND_MS: "600", FAKE_IGNORE_BACKGROUND: "1" }),
      ["late steer"])
    assert.deepEqual(outcomes, ["injected"])
    const results = events.filter(event => event.type === "tool_result")
    assert.equal(results.length, 1)
    assert.equal(results[0].isError, false)
    const messages = events.flatMap(event => event.type === "message" ? [event.text] : [])
    assert.equal(messages.filter(text => text.includes("STEERWORD")).length, 1, JSON.stringify(messages))
    const cli = await cliEvents("race")
    assert.equal(cli.filter(entry => entry.event === "backgrounded").length, 0)
    assert.deepEqual(cli.filter(entry => entry.event === "command_finished").map(entry => entry.mode), ["foreground"])
    assert.equal(events.at(-1)?.type, "complete")
  })

  it("is the adapter version and recipe the sandbox image installs", async () => {
    const dockerfile = await readFile(new URL("../../../Dockerfile", import.meta.url), "utf8")
    const manifest = JSON.parse(await readFile(join(adapterDir, "package.json"), "utf8")) as { version: string }
    assert.ok(dockerfile.includes(`@agentclientprotocol/claude-agent-acp@${manifest.version}`),
      `Dockerfile must install the claude-agent-acp version this regression test drives (${manifest.version})`)
    assert.ok(dockerfile.includes("claude-acp-steer-background.mjs"),
      "Dockerfile must copy the steer-background helper next to the patched adapter")
  })
})
