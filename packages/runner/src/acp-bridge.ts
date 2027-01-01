import { AsyncLocalStorage } from "node:async_hooks"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { access, constants, lstat, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import { Readable, Writable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util"
import { context, SpanKind, SpanStatusCode, trace, type Context, type Span } from "@opentelemetry/api"
import {
  client, methods, ndJsonStream, PROTOCOL_VERSION,
  type AgentCapabilities, type ClientConnection, type McpServer, type SessionConfigOption,
  type InitializeResponse, type NewSessionResponse, type PromptResponse, type RequestPermissionRequest, type RequestPermissionResponse,
  type SessionNotification, type SystemPrompt, type ToolCall, type ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable"
import {
  applyModelPolicy, DEFAULT_HARNESSES, harnessDefaults, hasVisibleText, joinTextSegments, moyaiApiErrorStatus, PLAN_LIMITS, safeManagementErrorDetail, supportsLocalHarnessAuth, THOUGHT_STREAM_LIMITS, TOOL_ACTIVITY_LIMITS,
  isMcpArgumentParseFailure, safeMcpErrorDetail, skillManagementErrorClass, skillManagementErrorClasses,
  TOOL_ERROR_CLASS_PREFIX, TOOL_UNAVAILABLE_ERROR_CLASS,
  type PlanEntry, type RunnerStreamEvent, type RunnerTurnRequest, type ToolActivityDetails,
} from "@moyai/shared"
import { computerToolName } from "./computer/events.js"
import { MOYAI_PRODUCT_PROMPT } from "./product-prompt.js"
import { backgroundWaitInstructions, watchRejectionRule } from "./background-wait.js"
import { cgroupConcurrencyEnv, readCgroupCpuQuota } from "./cgroup-limits.js"
import { AcpRelay, ALL_DEPLOYMENTS_IN_COOLDOWN, type AcpRelaySession } from "./acp-relay.js"
import { GitHubCredentialLease, hasGitHubCredentials, withGitHubCredentialFile, withGitHubCredentials, withoutGitHubCredentials, type GitHubTurnFiles } from "./github-credentials.js"
import { configuredRelay, configuredServer } from "./relay.js"
import { agentDirectoryMode, agentFileMode, agentIsolation, isolatedHarness, signalIsolatedHarness } from "./agent-isolation.js"
import { addRedactedSecret, getRunnerTracer, injectRunnerTraceHeaders, redactRunnerText, redactRunnerTextPrefix, withRedactedSecrets, withRunnerSpan } from "./telemetry.js"
import { invalidArgumentFields, isCancelledToolClass, readBrowserFailure, readBuiltinToolErrorClass, readPiInvalidArguments, readToolErrorClass } from "./tool-errors.js"
import { isNetworkError, isNetworkStatus } from "./network-errors.js"
import type { InputImage } from "./attachments.js"
import type { TurnSteering } from "./steering.js"

const PRODUCT_SYSTEM_PROMPT: SystemPrompt = {
  mode: "append",
  content: [{ type: "text", text: MOYAI_PRODUCT_PROMPT }],
}

function productSystemPromptField(capabilities: AgentCapabilities | undefined): { systemPrompt?: SystemPrompt } {
  return capabilities?.sessionCapabilities?.systemPrompt ? { systemPrompt: PRODUCT_SYSTEM_PROMPT } : {}
}

const REUSABLE_HARNESS_COMMANDS = new Set(["claude-agent-acp", "claude-code-acp", "codex-acp"])
const ACP_HEALTH_TIMEOUT_MS = 750

const TRUNCATED = "\n[… truncated]"
const MAX_ACTIVE_TOOLS = 128
const MAX_TOOL_CONTENT_BLOCKS = 64
const DEFAULT_TOOL_UPDATE_INTERVAL_MS = 250
const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 60_000
const THOUGHT_FLUSH_INTERVAL_MS = 250
// Claude Code records a blank reply in its history as this text, so on later
// turns the model can repeat it as an answer. It always means "nothing to say".
const CLAUDE_BLANK_PLACEHOLDER = "No response requested."
const MAX_RAW_THOUGHT_BYTES = THOUGHT_STREAM_LIMITS.maxBytes * 2

function stripActivityControls(value: string) {
  return stripVTControlCharacters(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
}

function plainActivityText(value: string, truncated = false) {
  return redactRunnerText(stripActivityControls(value), undefined, truncated)
}

function truncateActivity(text: string, limit: number, truncated = false) {
  if (!truncated && Buffer.byteLength(text) <= limit) return text
  let end = 0
  let remaining = limit - Buffer.byteLength(TRUNCATED)
  for (const char of text) {
    remaining -= Buffer.byteLength(char)
    if (remaining < 0) break
    end += char.length
  }
  return text.slice(0, end) + TRUNCATED
}

function activityText(value: string, limit: number) {
  return truncateActivity(plainActivityText(value), limit)
}

function editActivityText(oldText: string | null, newText: string) {
  const before = oldText === null ? null : plainActivityText(oldText)
  const after = plainActivityText(newText)
  const limit = TOOL_ACTIVITY_LIMITS.editText
  if (Buffer.byteLength(before ?? "") <= limit && Buffer.byteLength(after) <= limit) {
    return { oldText: before, newText: after }
  }
  if (before === null || before === after) {
    return { oldText: before === null ? null : truncateActivity(before, limit), newText: truncateActivity(after, limit), truncated: true }
  }
  const length = Math.min(before.length, after.length)
  let prefix = 0
  while (prefix < length && before[prefix] === after[prefix]) prefix++
  let suffix = 0
  while (suffix < length - prefix && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++
  const leading = before.slice(Math.max(0, prefix - 256), prefix).split("\n").slice(-3).join("\n")
    .replace(/^[\uDC00-\uDFFF]/, "")
  const trailing = before.slice(before.length - suffix, before.length - suffix + Math.min(suffix, 256))
    .split("\n").slice(0, 3).join("\n").replace(/[\uD800-\uDBFF]$/, "")
  const window = (text: string) => truncateActivity(text.slice(prefix - leading.length, text.length - suffix + trailing.length), limit)
  return { oldText: window(before), newText: window(after), truncated: true }
}

function field(value: unknown, key: string): unknown {
  if (value && typeof value === "object" && key in value) return (value as Record<string, unknown>)[key]
}

function textField(value: unknown, key: string) {
  const candidate = field(value, key)
  if (typeof candidate === "string") return candidate
}

function integerField(value: unknown, key: string) {
  const candidate = field(value, key)
  if (typeof candidate === "number" && Number.isSafeInteger(candidate)) return candidate
}

const FAILURE_SIGNAL_WINDOW = 4096

export class ToolActivityOutput {
  private buffer?: Buffer
  private length = 0
  private truncated = false
  private streamedDelta = false
  private tail?: string

  constructor(retainTail = false) {
    if (retainTail) this.tail = ""
  }

  get failureTail() { return this.tail }

  append(data: string) {
    if (this.tail !== undefined) this.tail = (this.tail + data.slice(-FAILURE_SIGNAL_WINDOW)).slice(-FAILURE_SIGNAL_WINDOW)
    if (this.truncated || !data) return
    const limit = TOOL_ACTIVITY_LIMITS.output
    this.buffer ??= Buffer.alloc(limit)
    const written = this.buffer.write(data, this.length, limit - this.length)
    this.length += written
    this.truncated = data.length > written || Buffer.byteLength(data) > written
  }

  appendDelta(data: string) {
    this.streamedDelta = true
    this.append(data)
  }

  appendSnapshot(data: string, final: boolean) {
    const previous = this.buffer?.toString("utf8", 0, this.length) ?? ""
    const completedLines = previous.slice(0, previous.lastIndexOf("\n") + 1)
    // A producer that distinguishes the keys (it streamed terminal_output_delta
    // before) sends terminal_output only as a whole-output replacement, which
    // may not extend the streamed bytes: claude-agent-acp re-sends a foreground
    // command's result as a snapshot of the trimmed structured stdout. Only a
    // producer that uses terminal_output alone may mean it as a chunk.
    if (final || this.streamedDelta || (previous && data.startsWith(previous)) || (completedLines && data.startsWith(completedLines))) {
      this.length = 0
      this.truncated = false
      if (this.tail !== undefined) this.tail = ""
    }
    this.append(data)
  }

  appendStderr(data: string, final: boolean) {
    if (final && this.buffer && !this.truncated) {
      const previous = this.buffer.toString("utf8", 0, this.length)
      const next = data.slice(0, TOOL_ACTIVITY_LIMITS.output)
      // ACP leaves raw stderr untyped. Prefer the final snapshot unless
      // joining the chunks is needed to redact a credential at the boundary.
      if (redactRunnerText(previous + next) === redactRunnerText(previous) + redactRunnerText(next)) {
        this.appendSnapshot(data, true)
        return
      }
    }
    this.append(data)
  }

  preview(complete = true, unfinished = false) {
    if (!this.buffer) return
    const raw = this.buffer.toString("utf8", 0, this.length)
    const safe = plainActivityText(raw, this.truncated || !complete || unfinished)
    if (complete) return truncateActivity(safe, TOOL_ACTIVITY_LIMITS.output, this.truncated)
    const end = raw.endsWith("\r") && safe.endsWith("\n")
      ? safe.slice(0, -1).lastIndexOf("\n")
      : safe.lastIndexOf("\n")
    if (end >= 0) return truncateActivity(safe.slice(0, end + 1), TOOL_ACTIVITY_LIMITS.output)
  }
}

function appendBoundedText(stream: { output: string; truncated: boolean }, chunk: string, maxBytes: number) {
  if (!chunk) return stream.output
  const used = Buffer.byteLength(stream.output)
  if (used >= maxBytes) {
    stream.truncated = true
    return stream.output
  }
  const remaining = maxBytes - used
  if (Buffer.byteLength(chunk) <= remaining) return stream.output + chunk
  stream.truncated = true
  let end = 0
  let left = remaining
  for (const ch of chunk) {
    left -= Buffer.byteLength(ch)
    if (left < 0) break
    end += ch.length
  }
  return stream.output + chunk.slice(0, end)
}

function formatThought(rawText: string, truncated: boolean, terminal: boolean): string {
  const stable = rawText.replace(/(?:\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*(?:\x1b)?|[ -/]*)|\x9b[0-?]*[ -/]*|\x9d[^\x07\x1b\x9c]*(?:\x1b)?|[\ud800-\udbff])$/, "")
  const plain = stripActivityControls(stable)
  // A terminal flush gets no further chunks, so a trailing secret prefix is plain text, not a secret.
  const cleaned = terminal || truncated ? redactRunnerText(plain, undefined, truncated) : redactRunnerTextPrefix(plain)
  const limit = THOUGHT_STREAM_LIMITS.maxBytes
  if (truncated || Buffer.byteLength(cleaned) > limit) return truncateActivity(cleaned + TRUNCATED, limit)
  return cleaned
}

export function normalizePlanEntries(entries: unknown): PlanEntry[] {
  if (!Array.isArray(entries)) return []
  const normalized: PlanEntry[] = []
  for (const raw of entries) {
    if (normalized.length >= PLAN_LIMITS.entries) break
    if (!raw || typeof raw !== "object") continue
    const record = raw as Record<string, unknown>
    if (typeof record.content !== "string") continue
    const content = activityText(record.content.trim(), PLAN_LIMITS.content)
    if (!content) continue
    const status = record.status === "pending" || record.status === "in_progress" || record.status === "completed"
      ? record.status
      : "pending"
    const priority = record.priority === "high" || record.priority === "medium" || record.priority === "low"
      ? record.priority
      : undefined
    normalized.push(priority ? { content, status, priority } : { content, status })
  }
  return normalized
}

function terminalText(update: ToolCall | ToolCallUpdate, key: "terminal_output" | "terminal_output_delta") {
  const value = update._meta?.[key]
  if (textField(value, "terminal_id") === update.toolCallId) return textField(value, "data")
}

const CLAUDE_NON_EXECUTION_KINDS = new Set([
  "automode-blocked", "automode-unavailable", "automode-parsing-error", "permission-rule", "user-rejected",
])
const CLAUDE_PERMISSION_REASON_TYPES = new Set([
  "rule", "mode", "subcommandResults", "permissionPromptTool", "hook", "asyncAgent", "sandboxOverride",
  "workingDir", "safetyCheck", "classifier", "other",
])

function claudePermissionSpanAttributes(update: ToolCall | ToolCallUpdate) {
  const meta = update._meta?.claudeCode
  const kind = textField(meta, "nonExecutionKind")
  const reasonType = textField(field(meta, "toolResponse"), "decisionReasonType")
  return {
    ...(kind && CLAUDE_NON_EXECUTION_KINDS.has(kind) ? { "moyai.tool.permission.non_execution_kind": kind } : {}),
    ...(reasonType && CLAUDE_PERMISSION_REASON_TYPES.has(reasonType) ? { "moyai.tool.permission.decision_reason_type": reasonType } : {}),
  }
}

function terminalExit(update: ToolCall | ToolCallUpdate) {
  const exit = update._meta?.terminal_exit
  if (textField(exit, "terminal_id") === update.toolCallId) return exit
}

function isShellTool(update: ToolCall | ToolCallUpdate) {
  return update.kind === "execute" || update.name === "Bash" || textField(update._meta?.claudeCode, "toolName") === "Bash"
}

function claudePermissionDenial(update: ToolCall | ToolCallUpdate) {
  if (update.status !== "failed") return
  const meta = update._meta?.claudeCode
  const response = field(meta, "toolResponse")
  const kind = textField(meta, "nonExecutionKind")
  if (!textField(response, "decisionReasonType") && !textField(response, "decisionReason")
      && kind !== "permission-rule" && kind !== "user-rejected" && !kind?.startsWith("automode-")) return
  const blocks = Array.isArray(update.content) ? update.content : []
  for (const block of blocks.slice(0, MAX_TOOL_CONTENT_BLOCKS)) {
    if (block?.type !== "content" || block.content?.type !== "text") continue
    const text = block.content.text
    if (typeof text === "string" && text.trim()) {
      return activityText(text, TOOL_ACTIVITY_LIMITS.output)
    }
  }
  const reason = textField(response, "decisionReason") ?? textField(response, "message") ?? textField(meta, "userFeedback")
  if (reason) return activityText(reason, TOOL_ACTIVITY_LIMITS.output)
}

function pullRequestFailureOutput(update: ToolCall | ToolCallUpdate, name: string) {
  if (name !== "mcp__moyai__open_pull_request" &&
      textField(update._meta?.claudeCode, "toolName") !== "mcp__moyai__open_pull_request") return
  const blocks = Array.isArray(update.content) ? update.content : []
  for (const block of blocks.slice(0, MAX_TOOL_CONTENT_BLOCKS)) {
    if (block?.type !== "content" || block.content?.type !== "text") continue
    const text = block.content.text
    if (typeof text !== "string" || !text.trim()) continue
    const output = new ToolActivityOutput()
    output.append(text.startsWith("```\n") && text.endsWith("\n```") ? text.slice(4, -4) : text)
    const preview = output.preview()
    if (preview?.trim()) return preview
  }
}

type ToolFailureState = {
  details?: ToolActivityDetails; stderrBuffer?: ToolActivityOutput
}

function shellToolFailure(update: ToolCall | ToolCallUpdate, exitCode: number | undefined, signals: string[]) {
  const signal = textField(terminalExit(update), "signal")
  if (signal && /^SIG[A-Z0-9]+$/.test(signal)) {
    return { type: "Signal", reason: "command terminated by signal" }
  }
  if ((exitCode !== undefined && exitCode !== 0) || signals.some(text => /^Exit code [1-9]\d*\b/m.test(text))) {
    return { type: "NonZeroExitCode", reason: "command exited with a non-zero code" }
  }
  if (signals.some(text => /^(?:Error: )?spawn [^\r\n]*\b(?:ENOENT|EACCES|EPERM|ENOEXEC|EAGAIN|ENOMEM)\b/m.test(text))) {
    return { type: "SpawnError", reason: "failed to spawn command" }
  }
}

function isSkillsManagementCall(update: ToolCall | ToolCallUpdate) {
  const isCanonicalName = (name: unknown) => typeof name === "string" &&
    /^(?:mcp__skills__|skills(?:: | · ))manage_(?:skills|mcp)$/i.test(name)
  if (isCanonicalName(update.name) || isCanonicalName(update.title) ||
      isCanonicalName(textField(update._meta?.claudeCode, "toolName"))) return true
  const input = update.rawInput
  const tool = textField(input, "tool")
  return update._meta?.is_mcp_tool_call === true && textField(input, "server") === "skills" &&
    (tool === "manage_skills" || tool === "manage_mcp")
}

function isBrowserCall(name: string) {
  return name === "Computer · browser" || name === "mcp__computer__browser"
}

function toolFailureSignals(update: ToolCall | ToolCallUpdate) {
  const raw = update.rawOutput
  const error = field(raw, "error")
  const signals = [
    typeof raw === "string" ? raw : undefined,
    typeof error === "string" ? error : textField(error, "message"),
    textField(raw, "message"),
    textField(raw, "stderr"),
  ]
  const blocks = Array.isArray(update.content) ? update.content : []
  for (const block of blocks.slice(0, MAX_TOOL_CONTENT_BLOCKS)) {
    if (block?.type === "content" && block.content?.type === "text") signals.push(textField(block.content, "text"))
  }
  for (const container of [raw, field(raw, "result")]) {
    const rawContent = field(container, "content")
    if (!Array.isArray(rawContent)) continue
    for (const block of rawContent.slice(0, MAX_TOOL_CONTENT_BLOCKS)) {
      if (field(block, "type") === "text") signals.push(textField(block, "text"))
    }
  }
  return signals
}

function isMcpToolCall(update: ToolCall | ToolCallUpdate, name: string) {
  return name.startsWith("mcp__") || /^[\w-]{1,64}: \S/.test(name) || update._meta?.is_mcp_tool_call === true
}

const MCP_STRUCTURED_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/

// Connectors behind the gateway report failures as {"error":{"code","status",...}}.
const MAX_STRUCTURED_ERROR_LENGTH = 65_536
const MCP_ERROR_DETAIL_UNAVAILABLE = "Connector did not provide a safe error detail"

function structuredMcpError(body: unknown) {
  const error = field(body, "error")
  const code = textField(error, "code")
  if (!code || !MCP_STRUCTURED_ERROR_CODE.test(code)) return
  const status = integerField(error, "status")
  const httpStatus = status !== undefined && status >= 400 && status <= 599 ? status : undefined
  const detail = mcpErrorDetail(field(error, "detail")) ?? mcpErrorDetail(field(error, "message")) ??
    (code === "tool_failed" ? MCP_ERROR_DETAIL_UNAVAILABLE : undefined)
  return {
    reason: httpStatus ? `HTTP ${httpStatus}: ${code}` : code,
    type: "mcp." + code,
    ...(httpStatus !== undefined && { httpStatus }),
    ...(detail && { detail }),
  }
}

function mcpErrorDetail(value: unknown) {
  return typeof value === "string" ? safeMcpErrorDetail(redactRunnerText(value)) : undefined
}

function structuredMcpFailure(raw: unknown, signals: (string | undefined)[]) {
  const structured = structuredMcpError(field(field(raw, "result"), "structuredContent")) ??
    structuredMcpError(field(raw, "structuredContent"))
  if (structured) return structured
  for (const text of signals) {
    if (!text || text.length > MAX_STRUCTURED_ERROR_LENGTH) continue
    let body = text.trim()
    const fence = /^`{3,}\w*\r?\n([\s\S]*?)\r?\n`{3,}$/.exec(body)
    if (fence) body = fence[1].trim()
    if (!body.startsWith("{")) continue
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch {
      // Claude Code appends a tool's input schema to a failed call made
      // before that schema was loaded, after the error's own line.
      try { parsed = JSON.parse(body.split(/\r?\n/, 1)[0]) } catch { continue }
    }
    const failure = structuredMcpError(parsed)
    if (failure) return failure
  }
}

// A failure that opens with the line from Moyai's own turn servers (serveMcp),
// from an MCP SDK server that never registered the tool, or from a harness
// that no longer lists it (which may explain why on the same line). A
// registered tool's error that only mentions these phrases later keeps its
// own class.
const TOOL_UNAVAILABLE = new RegExp("^\\s*(?:`{3,}\\w*\\r?\\n)?(?:"
  + `${TOOL_ERROR_CLASS_PREFIX}${TOOL_UNAVAILABLE_ERROR_CLASS.replace(".", "\\.")}`
  + "|(?:Error: )?(?:MCP error -32602: ){1,2}Tool [\\w.-]{1,128} not found"
  + "|(?:<tool_use_error>)?(?:Error: )?No such tool available\\b[^\\n]*"
  + ")\\s*(?:\\n|$)")

// Claude Code appends a tool's input schema to a failed call made before that
// schema was loaded. It follows the error's own text and runs to the end.
const APPENDED_INPUT_SCHEMA = /\n\nThis tool's input schema was not in your prompt when you called it\.[\s\S]*$/

const HTTP_FAILURE_STATUS = /\bHTTP(?:\/\d(?:\.\d)?)?\s+(?:status\s+)?([45]\d{2})\b/i
const MCP_FAILURE_STATUS_PREFIX = /^\s*(?:Error:\s*)?([45]\d{2}):(?=\s|$)/i
const MCP_FAILURE_STATUS_LABEL = /\bstatus(?:\s+code)?(?:\s*[:=]\s*|\s+)([45]\d{2})\b/i
const MCP_FAILURE_STATUS_PHRASE = /\b(?:400 Bad Request|401 Unauthorized|403 Forbidden|404 Not Found|408 Request Timeout|429 Too Many Requests|500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i
const MCP_TRANSPORT_FAILURE = /^(?:Error: )?(?:MCP error -32000: )?(?:MCP server [^\r\n]{1,128} is not connected|failed to reconnect|streamable HTTP error|error POSTing to endpoint)\b/i

function plainMcpFailureStatus(text: string) {
  const line = text.trimStart().split(/\r?\n/, 1)[0]
  return MCP_FAILURE_STATUS_LABEL.exec(line)?.[1] ?? MCP_FAILURE_STATUS_PHRASE.exec(line)?.[0].slice(0, 3)
}

function mcpHttpFailure(httpStatus: number) {
  if (httpStatus === 408 || httpStatus === 504) {
    return { reason: "request timed out", type: "mcp.upstream_timeout", httpStatus }
  }
  const code = httpStatus === 401 || httpStatus === 403 ? "upstream_auth"
    : httpStatus === 429 ? "rate_limited"
    : httpStatus >= 500 ? "upstream_error" : "http_error"
  const reason = code === "http_error" ? `HTTP ${httpStatus}` : `HTTP ${httpStatus}: ${code}`
  return { reason, type: "mcp." + code, httpStatus }
}

// A 400 or 422 means the upstream rejected these exact arguments, so keep the
// validation detail that survives the shared sanitizer. Free-text bodies can
// carry user data; only a schema-rejection field list or a single clean line
// is exported.
function mcpClientRejectionDetail(httpStatus: number, text: string) {
  const fields = invalidArgumentFields(text)
  if (fields) return fields
  // The status can be matched anywhere in the signal. Only a first line that
  // carries this status itself describes the rejection.
  const line = text.trimStart().split(/\r?\n/, 1)[0]
  const lineStatus = MCP_FAILURE_STATUS_PREFIX.exec(line)?.[1] ?? HTTP_FAILURE_STATUS.exec(line)?.[1] ?? plainMcpFailureStatus(line)
  if (Number(lineStatus) !== httpStatus) return
  const stripped = text.trimStart().replace(/^Error:\s*/i, "").replace(/^[45]\d{2}(?::\s*|\s+)/, "")
  const detail = safeManagementErrorDetail(stripped)
  // A bare status phrase adds nothing beyond the status itself.
  if (!detail || /^(?:bad request|unprocessable entity)$/i.test(detail)) return
  return redactRunnerText(detail)
}

function mcpClientRejectionFailure(httpStatus: number, text: string) {
  const failure = mcpHttpFailure(httpStatus)
  if (httpStatus !== 400 && httpStatus !== 422) return failure
  const detail = mcpClientRejectionDetail(httpStatus, text)
  return {
    ...failure,
    ...(detail && { detail }),
    output: `HTTP ${httpStatus}: the server rejected this request${detail ? ` (${detail})` : ""}. Change the arguments before retrying; repeating the same call cannot succeed.`,
  }
}

// The Claude ACP adapter closes a tool call the harness never finished with one
// of these lines. The tool did not fail: it never ran, or its result never came
// back, usually because the model response that made the call was cut off.
const HARNESS_UNFINISHED_CALLS = new Map([
  ["Claude stopped this tool call before it ran.", "harness.tool_not_run"],
  ["Claude Code replaced the response that made this tool call, and stopped the call. If it had started, some of its effects may have happened.", "harness.tool_retracted"],
  ["Claude ended the turn without returning a result for this tool.", "harness.tool_no_result"],
])

function toolFailureAttributes(update: ToolCall | ToolCallUpdate, name: string) {
  const attributes: Record<string, string> = {}
  const server = /^mcp__([\w-]{1,64})__./.exec(name)?.[1] ?? /^([\w-]{1,64}): \S/.exec(name)?.[1]
  if (server) attributes["moyai.tool.mcp.server"] = server
  if (name.startsWith("Computer · ") || name.startsWith("mcp__computer__") || name === "Computer") {
    // Some harnesses wrap MCP input as { server, tool, arguments }.
    const input = field(update.rawInput, "arguments") ?? update.rawInput
    const action = textField(input, "action")
    if (action && /^[a-z_]{1,32}$/.test(action)) attributes["moyai.tool.action"] = action
    const url = textField(input, "url")
    if (url && url !== "about:blank") {
      try {
        const { host } = new URL(url)
        if (host && host.length <= 256) attributes["moyai.tool.route"] = host
      } catch { /* not a URL: record no route */ }
    }
  }
  return Object.keys(attributes).length ? attributes : undefined
}

function toolCallErrorClass(update: ToolCall | ToolCallUpdate, name: string, signals: string[]) {
  if (name === "Read" || name === "WebSearch" || name === "WebFetch" || name === "TaskStop") {
    for (const text of signals) {
      const errorClass = readBuiltinToolErrorClass(name, text)
      if (errorClass) return errorClass
    }
    return name === "Read" ? "read.failed" : name === "WebSearch" ? "web_search.failed" : name === "WebFetch" ? "web_fetch.failed" : "task_stop.failed"
  }
  const raw = update.rawOutput
  for (const blocks of [update.content, field(raw, "content"), field(field(raw, "result"), "content")]) {
    if (!Array.isArray(blocks)) continue
    for (const block of blocks.slice(0, MAX_TOOL_CONTENT_BLOCKS)) {
      const value = field(block, "type") === "content" ? field(block, "content") : block
      if (field(value, "type") !== "text") continue
      const errorClass = readToolErrorClass(name, textField(value, "text"))
      if (errorClass) return errorClass
    }
  }
}

const SKILL_MANAGEMENT_HEADER = new RegExp(`^(?:\`\`\`\\n)?${TOOL_ERROR_CLASS_PREFIX}(skills\\.management_\\w+)\\n`)

function skillManagementFailure(signal: string | undefined) {
  const text = signal?.slice(0, FAILURE_SIGNAL_WINDOW) ?? ""
  const header = SKILL_MANAGEMENT_HEADER.exec(text)
  const errorClass = skillManagementErrorClasses.find(name => name === header?.[1])
  const body = errorClass ? text.slice(header![0].length) : text
  const match = /^(?:Error: )?(?:Gateway returned )?HTTP ([45]\d{2})(?:: ([^\r\n]+)|\.|$)/m.exec(body)
  if (match) {
    const httpStatus = Number(match[1])
    const detail = safeManagementErrorDetail(match[2])
    const reason = detail ? `HTTP ${httpStatus}: ${redactRunnerText(detail)}` : `HTTP ${httpStatus}`
    return { reason, type: errorClass ?? skillManagementErrorClass(httpStatus), httpStatus }
  }
  if (body.startsWith("Could not verify the outcome due to a network error.") ||
      body.startsWith("Could not check gateway management permissions due to a network error.") ||
      isNetworkError(new Error(body))) return { reason: "network error", type: errorClass ?? "skills.management_network_error" }
  if (errorClass) return { reason: errorClass, type: errorClass }
}

function toolCallFailure(update: ToolCall | ToolCallUpdate, tool: ToolFailureState & {
  name: string; shell: boolean; skillsManagement: boolean
}, permissionDenial?: string): {
  reason: string; type?: string; httpStatus?: number; detail?: string; output?: string; browser?: ReturnType<typeof readBrowserFailure>
} {
  if (permissionDenial) return { reason: "permission denied" }
  const signals = toolFailureSignals(update)
  const raw = update.rawOutput
  if (tool.skillsManagement) {
    for (const signal of signals) {
      const failure = skillManagementFailure(signal)
      if (failure) return failure
    }
  }
  // The tool's own error text. Buffered stderr, stdout and earlier output are added below for classification only.
  const errorSignals = signals.filter((signal): signal is string => !!signal)
  for (const signal of errorSignals) {
    const unfinished = HARNESS_UNFINISHED_CALLS.get(signal.trim())
    if (unfinished) return { reason: unfinished, type: unfinished }
  }
  signals.push(tool.stderrBuffer?.failureTail, tool.details?.stderr, textField(raw, "output"), textField(raw, "stdout"), tool.details?.output)
  // The appended schema describes the tool and can hold any wording ("On
  // timeout", "not found"), so it is dropped before the text is classified.
  // A retained tail of the same output can start inside the note, past its
  // opening sentence, so a signal that is only the end of a dropped note goes too.
  const schemaNotes: string[] = []
  const nonemptySignals = signals
    .map(signal => signal && !tool.shell
      ? signal.replace(APPENDED_INPUT_SCHEMA, note => { schemaNotes.push(note); return "" }) : signal)
    .filter((signal): signal is string => !!signal && !schemaNotes.some(note => note.endsWith(signal)))
  const boundedSignals = nonemptySignals.map(signal =>
    signal.length > FAILURE_SIGNAL_WINDOW * 2
      ? signal.slice(-FAILURE_SIGNAL_WINDOW) + "\n" + signal.slice(0, FAILURE_SIGNAL_WINDOW) : signal)
  const errorClass = toolCallErrorClass(update, tool.name, boundedSignals)
  if (errorClass) {
    const browser = isBrowserCall(tool.name)
      ? boundedSignals.map(text => readBrowserFailure(text, errorClass)).find(result => result !== undefined)
      : undefined
    if (errorClass === "computer.browser_navigation_network_error") {
      for (const text of boundedSignals) {
        const status = Number(/^Browser network error \(HTTP (\d{3})\)\.$/m.exec(text)?.[1])
        if (isNetworkStatus(status)) return { reason: `HTTP ${status}`, type: errorClass, httpStatus: status, browser }
      }
    }
    // An oversized read only recovers through a narrower request.
    if (errorClass === "read.too_large") return { reason: errorClass, type: errorClass, detail: "retry with a bounded read (offset and limit)" }
    // Which argument was refused and why, so a bad path can be told from a task file that could not be read.
    if (errorClass === "wait.watch_file_rejected") {
      const detail = boundedSignals.map(watchRejectionRule).find(rule => rule !== undefined)
      return { reason: errorClass, type: errorClass, detail }
    }
    const moyaiApiStatus = moyaiApiErrorStatus(errorClass)
    if (moyaiApiStatus) return { reason: errorClass, type: errorClass, httpStatus: moyaiApiStatus }
    if (errorClass === "onepassword.no_match") return { reason: errorClass, type: errorClass, httpStatus: 404 }
    // The relay words its own HTTP failures with the status. Keeping it tells a
    // gateway 5xx from a refusal that shares the class, such as a storage error.
    const relayStatus = errorClass.startsWith("onepassword.") ? /^1Password [^\r\n]* \(HTTP (\d{3})\)\.$/
      : errorClass.startsWith("artifact.") ? /^LiteLLM could not complete this MCP request \(HTTP (\d{3})\)\./
      : undefined
    if (relayStatus) {
      const header = TOOL_ERROR_CLASS_PREFIX + errorClass + "\n"
      for (const text of boundedSignals) {
        const start = text.startsWith("```\n") ? 4 : 0
        if (!text.startsWith(header, start)) continue
        const match = relayStatus.exec(text.slice(start + header.length).split("\n", 1)[0])
        if (match) return { reason: errorClass, type: errorClass, httpStatus: Number(match[1]) }
      }
    }
    return { reason: errorClass, type: errorClass, browser }
  }
  if (isBrowserCall(tool.name)) {
    const type = "computer.browser_network_error"
    for (const text of boundedSignals) {
      const status = Number(/^(?:Error: )?HTTP (\d{3})\b/.exec(text)?.[1])
      if (isNetworkStatus(status)) return { reason: `HTTP ${status}`, type, httpStatus: status }
      if (isNetworkError(new Error(text))) return { reason: type, type }
    }
  }
  if (tool.shell) {
    const failure = shellToolFailure(update, tool.details?.exitCode, boundedSignals)
    if (failure) return failure
  }
  const mcpCall = !tool.shell && isMcpToolCall(update, tool.name)
  if (mcpCall) {
    const structured = structuredMcpFailure(raw, signals)
    if (structured) return structured
  }
  const failure = (reason: string, code: string) => ({ reason, ...(mcpCall && { type: "mcp." + code }) })
  for (const [index, text] of boundedSignals.entries()) {
    // The tool is not registered for this turn. Checked first: the MCP SDK
    // reports it with the same -32602 code as a schema rejection.
    if (mcpCall && TOOL_UNAVAILABLE.test(text)) return { reason: "tool unavailable in this turn", type: TOOL_UNAVAILABLE_ERROR_CLASS }
    const head = mcpCall ? nonemptySignals[index].slice(0, FAILURE_SIGNAL_WINDOW + 1) : ""
    const pi = mcpCall ? readPiInvalidArguments(head) : undefined
    if (pi) return { reason: "invalid arguments", type: "mcp.invalid_arguments", ...pi,
      output: pi.detail ? "Invalid arguments: " + pi.detail : "Invalid arguments" }
    const prefixStatus = MCP_FAILURE_STATUS_PREFIX.exec(head)?.[1]
    const httpStatus = prefixStatus ?? HTTP_FAILURE_STATUS.exec(text)?.[1] ?? (mcpCall ? plainMcpFailureStatus(head) : undefined)
    if (httpStatus) return mcpCall ? mcpClientRejectionFailure(Number(httpStatus), nonemptySignals[index].slice(0, FAILURE_SIGNAL_WINDOW + 1)) : { reason: `HTTP ${httpStatus}` }
    if (mcpCall && /^(?:Error:\s*)?query parse error\b/i.test(head.trimStart())) return failure("invalid arguments", "invalid_arguments")
    // The connector could not decode one named argument, such as a filter
    // string, and says the fault is the client's. Only a first line counts.
    // Without that statement the parse failure may be the connector's own
    // (an upstream reply it could not read), which keeps its class.
    if (mcpCall && isMcpArgumentParseFailure(head)) return failure("invalid arguments", "invalid_arguments")
    // The connector answered, but its reply was over the size it will relay.
    // The caller has to narrow the request; retrying the same call cannot work.
    if (mcpCall && /\bresponse(?: body)? exceeds (?:the )?maximum size\b/i.test(text)) return failure("response too large", "response_too_large")
    if (mcpCall && /\brequires authori[sz]ation\b/i.test(text)) return failure("upstream_auth", "upstream_auth")
    // GitHub refuses a token the organization's single sign-on has not been
    // granted to. It words the status as "403 Resource protected by ...", which
    // no status pattern above reads, so the denial is named here.
    if (mcpCall && /\bprotected by organization SAML enforcement\b/i.test(text)) return mcpHttpFailure(403)
    if (/\b(?:permission (?:denied|refused)|access denied|not authori[sz]ed|forbidden)\b/i.test(text)) return failure("permission denied", "permission_denied")
    if (/\b(?:timed out|timeout|deadline exceeded|ETIMEDOUT|MCP error -32001)\b/i.test(text)) {
      return tool.shell ? { reason: "request timed out", type: "TimeoutError" } : failure("request timed out", "upstream_timeout")
    }
    if (/\b(?:aborted|cancelled|canceled|AbortError)\b/i.test(text)) return failure("request cancelled", "cancelled")
    // MCP input-schema rejections never carry a server-emitted error class, so
    // label them here; the call failed before the tool handler could classify it.
    if (/\b(?:invalid (?:arguments?|parameters?|input)|validation (?:error|failed|failure|issues)|MCP error -32602)\b/i.test(text)) {
      const mcpInput = mcpCall || (!tool.shell && (/^[\w.-]+(?:: | · )/.test(tool.name) || tool.name === "Computer"))
      const detail = mcpInput ? invalidArgumentFields(text) : undefined
      return { reason: "invalid arguments", ...(mcpInput && { type: "mcp.invalid_arguments" }), ...(detail && { detail }) }
    }
    if (/\b(?:original requester must start a fresh turn|credential_handoff_required)\b/i.test(text)) return failure("credential handoff required", "credential_handoff_required")
    if (/\b(?:not found|missing upload|upload (?:is )?missing|no such tool|MCP error -32601)\b/i.test(text)) return failure("not found", "not_found")
    if (/\b(?:rate[ -]limit(?:ed|ing)?|limit (?:is )?exceeded|reached (?:its |the )?.{0,40}\blimit|quota exceeded|too many requests)\b/i.test(text)) return failure("rate or quota limit exceeded", "rate_limited")
    if (/\b(?:network error|fetch failed|failed to connect|connection (?:error|refused|reset|closed|failed)|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN)\b/i.test(text) ||
        (mcpCall && /\bECONN[A-Z]+\b/.test(text))) return failure("network error", "upstream_connection_error")
  }
  // The MCP transport could not deliver the request, and the harness withheld
  // the reply body, so no status is left to classify. The tool never ran.
  // Checked last so a cause that did survive in the text keeps its own class.
  // Read from the unbounded signal: a bounded one starts with its tail.
  if (mcpCall && nonemptySignals.some(signal => /^\s*(?:Streamable HTTP error:\s*)?Error POSTing to endpoint\b/i.test(signal))) {
    return failure("MCP endpoint request failed", "upstream_connection_error")
  }
  if (mcpCall && nonemptySignals.some(text => MCP_TRANSPORT_FAILURE.test(text.slice(0, FAILURE_SIGNAL_WINDOW).trimStart()))) {
    return failure("network error", "upstream_connection_error")
  }
  if (!mcpCall) return failure("tool call failed", "tool_failed")
  const detail = errorSignals.map(mcpErrorDetail).find(value => value !== undefined) ?? MCP_ERROR_DETAIL_UNAVAILABLE
  return { ...failure("tool call failed", "tool_failed"), detail }
}

const provisionalEdits = new WeakSet<ToolActivityDetails>()

export function normalizeToolActivity(
  update: ToolCall | ToolCallUpdate,
  previous: ToolActivityDetails = {},
  terminal?: ToolActivityOutput,
  stderrBuffer?: ToolActivityOutput,
  inlineOutput?: ToolActivityOutput,
): ToolActivityDetails {
  const details = { ...previous }
  if (update.kind === "execute" || (update.kind === "edit" && details.kind !== "execute")) details.kind = update.kind
  const limits = TOOL_ACTIVITY_LIMITS
  const command = textField(update.rawInput, "command") ?? textField(update.rawInput, "cmd")
  if (!details.command && !command?.trim() && (update.kind == null || update.kind === "read" || update.kind === "search")) {
    const locations = Array.isArray(update.locations) ? update.locations : []
    const location = locations.slice(0, MAX_TOOL_CONTENT_BLOCKS).find(value => textField(value, "path")?.trim())
    const path = textField(location, "path") ?? textField(update.rawInput, "path")
    if (path?.trim()) details.path = activityText(path, limits.path) || details.path
  }
  const raw = update.rawOutput
  const stdout = textField(raw, "stdout")
  const stderr = textField(raw, "stderr")
  const delta = terminalText(update, "terminal_output_delta")
  const snapshot = terminalText(update, "terminal_output")
  const terminalExitCode = integerField(terminalExit(update), "exit_code")
  const exitCode = terminalExitCode ?? integerField(raw, "exit_code") ?? integerField(raw, "exitCode")
  const canInferExecute = update.kind == null && !details.kind
  if (canInferExecute && (command?.trim() || stdout || stderr || delta || snapshot || terminalExitCode !== undefined)) details.kind = "execute"
  const blocks = Array.isArray(update.content) ? update.content : []
  const hasDiffBlock = blocks.slice(0, MAX_TOOL_CONTENT_BLOCKS).some(
    block => block && typeof block === "object" && block.type === "diff" && typeof block.path === "string" && block.path && typeof block.newText === "string",
  )
  const hadProvisional = provisionalEdits.has(previous)
  const edits = new Map(hadProvisional && hasDiffBlock ? [] : details.edits?.map(edit => [edit.path, edit]))
  const output = new ToolActivityOutput()
  const contentChunks: string[] = []
  for (const block of blocks.slice(0, MAX_TOOL_CONTENT_BLOCKS)) {
    if (!block || typeof block !== "object") continue
    if (block.type === "diff" && typeof block.path === "string" && block.path && typeof block.newText === "string") {
      details.kind ??= "edit"
      const path = activityText(block.path, limits.path)
      if (!path) continue
      if (!edits.has(path) && edits.size === limits.edits) {
        details.editsTruncated = true
        continue
      }
      edits.set(path, { path, ...editActivityText(typeof block.oldText === "string" ? block.oldText : null, block.newText) })
    } else if ((details.kind === "execute" || canInferExecute) && block.type === "content" && block.content?.type === "text"
      && typeof block.content.text === "string") {
      const text = block.content.text
      const consoleBody = /^(`{3,})console\r?\n([\s\S]*?)\r?\n\1\s*$/.exec(text)?.[2]
      if (canInferExecute && consoleBody !== undefined) details.kind ??= "execute"
      const chunk = consoleBody ?? text
      output.append(chunk)
      contentChunks.push(chunk)
    }
  }
  if (details.kind === "edit" && blocks.length > MAX_TOOL_CONTENT_BLOCKS) details.editsTruncated = true
  let isProvisional = hadProvisional && !hasDiffBlock
  if (details.kind === "edit" && edits.size === 0) {
    const rawPath = textField(update.rawInput, "file_path") ?? textField(update.rawInput, "path")
    const rawNew = textField(update.rawInput, "new_string") ?? textField(update.rawInput, "content")
    const rawOld = textField(update.rawInput, "old_string")
    if (rawPath && rawNew !== undefined) {
      const path = activityText(rawPath, limits.path)
      if (path) {
        edits.set(path, { path, ...editActivityText(rawOld ?? null, rawNew) })
        isProvisional = true
      }
    }
  }
  if (edits.size) details.edits = [...edits.values()]
  if (isProvisional) provisionalEdits.add(details)
  if (canInferExecute && !details.kind && exitCode !== undefined) details.kind = "execute"
  const execute = details.kind === "execute"
  if (execute || (canInferExecute && !details.kind && !details.path && update.status === "failed")) {
    const final = update.status === "completed" || update.status === "failed"
    const inProgress = update.status === "in_progress"
    const result = typeof raw === "string" ? raw : textField(raw, "output") || stdout
    const error = stderr || (update.status === "failed" ? textField(raw, "error") : undefined)
    if (error) {
      if (!final) {
        if (stderrBuffer) {
          stderrBuffer.appendStderr(error, false)
          const safeErr = stderrBuffer.preview(false)
          if (safeErr) details.stderr = safeErr
        } else {
          const errPreview = new ToolActivityOutput()
          errPreview.append(error)
          const safeErr = errPreview.preview(false)
          if (safeErr) details.stderr = safeErr
        }
      } else {
        if (stderrBuffer) {
          stderrBuffer.appendStderr(error, true)
          const finalErr = stderrBuffer.preview()
          if (finalErr) details.stderr = finalErr
        } else {
          details.stderr = activityText(error, limits.output)
        }
      }
    } else if (final) {
      const bufferedErr = stderrBuffer?.preview()
      if (bufferedErr) details.stderr = bufferedErr
    }
    let preview: string | undefined
    if (execute) {
      if (command?.trim()) details.command = activityText(command, limits.command)
      if (exitCode !== undefined) details.exitCode = exitCode
      if (delta) terminal?.appendDelta(delta)
      else if (snapshot) terminal?.appendSnapshot(snapshot, final)
      const bufferedInline = contentChunks.join("") || result
      if (inlineOutput && bufferedInline) inlineOutput.appendSnapshot(bufferedInline, final)
      const terminalOutput = final ? terminal?.preview() : inProgress ? terminal?.preview(false) : undefined
      const inlinePreview = inlineOutput
        ? (final ? inlineOutput.preview() : inlineOutput.preview(false))
        : undefined
      preview = terminalOutput || inlinePreview
      if (!preview && !inlineOutput) preview = output.preview(!inProgress)
    }
    if (!preview && result && (!execute || !inlineOutput)) {
      if (inProgress) {
        const rawPreview = new ToolActivityOutput()
        rawPreview.append(result)
        preview = rawPreview.preview(false)
      } else {
        preview = activityText(result, limits.output)
      }
    }
    if (preview) details.output = preview
  }
  return details
}

function stripTrailingSlashes(value: string): string {
  let out = value.trim()
  while (out.endsWith("/")) out = out.slice(0, -1)
  return out
}

export function assertHttpUrl(raw: string, options?: { allowlist?: boolean }): URL {
  const parsed = new URL(raw)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) throw new Error("Use a separate credential for the endpoint")
  const host = parsed.hostname.toLowerCase()
  if (
    host === "169.254.169.254" ||
    host.startsWith("169.254.") ||
    host === "metadata.google.internal" ||
    host === "fd00:ec2::254"
  ) {
    throw new Error(`Disallowed gateway host: ${parsed.hostname}`)
  }
  if (options?.allowlist !== false) {
    const allowlist = process.env.MOYAI_ALLOWED_GATEWAY_HOSTS?.split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
    if (allowlist && allowlist.length > 0 && !allowlist.includes(host)) {
      throw new Error(`Gateway host '${parsed.hostname}' is not in MOYAI_ALLOWED_GATEWAY_HOSTS`)
    }
  }
  return parsed
}

export function gatewayMcpServers(
  req: Pick<RunnerTurnRequest, "gatewayMcpToken" | "adminMcp" | "gatewayBaseUrl">,
  capabilities?: AgentCapabilities,
  traceHeaders: Record<string, string> = injectRunnerTraceHeaders(),
): McpServer[] {
  if (!req.gatewayMcpToken || !capabilities?.mcpCapabilities?.http) return []
  const base = assertHttpUrl(stripTrailingSlashes(req.gatewayBaseUrl))
  if (!base.pathname.endsWith("/api/internal/gateway/v1")) return []
  const headers: Array<{ name: string; value: string }> = [
    { name: "Authorization", value: `Bearer ${req.gatewayMcpToken}` },
  ]
  for (const [name, value] of Object.entries(traceHeaders)) {
    if (name.toLowerCase() === "traceparent" || name.toLowerCase() === "tracestate") {
      headers.push({ name, value })
    }
  }
  const servers: McpServer[] = [{ type: "http", name: "litellm", url: new URL("mcp", base).href, headers }]
  if (req.adminMcp) servers.push({ type: "http", name: "litellm_admin", url: new URL("admin/mcp", base).href, headers })
  return servers
}

// Only the runner can supply these endpoints, after parsing the wire request.
type LocalServer = { url: string; token: string }
type AcpTurn = RunnerTurnRequest & {
  onApprovalExpiry?: (approvalId: string, acknowledge?: () => void) => void
  onPromptStart?: () => void
  onModelRequest?: () => (() => void) | undefined
  steering?: TurnSteering
  inputImages?: InputImage[]
  computer?: LocalServer
  skillServer?: LocalServer & { instructions: string }
  additionalServers?: Record<string, LocalServer>
}
type RestoredTurn = Pick<RunnerTurnRequest, "runId" | "sessionId" | "writerEpoch" | "modelId">

function harnessInvocation(command: string): { executable: string; args: string[] } | undefined {
  switch (command) {
    case "claude-agent-acp": return { executable: "claude-agent-acp", args: [] }
    case "claude-code-acp": return { executable: "claude-code-acp", args: [] }
    case "codex-acp": return { executable: "codex-acp", args: [] }
    case "hermes": return { executable: "hermes", args: ["acp"] }
    case "agy": return { executable: "agy", args: ["acp"] }
    case "opencode": return { executable: "opencode", args: ["acp"] }
    case "pi-acp": return { executable: "pi-acp", args: [] }
    case "copilot": return { executable: "copilot", args: ["--acp"] }
    case "moyai-custom-acp": return { executable: "moyai-custom-acp", args: [] }
  }
}

function isClaudeModel(model: string) {
  return /^anthropic\/|(?:^|[/.])claude-/i.test(model)
}

function codexContextConfig(configJson: string | undefined, model: string) {
  if (!isClaudeModel(model)) return configJson
  const config = JSON.parse(configJson || "{}")
  if (config?.model_context_window != null && config?.model_auto_compact_token_limit != null) return configJson
  const window = config?.model_context_window ?? 200_000
  return JSON.stringify({
    ...config,
    model_context_window: window,
    model_auto_compact_token_limit: config?.model_auto_compact_token_limit ?? Math.floor(window * 0.85),
  })
}

function asksPermission(req: Pick<AcpTurn, "harness" | "permissionMode">) {
  return (req.permissionMode ?? harnessDefaults(req.harness.id).permissionMode) === "ask"
}

function spawnEnvironment(
  harness: AcpTurn["harness"], computer: boolean, overrides: NodeJS.ProcessEnv, model: string,
  gateway: string, gatewayKey: string, anthropicBase: string, anthropicKey: string, moyaiGateway: boolean, ask = false,
  localHarnessAuth = false,
): NodeJS.ProcessEnv {
  // The runner's own NODE_ENV (production in deployments) must not reach workloads,
  // where it changes build and dependency behavior; only an explicit override sets it.
  const inherited = { ...process.env }
  delete inherited.NODE_ENV
  const env = { ...inherited, ...overrides }
  // Catalog defaults (harnesses.json) apply only where neither the turn nor the runner sets a value,
  // so prewarm and claim environments always match.
  const defaults = Object.fromEntries(Object.entries(harnessDefaults(harness.id).env)
    .filter(([name]) => !overrides[name] && !process.env[name]))
  if (localHarnessAuth) {
    // The existing CLI's HOME, credentials, provider and selected model remain its own.
    // Moyai supplies tool integration without changing the harness's authentication.
    return {
      ...env, ...defaults, ...cgroupConcurrencyEnv(readCgroupCpuQuota(), env),
      ...(harness.id === "claude-code" && env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS === undefined
        ? { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: DEFAULT_MCP_STARTUP_WAIT_MS } : {}),
    }
  }
  const suppliedOpenCodeConfig = overrides.OPENCODE_CONFIG_CONTENT || process.env.OPENCODE_CONFIG_CONTENT
  const spawnEnv: NodeJS.ProcessEnv = {
    ...env,
    ...defaults,
    ...cgroupConcurrencyEnv(readCgroupCpuQuota(), env),
    OPENAI_BASE_URL: gateway, ANTHROPIC_BASE_URL: anthropicBase,
    OPENAI_API_KEY: gatewayKey, CODEX_API_KEY: gatewayKey, ANTHROPIC_API_KEY: anthropicKey, GEMINI_API_KEY: gatewayKey,
    OPENAI_MODEL: model, ANTHROPIC_MODEL: model, MOYAI_MODEL_ID: model,
    ...(harness.command === "hermes" && moyaiGateway ? { CUSTOM_BASE_URL: gateway } : {}),
    // OpenCode runs on one gateway provider with exactly the selected model;
    // a caller-supplied config still takes precedence.
    // Asking for approval still applies to a caller's config.
    ...(harness.command === "opencode" && (ask || !suppliedOpenCodeConfig)
      ? { OPENCODE_CONFIG_CONTENT: openCodeConfig(model, ask, suppliedOpenCodeConfig) } : {}),
    // Copilot CLI's bring-your-own-provider mode replaces GitHub's model routing with the
    // gateway, so it needs no Copilot subscription or GitHub sign-in to run a model.
    ...(harness.command === "copilot"
      ? { COPILOT_PROVIDER_BASE_URL: gateway, COPILOT_PROVIDER_BEARER_TOKEN: gatewayKey, COPILOT_MODEL: model } : {}),
  }
  if (harness.command === "codex-acp" && moyaiGateway) {
    spawnEnv.CODEX_CONFIG = codexContextConfig(spawnEnv.CODEX_CONFIG, model)
  }
  if (harness.id === "claude-code" && moyaiGateway && spawnEnv.CLAUDE_CODE_MCP_STARTUP_WAIT_MS === undefined) {
    spawnEnv.CLAUDE_CODE_MCP_STARTUP_WAIT_MS = DEFAULT_MCP_STARTUP_WAIT_MS
  }
  return harness.command === "pi-acp" ? piEnvironment(spawnEnv, model, gateway, overrides) : spawnEnv
}

// Claude Code holds the first model request this long while MCP servers connect. It covers
// Moyai's own servers; a slower gateway keeps connecting while the model works, and
// Claude Code tells the model to search for those tools.
const DEFAULT_MCP_STARTUP_WAIT_MS = "500"

// The early attach is a serial gateway MCP handshake that often takes longer than 3s.
// It runs to completion while no turn is waiting, so a turn that arrives after it
// claims a connected process. Only a hung adapter should hit this deadline.
const EARLY_PREPARED_MCP_ATTACH_DEADLINE_MS = 10_000
// A turn arriving mid-attach starts a fresh adapter (initialize + session/new, about 1.2s)
// instead of waiting: Claude Code holds its first model request only
// DEFAULT_MCP_STARTUP_WAIT_MS for a gateway that is still connecting. In production the
// handshake in flight at turn start needed 0.7-2.5s more plus about 0.5s to finalize, and
// two of three outlasted a 2.5s wait and then paid for the fresh adapter as well.
// Set MOYAI_ACP_EARLY_ATTACH_TURN_WAIT_MS to wait.
const EARLY_PREPARED_MCP_ATTACH_TURN_WAIT_MS = 0
const FINALIZE_PREPARED_MCP_ATTACH_DEADLINE_MS = 5_000

// OpenCode addresses models as "<provider>/<model>"; route every turn through one
// OpenAI-compatible provider on the gateway. The key is read from the spawn env.
const OPENCODE_PROVIDER = "moyai"
function openCodeModelId(model: string) {
  return `${OPENCODE_PROVIDER}/${model}`
}

// A supplied config replaces ours and may not define the selected model.
function usesOpenCodeConfig(command: string, overrides: NodeJS.ProcessEnv) {
  return command === "opencode" && !overrides.OPENCODE_CONFIG_CONTENT && !process.env.OPENCODE_CONFIG_CONTENT
}

// On a busy CPU OpenCode can answer session setup before it loads our config, listing only its
// built-in models. Those can include the bare model ID, so only the full ID is safe to select.
async function selectOpenCodeModel(
  agent: LiveProcess["connection"]["agent"], sessionId: string, model: string, limitMs: number, signal: AbortSignal,
) {
  const value = openCodeModelId(model)
  const deadline = Date.now() + limitMs
  let cause: unknown
  do {
    try {
      const { configOptions } = await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "model", value })
      const selected = configOptions.find(option => option.category === "model")
      if (selected?.type === "select" && selected.currentValue === value) return
    } catch (error) {
      cause = error
    }
    await delay(250, undefined, { signal })
  } while (Date.now() < deadline)
  throw new Error(`OpenCode started without loading the selected model '${model}'. Try again.`, { cause })
}

// OpenCode allows shell commands and edits by default, so ask mode has to require approval.
// Later rules win: everything asks except reading and searching non-secret files.
const OPENCODE_ASK_PERMISSIONS = [
  { action: "*", resource: "*", effect: "ask" },
  ...["read", "glob", "grep", "skill"].map(action => ({ action, resource: "*", effect: "allow" })),
  ...["*.env", "*.env.*"].map(resource => ({ action: "read", resource, effect: "ask" })),
]

// Agent rules override global ones, and a repository's opencode.json can set them or pick its own
// default agent. So each built-in agent gets the ask rules too, and the default agent is fixed here.
// The caller's ask and deny rules go last so they still win.
function withOpenCodeAskRules(config: Record<string, unknown>) {
  const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>
  const stricter = (permissions: unknown) => [...OPENCODE_ASK_PERMISSIONS,
    ...(Array.isArray(permissions) ? permissions : []).filter(rule => rule?.effect !== "allow")]
  const defaultAgent = typeof config.default_agent === "string" && config.default_agent ? config.default_agent : "build"
  const agents: Record<string, unknown> = { build: {}, plan: {}, general: {}, explore: {}, [defaultAgent]: {}, ...record(config.agents) }
  return {
    ...config, default_agent: defaultAgent, permissions: stricter(config.permissions),
    agents: Object.fromEntries(Object.entries(agents).map(([name, agent]) =>
      [name, { ...record(agent), permissions: stricter(record(agent).permissions) }])),
  }
}

function openCodeConfig(model: string, ask: boolean, supplied?: string) {
  if (supplied) {
    let config: Record<string, unknown> | null
    try { config = JSON.parse(supplied) } catch { config = null }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("OPENCODE_CONFIG_CONTENT must be a JSON object when tools require approval")
    }
    return JSON.stringify(withOpenCodeAskRules(config))
  }
  const config = {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    providers: {
      [OPENCODE_PROVIDER]: {
        package: "@opencode/ai/providers/openai-compatible",
        name: "Moyai",
        settings: { baseURL: "${OPENAI_BASE_URL}", apiKey: "{env:OPENAI_API_KEY}" },
        models: { [model]: { name: model } },
      },
    },
    model: openCodeModelId(model),
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: OPENCODE_PROVIDER, effect: "allow" },
    ],
  }
  return JSON.stringify(ask ? withOpenCodeAskRules(config) : config)
}

// Pi has no inline config, so each spawn reads one gateway provider with exactly the
// selected model from its own generated agent directory, removed when the process is
// disposed. Pi lists a built-in provider whenever its API key is set, so the gateway key
// moves to a Pi-only variable and the provider keys are removed. Sessions stay in ~/.pi.
const PI_PROVIDER = "moyai"
const PI_AGENT_DIRECTORY_PREFIX = "moyai-pi-"
function piModelId(model: string) {
  return `${PI_PROVIDER}/${model}`
}

// Every variable Pi 1.10 reads as a built-in provider credential (pi-ai env-api-keys.ts),
// plus Moyai's CODEX_API_KEY. Ambient cloud credentials (AWS_*, GOOGLE_APPLICATION_CREDENTIALS,
// GOOGLE_CLOUD_PROJECT) stay because shell tools need them, so Bedrock and Vertex ADC can
// still surface as providers in a sandbox that carries them.
const PI_PROVIDER_KEY_VARS = [
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "GEMINI_API_KEY",
  "CODEX_API_KEY", "AI_GATEWAY_API_KEY", "ANT_LING_API_KEY", "AWS_BEARER_TOKEN_BEDROCK", "AZURE_OPENAI_API_KEY",
  "BASETEN_API_KEY", "CEREBRAS_API_KEY", "CLOUDFLARE_API_KEY", "COPILOT_GITHUB_TOKEN", "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY", "GOOGLE_CLOUD_API_KEY", "GROQ_API_KEY", "HF_TOKEN", "KIMI_API_KEY", "META_API_KEY",
  "MINIMAX_API_KEY", "MINIMAX_CN_API_KEY", "MISTRAL_API_KEY", "MOONSHOT_API_KEY", "NVIDIA_API_KEY",
  "OPENCODE_API_KEY", "OPENROUTER_API_KEY", "QWEN_TOKEN_PLAN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_TEAM_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "RADIUS_API_KEY", "TOGETHER_API_KEY", "TYPESAFE_API_KEY", "XAI_API_KEY",
  "XIAOMI_API_KEY", "XIAOMI_TOKEN_PLAN_AMS_API_KEY", "XIAOMI_TOKEN_PLAN_CN_API_KEY", "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "ZAI_API_KEY", "ZAI_CODING_CN_API_KEY",
]

function piEnvironment(env: NodeJS.ProcessEnv, model: string, gateway: string, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (overrides.PI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR) return env
  const rest = { ...env }
  for (const name of PI_PROVIDER_KEY_VARS) delete rest[name]
  return { ...rest, MOYAI_PI_API_KEY: env.OPENAI_API_KEY, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: piAgentDirectory(model, gateway) }
}

function piAgentDirectory(model: string, gateway: string) {
  const directory = mkdtempSync(join(tmpdir(), PI_AGENT_DIRECTORY_PREFIX))
  try {
    // Pi takes lock files beside its config, so the isolated agent group needs write access.
    chmodSync(directory, agentIsolation ? 0o770 : 0o700)
    // Claude can think for minutes before its first visible token. Chat completions sends nothing
    // until then, so a load balancer's idle timeout answers 504. Messages streams from the start.
    // Pi's Anthropic client appends /v1/messages itself.
    const endpoint = isClaudeModel(model)
      ? { baseUrl: gateway.replace(/\/v1\/?$/, ""), api: "anthropic-messages" }
      : { baseUrl: gateway, api: "openai-completions" }
    writeFileSync(join(directory, "models.json"), JSON.stringify({
      providers: {
        [PI_PROVIDER]: {
          name: "Moyai", ...endpoint, apiKey: "$MOYAI_PI_API_KEY",
          models: [{ id: model, name: model }],
        },
      },
    }), { mode: agentFileMode })
    writeFileSync(join(directory, "settings.json"), JSON.stringify({
      defaultProvider: PI_PROVIDER, defaultModel: model, quietStartup: true,
      sessionDir: "~/.pi/agent/sessions", defaultProjectTrust: "never",
    }), { mode: agentFileMode })
    return directory
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

// pi-acp accepts ACP mcpServers without passing them to Pi, but Pi reads its own
// mcp.json when the adapter starts it for session/new or session/load.
function writePiMcpServers(directory: string, servers: McpServer[]) {
  const mcpServers = Object.fromEntries(servers.flatMap(server => "type" in server && server.type === "http" ? [[server.name, {
    url: server.url, headers: Object.fromEntries(server.headers.map(header => [header.name, header.value])), timeout: 900,
  }]] : []))
  writeFileSync(join(directory, "mcp.json"), JSON.stringify({ mcpServers }), { mode: agentFileMode })
}

// pi-acp advertises mcpCapabilities.http as false, yet Pi reads the turn's servers from the
// generated agent directory's mcp.json, so MCP guidance and the reply check must count it.
function receivesHttpMcp(entry: { capabilities?: AgentCapabilities; piAgentDirectory?: string }): boolean {
  return Boolean(entry.capabilities?.mcpCapabilities?.http || entry.piAgentDirectory)
}

function generatedPiAgentDirectory(env: NodeJS.ProcessEnv) {
  const directory = env.PI_CODING_AGENT_DIR
  return directory && dirname(directory) === tmpdir() && basename(directory).startsWith(PI_AGENT_DIRECTORY_PREFIX)
    ? directory : undefined
}

function relaySpawnEnvironment(
  harness: AcpTurn["harness"], computer: boolean, overrides: NodeJS.ProcessEnv, model: string, relay: AcpRelaySession,
  ask = false,
): NodeJS.ProcessEnv {
  const gateway = relay.gatewayUrl
  const env = spawnEnvironment(harness, computer, overrides, model, gateway, "<RUNNER_RELAY>",
    gateway.slice(0, -3), "<RUNNER_RELAY>", true, ask)
  env.MOYAI_LITELLM_BASE_URL = new URL("/v1", gateway).href
  env.MOYAI_LITELLM_API_KEY = relay.scriptKey
  if (harness.command === "agy") env.GOOGLE_GEMINI_BASE_URL = gateway.slice(0, -3)
  if (harness.command === "codex-acp" && process.env.MOYAI_CODEX_BUILTIN_CATALOG) {
    const config = JSON.parse(env.CODEX_CONFIG || "{}")
    // Keep the app-server catalog fixed when the authenticated model list arrives.
    env.CODEX_CONFIG = JSON.stringify({
      ...config, model_catalog_json: config?.model_catalog_json ?? process.env.MOYAI_CODEX_BUILTIN_CATALOG,
    })
  }
  return env
}

function configureClaudeGateway(agent: ClientConnection["agent"], baseUrl: string, apiKey: string) {
  // The adapter puts this route above user/project settings and disables their
  // apiKeyHelper. Process env alone can be overwritten by Claude's settings env.
  return agent.request(methods.agent.authenticate, {
    methodId: "gateway",
    _meta: { gateway: { baseUrl: baseUrl.replace(/\/v1\/?$/, ""), headers: apiKey ? { "x-api-key": apiKey } : {} } },
  })
}

function configureCodexProvider(
  agent: LiveProcess["connection"]["agent"], baseUrl: string, apiKey: string, traceHeaders: Record<string, string> = {},
  refreshCatalog = false,
) {
  const headers = { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}), ...traceHeaders }
  return withRunnerSpan("moyai.runner.acp.providers_set", { "moyai.harness_id": "codex" }, () =>
    agent.request(methods.agent.providers.set, {
      providerId: "openai", apiType: "openai", baseUrl: stripTrailingSlashes(baseUrl),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(refreshCatalog ? { _meta: { jetbrains: { air: { modelList: { revision: 1 } } } } } : {}),
    }))
}

export function turnMcpServers(
  req: Pick<AcpTurn, "gatewayMcpToken" | "adminMcp" | "gatewayBaseUrl" | "delegation" | "sessionLookup" | "knowledge" | "orchestration" | "computer" | "skillServer" | "additionalServers">,
  capabilities?: AgentCapabilities,
  traceHeaders: Record<string, string> = injectRunnerTraceHeaders(),
): McpServer[] {
  const mcpServers = gatewayMcpServers(req, capabilities, traceHeaders)
  if (!capabilities?.mcpCapabilities?.http) return mcpServers
  const extraTraceHeaders: Array<{ name: string; value: string }> = []
  for (const [name, value] of Object.entries(traceHeaders)) {
    if (name.toLowerCase() === "traceparent" || name.toLowerCase() === "tracestate") {
      extraTraceHeaders.push({ name, value })
    }
  }
  const servers = { computer: req.computer, skills: req.skillServer, ...req.additionalServers }
  for (const [name, server] of Object.entries(servers)) {
    if (server) mcpServers.push({
      name, type: "http", url: server.url,
      headers: [{ name: "Authorization", value: `Bearer ${server.token}` }, ...extraTraceHeaders],
    })
  }
  if (req.delegation) {
    const parsed = assertHttpUrl(req.delegation.url, { allowlist: false })
    if (!/^\/api\/internal\/delegation\/[^/]+$/.test(parsed.pathname) || parsed.search || parsed.hash) {
      throw new Error("Invalid delegation MCP path")
    }
    mcpServers.push({
      name: "moyai", type: "http", url: parsed.href,
      headers: [{ name: "Authorization", value: `Bearer ${req.delegation.token}` }, ...extraTraceHeaders],
    })
  }
  if (req.sessionLookup) {
    const parsed = assertHttpUrl(req.sessionLookup.url, { allowlist: false })
    if (!/^\/api\/internal\/session-lookup\/[^/]+$/.test(parsed.pathname) || parsed.search || parsed.hash) {
      throw new Error("Invalid session lookup MCP path")
    }
    mcpServers.push({
      name: "sessions", type: "http", url: parsed.href,
      headers: [{ name: "Authorization", value: `Bearer ${req.sessionLookup.token}` }, ...extraTraceHeaders],
    })
  }
  if (req.knowledge) {
    const parsed = assertHttpUrl(req.knowledge.url, { allowlist: false })
    if (!/^\/api\/internal\/knowledge\/[^/]+$/.test(parsed.pathname) || parsed.search || parsed.hash) {
      throw new Error("Invalid knowledge MCP path")
    }
    mcpServers.push({
      name: "knowledge", type: "http", url: parsed.href,
      headers: [{ name: "Authorization", value: `Bearer ${req.knowledge.token}` }, ...extraTraceHeaders],
    })
  }
  if (req.orchestration) {
    const parsed = assertHttpUrl(req.orchestration.url, { allowlist: false })
    if (!/^\/api\/internal\/orchestration\/[^/]+$/.test(parsed.pathname) || parsed.search || parsed.hash) {
      throw new Error("Invalid orchestration MCP path")
    }
    mcpServers.push({
      name: "orchestration", type: "http", url: parsed.href,
      headers: [{ name: "Authorization", value: `Bearer ${req.orchestration.token}` }, ...extraTraceHeaders],
    })
  }
  return mcpServers
}

function routeAdditions(early: McpServer[], admitted: McpServer[]) {
  const routes = new Map(admitted.map(route => [route.name, route]))
  const names = new Set(early.map(route => route.name))
  if (routes.size !== admitted.length || names.size !== early.length ||
      !early.every(route => isDeepStrictEqual(route, routes.get(route.name)))) return
  return admitted.filter(route => !names.has(route.name))
}

export type ApprovalResolver = (decision: { approved: boolean; always?: boolean; reason?: string }) => void

type TurnHandlers = {
  update: (params: SessionNotification) => void
  permission: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>
}

type CacheOutcome = "miss" | "hit" | "prewarmed" | "config_changed" | "credential_changed" | "session_changed" | "disconnected" | "health_failed" | "turn_scoped"
type PrewarmRejection = "absent" | "not_ready" | "dead" | "relay_ineligible" | "resume_ineligible"
  | "workspace_mismatch" | "harness_mismatch" | "mcp_timeout_mismatch" | "spawn_env_mismatch"
  | "early_attach_mismatch" | "early_attach_finalize_failed" | "early_attach_timeout" | "settings_ineligible"

function prewarmEnvironmentMismatch(prepared: NodeJS.ProcessEnv, expected: NodeJS.ProcessEnv): PrewarmRejection | undefined {
  if (isDeepStrictEqual(prepared, expected)) return
  const { MCP_TOOL_TIMEOUT: preparedTimeout, ...preparedEnv } = prepared
  const { MCP_TOOL_TIMEOUT: expectedTimeout, ...expectedEnv } = expected
  if (!isDeepStrictEqual(preparedEnv, expectedEnv)) return "spawn_env_mismatch"
  if (preparedTimeout === expectedTimeout) return
  return "mcp_timeout_mismatch"
}

const PREWARM_MODELS = new Map([
  ["claude-code", "anthropic/claude-fable-5"],
  ["codex", "gpt-5.4"],
  ["hermes", "anthropic/claude-fable-5"],
])

function hermesRelayProfile(env: NodeJS.ProcessEnv, model: string, gatewayUrl: string) {
  if (env.HERMES_MANAGED_DIR || existsSync("/etc/hermes")) return
  const directory = mkdtempSync(join(tmpdir(), "moyai-hermes-route-"))
  const name = `moyai-${randomUUID()}`
  const provider = `custom:${name}`
  try {
    chmodSync(directory, agentDirectoryMode)
    writeFileSync(join(directory, "config.yaml"), JSON.stringify({
      providers: { [name]: { base_url: gatewayUrl, api_mode: "chat_completions" } },
      model: { provider, default: model, base_url: gatewayUrl, api_mode: "chat_completions" },
    }), { mode: agentFileMode })
    return { directory, gatewayUrl, selection: `${provider}:${model}` }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

type LiveProcess = {
  command: string
  cwd: string
  owner?: { workspaceRoot: string; sessionId: string; writerEpoch: number }
  fingerprint: string
  directGatewayKey?: string
  connection: ClientConnection
  child: ChildProcessWithoutNullStreams
  exited: Promise<void>
  disposal?: Promise<void>
  idleTimer?: NodeJS.Timeout
  busy: boolean
  sessionId: string | null
  initialized?: InitializeResponse
  supportsSteering?: boolean
  prewarmModel?: string
  preparedSession?: NewSessionResponse
  hermesRelayProfile?: ReturnType<typeof hermesRelayProfile>
  piAgentDirectory?: string
  capabilities?: AgentCapabilities
  handlers?: TurnHandlers
  relay?: AcpRelaySession
  git?: GitHubCredentialLease
  earlyAttach?: { key: string; routes: McpServer[]; settled: Promise<boolean> }
  stderrTail: string
  redactStderr?: (text: string) => string
}

function canUsePrewarm(req: AcpTurn): boolean {
  return !req.localHarnessAuth && !Object.keys(req.personalSecrets ?? {}).length
    && (REUSABLE_HARNESS_COMMANDS.has(req.harness.command) || req.harness.command === "hermes")
}

const MAX_STDERR_BYTES = 8 * 1024
const MAX_ERROR_DETAIL_CHARS = 300
const LOCAL_SIGN_IN_COMMANDS: Record<string, string> = {
  "claude-code": "claude auth login", codex: "codex login", antigravity: "agy login", copilot: "copilot login",
}

function needsLocalSignIn(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === -32000)
    || /\b(authentication required|not (?:authenticated|logged in)|sign[ -]?in required)\b/i.test(error instanceof Error ? error.message : "")
}

function appendBoundedStderr(current: string, chunk: string, redact?: (text: string) => string): string {
  const combined = redact ? redact(current + chunk) : current + chunk
  if (Buffer.byteLength(combined, "utf8") <= MAX_STDERR_BYTES) return combined
  return Buffer.from(combined, "utf8").subarray(-MAX_STDERR_BYTES).toString("utf8")
}

function isNativeSessionNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const code = (error as { code?: unknown }).code
  if (code === -32002) return true
  const message = error instanceof Error ? error.message : String(error)
  return /resource not found|session not found/i.test(message)
}

function formatRecoveryHistory(history: RunnerTurnRequest["history"]): string | null {
  if (!history.length) return null
  const turns = history.map(message => `${message.role === "user" ? "User" : "Assistant"}:\n${message.content}`)
  return [
    "Previous native session state was unavailable, so this conversation was recovered in a new session.",
    "Prior conversation history:",
    "Use this history to continue the work; follow the current request if it changes direction.",
    turns.join("\n\n"),
    "Current request:",
  ].join("\n\n")
}

function extractRpcDetail(error: unknown): string {
  if (!error || typeof error !== "object") return ""
  const data = (error as { data?: unknown }).data
  if (typeof data === "string") return data.trim()
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>
    for (const key of ["details", "message", "error"]) {
      if (typeof rec[key] === "string" && rec[key].trim()) return rec[key].trim()
    }
  }
  return ""
}

export class ModelPermissionDeniedError extends Error {
  readonly code = "model_permission_denied"
}

function formatAcpError(
  error: unknown,
  modelId: string,
  gatewayError?: ReturnType<AcpRelaySession["lastGatewayError"]>,
): Error {
  const baseMessage = error instanceof Error ? error.message : String(error)
  const isGeneric = /^(internal error|unknown error|request failed)$/i.test(baseMessage.trim())
  if (gatewayError && (gatewayError.status === 401 || gatewayError.status === 403)) {
    const detail = gatewayError.message.slice(0, MAX_ERROR_DETAIL_CHARS)
    return new ModelPermissionDeniedError(
      `Model '${modelId}' was refused by the AI gateway (HTTP ${gatewayError.status}): ${detail}`,
    )
  }
  if (gatewayError && (isGeneric || gatewayError.type === ALL_DEPLOYMENTS_IN_COOLDOWN)) {
    const detail = gatewayError.message.slice(0, MAX_ERROR_DETAIL_CHARS)
    return new Error(`Model '${modelId}' request failed (HTTP ${gatewayError.status}): ${detail}`)
  }
  const rpcDetail = extractRpcDetail(error)
  if (rpcDetail && !baseMessage.includes(rpcDetail)) {
    const trimmed = rpcDetail.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_ERROR_DETAIL_CHARS)
    return new Error(isGeneric ? trimmed : `${baseMessage}: ${trimmed}`)
  }
  return error instanceof Error ? error : new Error(baseMessage)
}

function positiveInteger(value: number | string | undefined, fallback: number): number {
  const number = Number(value)
  return Number.isInteger(number) && number > 0 && number <= 2_147_483_647 ? number : fallback
}

export async function repositoryCwd(workspace: string): Promise<string> {
  const repositories = join(workspace, "repositories")
  try {
    if (!(await lstat(repositories)).isDirectory()) return workspace
    let checkout: string | undefined
    for (const owner of await readdir(repositories, { withFileTypes: true })) {
      if (!owner.isDirectory()) continue
      const directory = join(repositories, owner.name)
      for (const repo of await readdir(directory, { withFileTypes: true })) {
        if (!repo.isDirectory()) continue
        const path = join(directory, repo.name)
        const git = await lstat(join(path, ".git")).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
        })
        if (!git?.isDirectory() && !git?.isFile()) continue
        if (checkout) return workspace
        checkout = path
      }
    }
    return checkout ?? workspace
  } catch {
    return workspace
  }
}

function signalHarness(child: ChildProcessWithoutNullStreams, signal: "SIGTERM" | "SIGKILL"): void {
  if (agentIsolation && child.pid) {
    signalIsolatedHarness(child.pid, signal)
    return
  }
  if (process.platform === "win32" || !child.pid) {
    child.kill(signal)
    return
  }
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal)
  }
}

/**
 * Runs harness turns inside the sandbox:
 * - Launches the configured ACP v1 harness adapter over stdio when available.
 * - Negotiates ACP capabilities (initialize -> session/new or session/load -> session/prompt).
 * - Bridges permission requests and streaming updates back to the control plane.
 * - Falls back to direct LiteLLM OpenAI-compatible streaming when the binary is absent
 *   (used for lightweight sandbox images & gateway-direct smoke tests).
 */
export class AcpBridge {
  private pendingApprovals = new Map<string, ApprovalResolver>()
  private readonly ownerKeys = new Map<string, string>()
  private readonly processes = new Map<string, LiveProcess>()
  private readonly prepared = new Map<string, {
    entry: LiveProcess
    harness: AcpTurn["harness"]
    workspace: string
    workspaceRoot: string
    env: NodeJS.ProcessEnv
    ready: Promise<void>
    restore?: RestoredTurn
    claim?: AcpTurn
  }>()
  private readonly fingerprintKey = randomBytes(32)
  private readonly relay = new AcpRelay()
  private readonly maxProcesses: number
  private readonly idleMs: number
  private readonly relayIdleMs: number
  private readonly preparedIdleMs: number
  private readonly setupTimeoutMs: number
  private readonly promptTimeoutMs: number
  private readonly earlyAttachTurnWaitMs: number
  private readonly toolUpdateIntervalMs: number
  private closed = false
  private readonly pendingDisposals = new Set<Promise<void>>()
  private readonly disposingEntries = new Map<LiveProcess, string | undefined>()
  /** PIDs of live harness adapters. Each is spawned detached, so the PID is also its process group. */
  harnessPids(): number[] {
    const pids = new Set<number>()
    const entries = [...this.processes.values(), ...[...this.prepared.values()].map(p => p.entry),
      ...this.earlyAttaches.values(), ...this.disposingEntries.keys()]
    for (const { child } of entries) if (child.pid && child.exitCode === null && child.signalCode === null) pids.add(child.pid)
    return [...pids]
  }
  // Fence delayed requests, including when DELETE arrives before POST.
  private readonly cancelledAttaches = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly earlyAttaches = new Map<string, LiveProcess>()

  constructor(options: {
    maxProcesses?: number
    idleMs?: number
    preparedIdleMs?: number
    setupTimeoutMs?: number
    promptTimeoutMs?: number
    toolUpdateIntervalMs?: number
    earlyAttachTurnWaitMs?: number
  } = {}) {
    this.maxProcesses = positiveInteger(options.maxProcesses ?? process.env.MOYAI_ACP_MAX_PROCESSES, PREWARM_MODELS.size)
    const idleMs = options.idleMs ?? process.env.MOYAI_ACP_IDLE_MS
    this.idleMs = positiveInteger(idleMs, 5 * 60_000)
    this.relayIdleMs = positiveInteger(idleMs, 15 * 60_000)
    this.preparedIdleMs = positiveInteger(options.preparedIdleMs ?? process.env.MOYAI_ACP_PREPARED_IDLE_MS, (900 - 60) * 1000)
    this.setupTimeoutMs = positiveInteger(options.setupTimeoutMs ?? process.env.MOYAI_ACP_SETUP_TIMEOUT_MS, 20_000)
    this.promptTimeoutMs = positiveInteger(options.promptTimeoutMs ?? process.env.MOYAI_ACP_PROMPT_TIMEOUT_MS, DEFAULT_PROMPT_TIMEOUT_MS)
    this.toolUpdateIntervalMs = options.toolUpdateIntervalMs ?? DEFAULT_TOOL_UPDATE_INTERVAL_MS
    this.earlyAttachTurnWaitMs = positiveInteger(
      options.earlyAttachTurnWaitMs ?? process.env.MOYAI_ACP_EARLY_ATTACH_TURN_WAIT_MS,
      EARLY_PREPARED_MCP_ATTACH_TURN_WAIT_MS,
    )
  }

  async clear(): Promise<void> {
    await Promise.all([
      ...this.pendingDisposals,
      ...[...this.prepared.values()].map(({ entry }) => this.dispose(entry)),
      ...[...this.processes.values()].map(entry => this.dispose(entry)),
    ])
  }

  async close(): Promise<void> {
    this.closed = true
    for (const timer of this.cancelledAttaches.values()) clearTimeout(timer)
    this.cancelledAttaches.clear()
    await this.clear()
    await this.relay.close()
  }

  private cancelKey(p: { runId: string; sessionId: string; writerEpoch: number }): string {
    return JSON.stringify([p.runId, p.sessionId, p.writerEpoch])
  }

  async earlyAttachPreparedMcp(params: {
    runId: string
    sessionId: string
    writerEpoch: number
    gatewayBaseUrl: string
    gatewayMcpToken?: string
    adminMcp?: boolean
    slack?: { url: string; token: string }
    slackFiles?: { url: string; token: string }
  }): Promise<{ attached: boolean; servers: string[] }> {
    const none = { attached: false, servers: [] as string[] }
    // Reject immediately if cancel arrived before we started (DELETE before POST race).
    const key = this.cancelKey(params)
    if (this.cancelledAttaches.has(key)) return none
    const prepared = this.prepared.get("claude-code")
    if (!prepared) return none
    const { entry } = prepared
    if (entry.disposal || entry.earlyAttach || entry.busy || entry.connection.signal.aborted
        || entry.child.exitCode !== null || entry.child.signalCode !== null) return none
    if (!entry.relay || !entry.initialized || !entry.preparedSession) return none
    if (entry.initialized._meta?.moyaiPreparedMcp !== true || !entry.initialized.agentCapabilities?.mcpCapabilities?.http) return none
    const traceHeaders = injectRunnerTraceHeaders()
    const routes = turnMcpServers({ ...params, additionalServers: {
      ...(params.slack && { slack: params.slack }),
      ...(params.slackFiles && { slack_files: params.slackFiles }),
    } }, entry.initialized.agentCapabilities, {})
    const upstreamMcp = routes.filter((s): s is Extract<McpServer, { type: "http" }> => "type" in s && s.type === "http")
    if (!upstreamMcp.length) return none
    entry.relay.begin(undefined, upstreamMcp, traceHeaders, entry.connection.signal, undefined, true)
    const servers = upstreamMcp.map(server => server.name)
    const settled = this.attachPreparedRoutes(entry, upstreamMcp, key, "moyai.runner.acp.attach_prepared_mcp_early",
      EARLY_PREPARED_MCP_ATTACH_DEADLINE_MS)
    entry.earlyAttach = { key, routes, settled }
    this.earlyAttaches.set(key, entry)
    return await settled ? { attached: true, servers } : none
  }

  private async attachPreparedRoutes(
    entry: LiveProcess, routes: Extract<McpServer, { type: "http" }>[], key: string, span: string,
    deadlineMs: number = FINALIZE_PREPARED_MCP_ATTACH_DEADLINE_MS,
  ) {
    const mcpServers = entry.relay!.localMcp(routes)
    const names = mcpServers.map(server => server.name).sort()
    const deadline = setTimeout(() => { void this.dispose(entry) }, deadlineMs).unref()
    try {
      const result = await withRunnerSpan(span, {},
        () => entry.connection.agent.request<{ attached: boolean; servers?: string[] }>(
          "_moyai/attach_prepared_mcp", { sessionId: entry.preparedSession!.sessionId, mcpServers, exact: true },
        ))
      if (!entry.disposal && !this.cancelledAttaches.has(key) && result?.attached === true &&
          isDeepStrictEqual(Array.isArray(result.servers) && [...result.servers].sort(), names)) return true
    } catch {
      // A lost reply does not prove the adapter left the prepared session untouched.
    } finally {
      clearTimeout(deadline)
    }
    await this.dispose(entry)
    return false
  }

  async cancelEarlyAttach(params: { runId: string; sessionId: string; writerEpoch: number }): Promise<{ disposed: boolean }> {
    // Register FIRST so that earlyAttachPreparedMcp sees the cancel even if DELETE beats POST
    // or if cancel arrives while the ACP _moyai/attach_prepared_mcp call is in-flight.
    const key = this.cancelKey(params)
    if (!this.cancelledAttaches.has(key)) {
      const timer = setTimeout(() => this.cancelledAttaches.delete(key), 60_000).unref()
      this.cancelledAttaches.set(key, timer)
    }
    const entry = this.earlyAttaches.get(key) ?? [...this.disposingEntries.keys()].find(entry => entry.earlyAttach?.key === key)
    if (!entry) return { disposed: false }
    await entry.earlyAttach?.settled
    await this.dispose(entry)
    return { disposed: true }
  }

  private dispose(entry: LiveProcess): Promise<void> {
    if (entry.disposal) return entry.disposal
    if (entry.earlyAttach && this.earlyAttaches.get(entry.earlyAttach.key) === entry) {
      this.earlyAttaches.delete(entry.earlyAttach.key)
    }
    let restoreRunId: string | undefined
    for (const [id, prepared] of this.prepared) {
      if (prepared.entry !== entry) continue
      restoreRunId = prepared.restore?.runId
      this.prepared.delete(id)
    }
    this.disposingEntries.set(entry, restoreRunId)
    clearTimeout(entry.idleTimer)
    const relayClosed = Promise.resolve().then(() => entry.relay?.close())
    const gitClosed = Promise.resolve().then(() => entry.git?.close())
    entry.connection.close()
    signalHarness(entry.child, "SIGTERM")
    const force = setTimeout(() => signalHarness(entry.child, "SIGKILL"), 1000)
    const exited = entry.exited.finally(() => {
      clearTimeout(force)
      if (process.platform !== "win32") signalHarness(entry.child, "SIGKILL")
    })
    const profileRemoved = exited.then(() => Promise.all([entry.hermesRelayProfile?.directory, entry.piAgentDirectory]
      .map(directory => directory && rm(directory, { recursive: true, force: true }))))
    const disposal = Promise.allSettled([exited, relayClosed, gitClosed, profileRemoved]).then(() => undefined).finally(() => {
      this.pendingDisposals.delete(disposal)
      this.disposingEntries.delete(entry)
    })
    entry.disposal = disposal
    this.pendingDisposals.add(disposal)
    return disposal
  }

  private async initialize(entry: LiveProcess, harnessId: string, localHarnessAuth = false): Promise<InitializeResponse> {
    const init = await withRunnerSpan("moyai.runner.acp.initialize", { "moyai.harness_id": harnessId },
      () => entry.connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(harnessId === "claude-code" && !localHarnessAuth ? { auth: { _meta: { gateway: true } } } : {}),
          // Keep CLI notices out of assistant chunks; standalone notices are not replies.
          session: { notices: {} },
          _meta: { terminal_output: true, terminal_output_delta: true },
        },
        clientInfo: { name: "moyai-runner", version: "2.0.0" },
      }))
    if (init.protocolVersion != null && init.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Unsupported ACP version ${init.protocolVersion}`)
    }
    return init
  }

  async prewarm(workspaceDir: string, computer: boolean, signal: AbortSignal, waitFor?: readonly string[]): Promise<boolean> {
    if (this.closed || this.processes.size || this.prepared.size || this.disposingEntries.size) return false
    const candidates = DEFAULT_HARNESSES.filter(harness => PREWARM_MODELS.has(harness.id))
    const available = await Promise.all(candidates.map(harness => isCommandAvailable(harness.command)))
    const cwd = await repositoryCwd(workspaceDir)
    const relayBase = await this.relay.listen()
    signal.throwIfAborted()
    if (this.closed || this.processes.size || this.prepared.size || this.disposingEntries.size) return false
    const preparation = new AbortController()
    const onAbort = () => preparation.abort(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    const preparations = candidates
      .filter((_, index) => available[index])
      .slice(0, this.maxProcesses)
      .map(harness => ({
        id: harness.id,
        ready: this.prepare(harness, PREWARM_MODELS.get(harness.id)!, cwd, resolve(workspaceDir), computer, preparation.signal, relayBase, waitFor !== undefined)
          .catch(() => false),
      }))
    // Remove the listener only after all background work settles so that background adapters
    // (e.g. Hermes on the #1152 early-return path) still receive the route deadline abort.
    const allReady = Promise.all(preparations.map(({ ready }) => ready))
      .finally(() => signal.removeEventListener("abort", onAbort))
    if (waitFor) {
      const preferred = await Promise.all(preparations.filter(({ id }) => waitFor.includes(id)).map(({ ready }) => ready))
      if (preferred.some(Boolean)) return true
    }
    return (await allReady).some(Boolean)
  }

  async prepareRestoredResume(req: RunnerTurnRequest, workspaceDir: string, computer: boolean, signal: AbortSignal): Promise<void> {
    if (req.localHarnessAuth || !req.nativeSessionId || !REUSABLE_HARNESS_COMMANDS.has(req.harness.command)
      || !stripTrailingSlashes(req.gatewayBaseUrl).endsWith("/api/internal/gateway/v1")
      || this.closed || this.prepared.size || this.processes.size || this.disposingEntries.size) return
    const [cwd, available] = await Promise.all([repositoryCwd(resolve(workspaceDir)), isCommandAvailable(req.harness.command)])
    if (!available || signal.aborted || this.closed) return
    const relayBase = await this.relay.listen()
    if (signal.aborted || this.closed || this.prepared.size || this.processes.size || this.disposingEntries.size) return
    await this.prepare(req.harness, req.modelId, cwd, resolve(workspaceDir), computer, signal, relayBase, false, req)
  }

  async discardRestoredResume(runId: string): Promise<void> {
    await Promise.all([
      ...[...this.disposingEntries].filter(([, restoreRunId]) => restoreRunId === runId).map(([entry]) => this.dispose(entry)),
      ...[...this.prepared.values()].filter(prepared => prepared.restore?.runId === runId).map(({ entry }) => this.dispose(entry)),
    ])
  }

  private async prepare(harness: AcpTurn["harness"], model: string, cwd: string, workspaceRoot: string, computer: boolean,
    signal: AbortSignal, relayBase: string, requireSession: boolean, restore?: RunnerTurnRequest,
  ): Promise<boolean> {
    let env!: NodeJS.ProcessEnv
    let profile: ReturnType<typeof hermesRelayProfile>
    let entry: LiveProcess
    try {
      entry = this.spawnProcess(harness, cwd, (relay, git) => {
        const gatewayUrl = relay!.gatewayUrl
        env = withoutGitHubCredentials(relaySpawnEnvironment(harness, computer, restore?.env ?? {}, model, relay!))
        if (!restore && harness.command === "hermes") profile = hermesRelayProfile(env, model, gatewayUrl)
        const spawnEnv = restore ? { ...env, MOYAI_SESSION_ID: restore.sessionId }
          : profile ? { ...env, HERMES_MANAGED_DIR: profile.directory } : env
        return git ? git.environment(spawnEnv) : spawnEnv
      }, "", undefined, restore?.nativeSessionId ?? null, relayBase, !restore || hasGitHubCredentials(restore.env) ? workspaceRoot : undefined)
    } catch (error) {
      if (profile) await rm(profile.directory, { recursive: true, force: true })
      throw error
    }
    entry.hermesRelayProfile = profile
    entry.prewarmModel = model
    let finish!: () => void
    const ready = new Promise<void>(resolve => { finish = resolve })
    const prepared: NonNullable<ReturnType<typeof this.prepared.get>> = {
      entry, harness, workspace: resolve(cwd), workspaceRoot, env, ready, restore: restore && {
        runId: restore.runId, sessionId: restore.sessionId, writerEpoch: restore.writerEpoch, modelId: restore.modelId,
      },
    }
    this.prepared.set(harness.id, prepared)
    const expire = () => {
      if (this.prepared.get(harness.id) === prepared) return this.dispose(entry)
    }
    const setup = AbortSignal.timeout(this.setupTimeoutMs)
    const dispose = () => void expire()
    const onPrewarmAbort = () => { if (!prepared.claim) dispose() }
    signal.addEventListener("abort", onPrewarmAbort, { once: true })
    setup.addEventListener("abort", dispose, { once: true })
    try {
      signal.throwIfAborted()
      entry.initialized = await this.initialize(entry, harness.id)
      if (harness.id === "claude-code" && entry.initialized.authMethods?.some(method => method.id === "gateway")) {
        await configureClaudeGateway(entry.connection.agent, entry.relay!.gatewayUrl, "<RUNNER_RELAY>")
      }
      if (restore) {
        const capabilities = entry.initialized.agentCapabilities
        if (!capabilities?.sessionCapabilities?.resume && !capabilities?.loadSession) {
          await expire()
          return false
        }
      } else {
        if (harness.id === "claude-code") {
          await entry.connection.agent.request("_providers/models", { candidateModels: [model] }).catch(() => {})
        }
        const prepareSession = async () => {
          // An idle relay refuses discovery without a grant. Codex permits a 4xx and keeps
          // the same app-server when the route and headers are unchanged at claim.
          if (harness.command === "codex-acp" && entry.initialized?.agentCapabilities?.providers) {
            await configureCodexProvider(entry.connection.agent, entry.relay!.gatewayUrl, "<RUNNER_RELAY>")
          }
          return entry.connection.agent.request<NewSessionResponse>(methods.agent.session.new, {
            cwd, mcpServers: [], ...productSystemPromptField(entry.initialized?.agentCapabilities),
          })
        }
        entry.preparedSession = await prepareSession().catch(() => undefined)
      }
      if (requireSession && !entry.preparedSession?.sessionId) {
        await expire()
        return false
      }
      setup.throwIfAborted()
      entry.connection.signal.throwIfAborted()
      entry.busy = false
      if (!prepared.claim) entry.idleTimer = setTimeout(dispose, this.preparedIdleMs).unref()
      return true
    } catch {
      await expire()
      return false
    } finally {
      setup.removeEventListener("abort", dispose)
      signal.removeEventListener("abort", onPrewarmAbort)
      finish()
    }
  }

  private async acquire(
    key: string,
    fingerprint: string,
    directGatewayKey: string | undefined,
    req: AcpTurn,
    nativeSessionId: string | null,
    cwd: string,
    workspaceRoot: string,
    environment: (relay: AcpRelaySession | undefined, git: GitHubCredentialLease | undefined) => NodeJS.ProcessEnv,
    signal: AbortSignal,
    reportCache: (outcome: CacheOutcome) => void,
    reportPrewarmRejection: (reason: PrewarmRejection) => void,
    canClaimPrewarm: boolean,
    relayBase?: string,
    leaseGit = false,
  ): Promise<LiveProcess> {
    const waitForPreparation = AbortSignal.any([signal, AbortSignal.timeout(this.setupTimeoutMs)])
    for (;;) {
      signal.throwIfAborted()
      if (this.closed) throw new Error("ACP bridge is closed")
      const current = this.processes.get(key)
      if (current) {
        if (current.disposal) {
          await current.disposal
          continue
        }
        if (current.busy) throw new Error("ACP session already has an active turn")
        const canRebindCheckout = current.relay && req.harness.command === "claude-code-acp"
          && current.cwd === workspaceRoot && cwd !== workspaceRoot
          && Boolean(current.sessionId && current.capabilities?.sessionCapabilities?.resume)
        const invalidation = (current.cwd !== cwd && !canRebindCheckout) || current.fingerprint !== fingerprint ? "config_changed"
          : current.directGatewayKey !== directGatewayKey ? "credential_changed"
          : current.sessionId !== nativeSessionId ? "session_changed"
          : current.connection.signal.aborted || current.child.exitCode !== null || current.child.signalCode !== null
            ? "disconnected" : undefined
        if (invalidation) {
          reportCache(invalidation)
          await this.dispose(current)
          continue
        }
        clearTimeout(current.idleTimer)
        current.busy = true
        this.processes.delete(key)
        this.processes.set(key, current)
        reportCache("hit")
        return current
      }
      const prepared = this.prepared.get(req.harness.id)
      if (prepared && (!prepared.claim || prepared.claim === req)) {
        const { entry } = prepared
        if (Object.keys(req.personalSecrets ?? {}).length) {
          reportPrewarmRejection("relay_ineligible")
          void this.dispose(entry)
          continue
        }
        const restore = prepared.restore
        const resumeMatches = restore
          ? entry.sessionId === nativeSessionId && restore.runId === req.runId && restore.sessionId === req.sessionId
            && restore.writerEpoch === req.writerEpoch && restore.modelId === req.modelId
          : !nativeSessionId
        const expectedEnvironment = () => {
          const expected = withoutGitHubCredentials(relaySpawnEnvironment(
            req.harness, Boolean(req.computer || req.additionalServers?.images), req.env, entry.prewarmModel!, entry.relay!,
            asksPermission(req),
          ))
          if (req.harness.command === "codex-acp") {
            expected.CODEX_CONFIG = codexContextConfig(expected.CODEX_CONFIG, req.modelId)
          }
          return expected
        }
        const rejection = entry.disposal || entry.connection.signal.aborted || entry.child.exitCode !== null || entry.child.signalCode !== null
          ? "dead"
          : !canClaimPrewarm ? "relay_ineligible" : !resumeMatches ? "resume_ineligible"
          // The prewarmed process started before this turn merged the admin
          // settings document into the harness's settings file, so it read the
          // file without them (or with a previous document's values).
          : !restore && req.harness.settingsFile && Object.keys(req.harnessSettings ?? {}).length ? "settings_ineligible"
          : prepared.workspace !== resolve(cwd) ? "workspace_mismatch"
          : JSON.stringify(prepared.harness) !== JSON.stringify(req.harness) ? "harness_mismatch"
          : prewarmEnvironmentMismatch(prepared.env, expectedEnvironment())
        if (rejection) {
          reportPrewarmRejection(rejection)
          void this.dispose(entry)
          continue
        }
        const early = entry.earlyAttach
        if (early) {
          const routes = turnMcpServers(req, entry.initialized?.agentCapabilities, {})
          const additions = routeAdditions(early.routes, routes)
          if (req.history.length || early.key !== this.cancelKey(req) || this.cancelledAttaches.has(early.key) || !additions) {
            reportPrewarmRejection("early_attach_mismatch")
            void this.dispose(entry)
            continue
          }
          let timer: NodeJS.Timeout | undefined
          const settled = await Promise.race([
            early.settled,
            new Promise<"timeout">(resolve => {
              timer = setTimeout(() => resolve("timeout"), this.earlyAttachTurnWaitMs).unref()
            }),
          ]).finally(() => clearTimeout(timer))
          if (settled === "timeout") {
            reportPrewarmRejection("early_attach_timeout")
            void this.dispose(entry)
            signal.throwIfAborted()
            continue
          }
          signal.throwIfAborted()
          if (this.prepared.get(req.harness.id) !== prepared) continue
          let finalizeRejection: PrewarmRejection | undefined
          if (this.cancelledAttaches.has(early.key)) {
            finalizeRejection = "early_attach_mismatch"
          } else if (additions.length) {
            if (!routes.every((route): route is Extract<McpServer, { type: "http" }> => "type" in route && route.type === "http") ||
                !additions.every((route): route is Extract<McpServer, { type: "http" }> => "type" in route && route.type === "http") ||
                !entry.relay?.extendDiscovery(additions)) {
              finalizeRejection = "early_attach_mismatch"
            } else {
              early.settled = this.attachPreparedRoutes(entry, routes, early.key, "moyai.runner.acp.attach_prepared_mcp_finalize")
              const attached = await early.settled
              if (signal.aborted) await this.dispose(entry)
              signal.throwIfAborted()
              if (!attached || entry.disposal || this.cancelledAttaches.has(early.key)) finalizeRejection = "early_attach_finalize_failed"
              else early.routes = routes
            }
          }
          if (finalizeRejection) {
            reportPrewarmRejection(finalizeRejection)
            void this.dispose(entry)
            continue
          }
        }
        if (entry.busy) {
          const abort = () => this.dispose(entry)
          const abortPreparation = () => void abort()
          waitForPreparation.addEventListener("abort", abortPreparation, { once: true })
          try {
            if (waitForPreparation.aborted) await abort()
            await prepared.ready
          } finally {
            waitForPreparation.removeEventListener("abort", abortPreparation)
          }
          signal.throwIfAborted()
          if (waitForPreparation.aborted) {
            reportPrewarmRejection("not_ready")
            throw new Error(`ACP adapter '${req.harness.command}' timed out during setup`)
          }
          continue
        }
        this.prepared.delete(req.harness.id)
        clearTimeout(entry.idleTimer)
        entry.fingerprint = fingerprint
        entry.owner = { workspaceRoot, sessionId: req.sessionId, writerEpoch: req.writerEpoch }
        entry.busy = true
        this.processes.set(key, entry)
        for (const { entry: unused, claim } of this.prepared.values()) if (!claim) void this.dispose(unused)
        void entry.exited.then(() => { if (this.processes.get(key) === entry) this.processes.delete(key) })
        reportCache("prewarmed")
        return entry
      }
      if (this.prepared.size + this.processes.size >= this.maxProcesses) {
        const oldestIdle = [...this.prepared.values()].find(({ claim }) => !claim)?.entry ??
          [...this.processes.values()].find(entry => !entry.busy || entry.disposal)
        if (!oldestIdle) throw new Error("ACP process capacity reached")
        await this.dispose(oldestIdle)
        continue
      }
      const entry = this.spawnProcess(req.harness, cwd, environment, fingerprint, directGatewayKey,
        nativeSessionId, relayBase, leaseGit ? workspaceRoot : undefined)
      entry.owner = { workspaceRoot, sessionId: req.sessionId, writerEpoch: req.writerEpoch }
      this.processes.set(key, entry)
      for (const { entry: unused, claim } of this.prepared.values()) if (!claim) void this.dispose(unused)
      reportCache("miss")
      reportPrewarmRejection("absent")
      void entry.exited.then(() => { if (this.processes.get(key) === entry) this.processes.delete(key) })
      return entry
    }
  }

  private spawnProcess(
    harness: AcpTurn["harness"], workspaceDir: string,
    environment: (relay: AcpRelaySession | undefined, git: GitHubCredentialLease | undefined) => NodeJS.ProcessEnv,
    fingerprint: string, directGatewayKey: string | undefined, sessionId: string | null,
    relayBase?: string, gitWorkspaceRoot?: string,
  ): LiveProcess {
    const invocation = harnessInvocation(harness.command)
    if (!invocation || !isDeepStrictEqual(harness.args, invocation.args)) {
      throw new Error("Harness launch configuration is not in the allowlist")
    }
    const relay = relayBase ? this.relay.open(relayBase) : undefined
    let git: GitHubCredentialLease | undefined
    let child: ChildProcessWithoutNullStreams
    let piAgentDirectory: string | undefined
    try {
      git = gitWorkspaceRoot === undefined ? undefined : new GitHubCredentialLease(gitWorkspaceRoot)
      const env = environment(relay, git)
      piAgentDirectory = generatedPiAgentDirectory(env)
      const launch = isolatedHarness(invocation.executable, invocation.args)
      child = spawn(launch.executable, launch.args, {
        cwd: workspaceDir, env, stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      })
    } catch (error) {
      relay?.close()
      git?.close()
      if (piAgentDirectory) rmSync(piAgentDirectory, { recursive: true, force: true })
      throw error
    }
    const exited = new Promise<void>(resolve => child.once("close", () => resolve()))
    let entry: LiveProcess
    const connection = client({ name: "moyai-runner" })
      .onNotification(methods.client.session.update, ({ params }) => entry.handlers?.update(params))
      .onRequest(methods.client.session.requestPermission, async ({ params }) =>
        entry.handlers?.permission(params) ?? { outcome: { outcome: "cancelled" } })
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)))
    entry = { command: invocation.executable, cwd: workspaceDir, fingerprint, directGatewayKey, child, exited, connection, busy: true, sessionId, relay, git, piAgentDirectory, stderrTail: "" }
    // Capture a bounded tail of adapter stderr for redacted server-side diagnostics only.
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      entry.stderrTail = appendBoundedStderr(entry.stderrTail, chunk, entry.redactStderr)
    })
    child.once("error", () => void this.dispose(entry))
    void exited.then(() => this.dispose(entry))
    void connection.closed.then(() => this.dispose(entry))
    return entry
  }

  resolveApproval(approvalId: string, approved: boolean, reason?: string, always = false): boolean {
    const resolve = this.pendingApprovals.get(approvalId)
    if (typeof resolve !== "function") return false
    this.pendingApprovals.delete(approvalId)
    resolve({ approved, always: approved && always, reason })
    return true
  }

  /** The agent can reach the runner's port, so an owner question needs the key only the control plane holds. */
  mayDecide(approvalId: string, key: unknown) {
    const ownerKey = this.ownerKeys.get(approvalId)
    return ownerKey === undefined || ownerKey === key
  }

  /** Puts a runner tool's own question to the session owner, whatever the session's permission mode. */
  async askOwner(
    request: { toolName: string; summary: string },
    turn: { sessionId: string; runId: string; ownerKey: string; signal: AbortSignal; emit: (event: RunnerStreamEvent) => void; onExpiry: (approvalId: string) => void },
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<"approved" | "denied" | "expired"> {
    const approvalId = randomUUID()
    return withRunnerSpan("moyai.runner.approval", {
      "moyai.session_id": turn.sessionId, "moyai.run_id": turn.runId,
      "moyai.approval_id": approvalId, "moyai.tool.name": request.toolName,
    }, async span => {
      signal.throwIfAborted()
      let expire = () => {}
      let timer: NodeJS.Timeout | undefined
      try {
        const answer = await new Promise<"approved" | "denied" | "expired">(resolve => {
          this.ownerKeys.set(approvalId, turn.ownerKey)
          this.pendingApprovals.set(approvalId, ({ approved }) => resolve(approved ? "approved" : "denied"))
          expire = () => {
            if (!this.pendingApprovals.delete(approvalId)) return
            // The server expires a stopped turn's approvals itself.
            if (!turn.signal.aborted) {
              turn.onExpiry(approvalId)
              turn.emit({ type: "approval_expired", approvalId })
            }
            resolve("expired")
          }
          timer = setTimeout(expire, timeoutMs)
          signal.addEventListener("abort", expire, { once: true })
          turn.emit({ type: "approval_request", approvalId, ...request, input: {} })
        })
        span.setAttribute("moyai.approval.approved", answer === "approved")
        return answer
      } finally {
        this.ownerKeys.delete(approvalId)
        clearTimeout(timer)
        signal.removeEventListener("abort", expire)
      }
    })
  }

  async runTurn(
    req: AcpTurn,
    workspaceDir: string,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
    addSecret?: (secret: string) => void,
  ): Promise<void> {
    const setup = this.startSetup(req)
    const prepared = this.prepared.get(req.harness.id)
    try {
      if (this.closed) throw new Error("ACP bridge is closed")
      if (req.localHarnessAuth && !supportsLocalHarnessAuth(req.harness)) {
        throw new Error("Existing harness authentication is unavailable for this harness.")
      }
      signal.throwIfAborted()
      const workspaceRoot = resolve(workspaceDir)
      if (prepared && !prepared.restore && !prepared.claim && !prepared.entry.disposal && prepared.entry.busy
        && prepared.workspaceRoot === workspaceRoot && !req.nativeSessionId && canUsePrewarm(req)
        && JSON.stringify(prepared.harness) === JSON.stringify(req.harness)
        && (req.attribution["x-litellm-tags"] || req.gatewayModelMetadata || stripTrailingSlashes(req.gatewayBaseUrl).endsWith("/api/internal/gateway/v1"))) {
        prepared.claim = req
      }
      await this.dispatchTurn(req, workspaceRoot, signal, emit, setup, addSecret)
    } finally {
      setup.end()
      if (prepared?.claim === req && this.prepared.get(req.harness.id) === prepared) await this.dispose(prepared.entry)
    }
  }

  private startSetup(req: AcpTurn, parent = context.active()) {
    const span = getRunnerTracer().startSpan("moyai.runner.acp.setup", {
      attributes: {
        "moyai.session_id": req.sessionId,
        "moyai.run_id": req.runId,
        "moyai.harness_id": req.harness.id,
        "gen_ai.request.model": req.modelId,
        "moyai.acp.resumed_session": false,
      },
    }, parent)
    let ended = false
    return {
      parent, span, context: trace.setSpan(parent, span),
      end(ready = false) {
        if (ended) return
        ended = true
        span.setStatus({ code: ready ? SpanStatusCode.OK : SpanStatusCode.ERROR })
        span.end()
      },
    }
  }

  private async dispatchTurn(
    req: AcpTurn,
    workspaceRoot: string,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
    setup: ReturnType<AcpBridge["startSetup"]>,
    addSecret?: (secret: string) => void,
  ): Promise<void> {
    await Promise.all([...this.processes.values()]
      .filter(entry => !entry.busy && entry.owner?.workspaceRoot === workspaceRoot
        && entry.owner.sessionId === req.sessionId && entry.owner.writerEpoch < req.writerEpoch)
      .map(entry => this.dispose(entry)))
    const key = JSON.stringify([workspaceRoot, req.sessionId, req.writerEpoch,
      req.attribution["x-moyai-user-id"], req.attribution["x-moyai-team-id"]])
    const cached = this.processes.get(key)
    if (cached?.command === req.harness.command || await isCommandAvailable(req.harness.command)) {
      const cwd = await repositoryCwd(workspaceRoot)
      if (REUSABLE_HARNESS_COMMANDS.has(req.harness.command) || req.gitHubRefresh || req.env.MOYAI_GIT_READ_RELAY) {
        await this.runAcpStdio(req, cwd, workspaceRoot, key, signal, emit, setup, addSecret)
      } else {
        await withGitHubCredentialFile(req.env, files => this.runAcpStdio(req, cwd, workspaceRoot, key, signal, emit, setup, addSecret, files), workspaceRoot)
      }
      return
    }
    if (cached && !cached.busy) await this.dispose(cached)
    await Promise.all([...this.prepared.values()].filter(({ claim }) => !claim || claim === req).map(({ entry }) => this.dispose(entry)))
    if (req.localHarnessAuth) {
      throw new Error(`The local ${req.harness.name} adapter '${req.harness.command}' is not installed. Install it, run '${LOCAL_SIGN_IN_COMMANDS[req.harness.id]}' on this machine, then retry.`)
    }
    emit({
      type: "status",
      code: req.replyServer ? "reply_unavailable" : undefined,
      message: `Adapter '${req.harness.command}' not installed in sandbox; routing via LiteLLM gateway`,
    })
    const base = assertHttpUrl(stripTrailingSlashes(req.gatewayBaseUrl))
    setup.end(true)
    req.onPromptStart?.()
    const finishModelRequest = req.onModelRequest?.()
    try {
      await withRunnerSpan(
        "moyai.runner.gateway_direct",
        {
          "moyai.session_id": req.sessionId,
          "moyai.run_id": req.runId,
          "moyai.harness_id": req.harness.id,
          "gen_ai.request.model": req.modelId,
          "url.full": `${base.origin}${base.pathname}/chat/completions`,
        },
        async (span) => {
          await this.runGatewayDirect(req, signal, emit, span)
        },
        { kind: SpanKind.CLIENT, earlyParent: true },
      )
    } finally {
      finishModelRequest?.()
    }
  }

  private async runAcpStdio(
    req: AcpTurn,
    cwd: string,
    workspaceRoot: string,
    key: string,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
    initialSetup: ReturnType<AcpBridge["startSetup"]>,
    addSecret?: (secret: string) => void,
    githubFiles?: GitHubTurnFiles,
  ): Promise<void> {
    await withRunnerSpan(
      "moyai.runner.acp",
      {
        "moyai.session_id": req.sessionId,
        "moyai.run_id": req.runId,
        "moyai.harness_id": req.harness.id,
        "moyai.harness.command": req.harness.command,
        "moyai.model_id": req.modelId,
      },
      async (span) => {
        const personalEnv = Object.fromEntries(Object.entries(req.personalSecrets ?? {})
          .map(([name, value]) => [`MOYAI_SECRET_${name}`, value]))
        const turnScoped = !REUSABLE_HARNESS_COMMANDS.has(req.harness.command) || Object.keys(personalEnv).length > 0
        let cacheOutcome: CacheOutcome | undefined = turnScoped ? "turn_scoped" : undefined
        const reportCache = (outcome: CacheOutcome) => {
          if (cacheOutcome && outcome === "miss") return
          cacheOutcome = outcome
          span.setAttribute("moyai.acp.cache.outcome", outcome)
        }
        if (turnScoped) reportCache("turn_scoped")
        const gatewayBase = stripTrailingSlashes(req.gatewayBaseUrl)
        const localHarnessAuth = req.localHarnessAuth === true
        const moyaiGateway = !localHarnessAuth && gatewayBase.endsWith("/api/internal/gateway/v1")
        const isAntigravity = req.harness.command === "agy"
        const taggedDirectGateway = !localHarnessAuth && !moyaiGateway && Boolean(req.attribution["x-litellm-tags"])
        const hasGitCredentials = hasGitHubCredentials(req.env)
        const prewarmEligible = canUsePrewarm(req)
        const scriptToken = req.gatewayScriptToken && gatewayBase === configuredRelay() ? req.gatewayScriptToken : undefined
        const isHermes = req.harness.command === "hermes"
        const useGatewayRelay = !localHarnessAuth && (isAntigravity || Boolean(scriptToken || req.gatewayModelMetadata) || taggedDirectGateway ||
          (moyaiGateway && (!turnScoped || isHermes)))
        if (useGatewayRelay) assertHttpUrl(gatewayBase)
        const traceHeaders = (): Record<string, string> => {
          const headers = injectRunnerTraceHeaders()
          const traceparent = headers.traceparent ?? req.attribution.traceparent
          const tracestate = headers.tracestate ?? req.attribution.tracestate
          return { ...(traceparent && { traceparent }), ...(tracestate && { tracestate }) }
        }
        const acpTraceHeaders = traceHeaders()
        const upstreamMcp = turnMcpServers(req, { mcpCapabilities: { http: true } }, turnScoped ? acpTraceHeaders : {})
          .filter((server): server is Extract<McpServer, { type: "http" }> => "type" in server && server.type === "http")
        const needsRelay = useGatewayRelay || (!turnScoped && upstreamMcp.length)
        const leaseGit = (!turnScoped || req.harness.command === "hermes" || Boolean(req.gitHubRefresh || req.env.MOYAI_GIT_READ_RELAY)) && hasGitCredentials

        let isOpenAiDirect = false
        try {
          isOpenAiDirect = new URL(req.gatewayBaseUrl).hostname === "api.openai.com"
        } catch {
          isOpenAiDirect = false
        }
        const anthropicBaseUrl =
          isOpenAiDirect && req.env.ANTHROPIC_API_KEY
            ? "https://api.anthropic.com"
            : req.gatewayBaseUrl.replace(/\/v1\/?$/, "")
        const anthropicApiKey =
          isOpenAiDirect && req.env.ANTHROPIC_API_KEY
            ? req.env.ANTHROPIC_API_KEY
            : req.gatewayApiKey

        const environment = (relay: AcpRelaySession | undefined, git: GitHubCredentialLease | undefined) => {
          const env = {
            ...(useGatewayRelay
              ? relaySpawnEnvironment(req.harness, Boolean(req.computer || req.additionalServers?.images), req.env, req.modelId, relay!, asksPermission(req))
              : spawnEnvironment(req.harness, Boolean(req.computer || req.additionalServers?.images), req.env, req.modelId,
                req.gatewayBaseUrl, req.gatewayApiKey, anthropicBaseUrl, anthropicApiKey, moyaiGateway, asksPermission(req), localHarnessAuth)),
            MOYAI_SESSION_ID: req.sessionId,
            ...personalEnv,
            ...(turnScoped ? { MOYAI_RUN_ID: req.runId } : {}),
            ...(turnScoped && acpTraceHeaders.traceparent ? { TRACEPARENT: acpTraceHeaders.traceparent } : {}),
            ...(turnScoped && acpTraceHeaders.tracestate ? { TRACESTATE: acpTraceHeaders.tracestate } : {}),
          }
          return git ? git.environment(env) : withGitHubCredentials(env, req.env, githubFiles)
        }

        const directGatewayKey = useGatewayRelay || localHarnessAuth ? undefined : req.gatewayApiKey
        const fingerprint = createHmac("sha256", this.fingerprintKey).update(JSON.stringify([
          // Admin harness settings are read by the harness at startup, so a
          // changed document must invalidate a kept process.
          req.harness, req.harnessSettings ?? null, req.modelId, req.gatewayBaseUrl, useGatewayRelay, localHarnessAuth,
          Object.entries(turnScoped ? req.env : withoutGitHubCredentials(req.env)).sort(([left], [right]) => left.localeCompare(right)),
          // Harnesses cache MCP discovery for the lifetime of a process.
          upstreamMcp.map(server => server.name), req.gatewayMcpScope, req.slackScope, leaseGit,
          turnScoped ? req.runId : undefined,
          // OpenCode reads its permission rules at startup.
          req.harness.command === "opencode" && asksPermission(req),
        ])).digest("hex")
        let nativeSessionId = req.nativeSessionId
        let prewarmRejection: PrewarmRejection | undefined
        const reportPrewarmRejection = (reason: PrewarmRejection) => {
          if (prewarmRejection !== undefined) return
          prewarmRejection = reason
          span.setAttribute("moyai.acp.prewarm.rejection", reason)
        }
        let retryWithoutPrewarm = false
        const attemptTurn = async (attempt: number, setupTiming: ReturnType<AcpBridge["startSetup"]>) => {
          const entry = await context.with(setupTiming.context, async () => {
            const relayBase = needsRelay ? await this.relay.listen() : undefined
            return this.acquire(key, fingerprint, directGatewayKey, req, nativeSessionId, cwd, workspaceRoot,
              environment, signal, reportCache, reportPrewarmRejection, useGatewayRelay && prewarmEligible && !retryWithoutPrewarm,
              relayBase, leaseGit)
          })
          entry.stderrTail = ""
          const relaySecret = entry.relay && new URL(entry.relay.url).pathname.slice(1)
          const relaySecrets = [relaySecret, entry.relay?.scriptKey]
          for (const secret of relaySecrets) if (secret) addSecret?.(secret)
          entry.redactStderr = withRedactedSecrets(relaySecrets, () =>
            AsyncLocalStorage.bind((text: string) => redactRunnerText(text)),
          )
          const modelBaseUrl = useGatewayRelay ? entry.relay!.gatewayUrl : req.gatewayBaseUrl
          const modelApiKey = useGatewayRelay ? "<RUNNER_RELAY>" : req.gatewayApiKey
          const agent = entry.connection.agent
          const rebindingCheckout = Boolean(entry.capabilities && entry.sessionId) && resolve(entry.cwd) !== resolve(cwd)
          let promptSent = false
          let reusable = false
          const segments: string[] = []
          const seenToolCalls = new Set<string>()
          const isCodex = req.harness.command === "codex-acp"
          const codexGatewayCatalog = Boolean(isCodex && useGatewayRelay && process.env.MOYAI_CODEX_BUILTIN_CATALOG)
          const isClaude = req.harness.command === "claude-agent-acp" || req.harness.command === "claude-code-acp"
          let currentSegment = ""
          // Text not yet streamed because the segment may still be the placeholder.
          let heldText = ""
          let endedWithPlaceholder = false
          let messageId: string | undefined
          const flushHeldText = () => {
            const text = heldText
            // Clear first: emitting can stop the turn, which flushes again.
            heldText = ""
            if (text) emit({ type: "delta", text })
          }
          const isPlaceholder = () => isClaude && currentSegment.trim() === CLAUDE_BLANK_PLACEHOLDER
          const finishSegment = () => {
            if (isPlaceholder()) {
              heldText = currentSegment = ""
              endedWithPlaceholder = true
            }
            flushHeldText()
            if (hasVisibleText(currentSegment)) {
              endedWithPlaceholder = false
              segments.push(currentSegment)
              // The turn decides whether to forward it (see the runner's emit).
              emit({ type: "message", text: currentSegment })
            }
            currentSegment = ""
            messageId = undefined
          }
          let streamingPrompt = false
          let firstTokenRecorded = false
          let firstThoughtRecorded = false
          let firstMessageRecorded = false
          let firstTextRecorded = false
          let sessionId = entry.sessionId
          let cancelTimer: NodeJS.Timeout | undefined
          let promptContext: Context = context.active()
          let promptSpan: Span | null = null
          const activeTools = new Map<string, {
            span: Span
            name: string
            kind: ToolCall["kind"]
            shell: boolean
            skillsManagement: boolean
            details?: ToolActivityDetails
            terminal?: ToolActivityOutput
            stderrBuffer?: ToolActivityOutput
            inlineOutput?: ToolActivityOutput
            lastEmittedDetails?: string
            lastEmittedAt: number
            progressTimer?: NodeJS.Timeout
            computer: boolean
            failureAttributes?: Record<string, string>
          }>()
          const pendingDenialSpans = new Map<string, {
            span: Span
            endTime: number
            attributes: ReturnType<typeof claudePermissionSpanAttributes>
          }>()
          const endDenialSpan = (callId: string) => {
            const denial = pendingDenialSpans.get(callId)
            if (!denial) return
            pendingDenialSpans.delete(callId)
            denial.span.setAttributes(denial.attributes)
            denial.span.end(denial.endTime)
          }
          const collectDenialAttributes = (callId: string, update: ToolCall | ToolCallUpdate) => {
            const denial = pendingDenialSpans.get(callId)
            if (!denial) return
            Object.assign(denial.attributes, claudePermissionSpanAttributes(update))
            if (Object.keys(denial.attributes).length === 2) endDenialSpan(callId)
          }
          const flushUnfinishedTools = () => {
            for (const [callId, tool] of activeTools) {
              if (tool.progressTimer) clearTimeout(tool.progressTimer)
              const output = tool.terminal?.preview(true, true) || tool.inlineOutput?.preview(true, true)
              const stderr = tool.stderrBuffer?.preview(true, true)
              const details = { ...tool.details, ...(output && { output }), ...(stderr && { stderr }) }
              if ((output || stderr) && JSON.stringify(details) !== tool.lastEmittedDetails) {
                tool.lastEmittedDetails = JSON.stringify(details)
                emit({ type: "tool_call", callId, name: tool.name, input: {}, details })
              }
            }
          }
          const activeApprovalSpans = new Map<string, Span>()
          let permissionMode = req.permissionMode ?? harnessDefaults(req.harness.id).permissionMode
          const pending = new Set<string>()
          const hermesApprovals = new Map<string, { id: string; release?: () => void; expired?: boolean }>()
          const thoughtStream = { output: "", truncated: false }
          let thoughtEmitted = ""
          let thoughtTimer: NodeJS.Timeout | undefined
          let lastPlanSerialized = ""
          const flushThought = withRedactedSecrets(relaySecrets, () => AsyncLocalStorage.bind((terminal = false) => {
            clearTimeout(thoughtTimer)
            thoughtTimer = undefined
            if (!thoughtStream.output || thoughtEmitted.endsWith(TRUNCATED)) return
            const cleaned = formatThought(thoughtStream.output, thoughtStream.truncated, terminal)
            if (cleaned.length > thoughtEmitted.length && cleaned.startsWith(thoughtEmitted)) {
              const delta = cleaned.slice(thoughtEmitted.length)
              thoughtEmitted = cleaned
              emit({ type: "thought_delta", text: delta })
            }
          }))
          const cancelPermissions = () => {
            for (const id of pending) this.resolveApproval(id, false)
          }
          const expire = () => void this.dispose(entry)
          let timedOut: "setup" | "prompt" | undefined
          let promptActive = false
          const timeout = (phase: "setup" | "prompt", ms: number) => setTimeout(() => {
            timedOut = phase
            expire()
          }, ms)
          let requestTimer: NodeJS.Timeout | undefined = timeout("setup", entry.capabilities || entry.initialized
            ? Math.min(this.setupTimeoutMs, ACP_HEALTH_TIMEOUT_MS) : this.setupTimeoutMs)
          const pausePromptTimeout = () => {
            if (!promptActive) return
            clearTimeout(requestTimer)
            requestTimer = undefined
          }
          const resetPromptTimeout = () => {
            if (!promptActive || !streamingPrompt || timedOut || signal.aborted || pending.size > 0) return
            if (requestTimer) requestTimer.refresh()
            else requestTimer = timeout("prompt", this.promptTimeoutMs)
          }
          entry.handlers = withRedactedSecrets(relaySecrets, () => ({
            update: AsyncLocalStorage.bind((params: SessionNotification) => {
              // session/load may replay history before the current prompt starts.
              if (!streamingPrompt || params?.sessionId !== sessionId || !params?.update) return
              resetPromptTimeout()
              const { update } = params
              if (!firstThoughtRecorded && update.sessionUpdate === "agent_thought_chunk") {
                firstThoughtRecorded = true
                promptSpan?.addEvent("first_thought")
              }
              if (!firstMessageRecorded && update.sessionUpdate === "agent_message_chunk") {
                firstMessageRecorded = true
                promptSpan?.addEvent("first_message")
              }
              if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
                thoughtStream.output = appendBoundedText(thoughtStream, update.content.text, MAX_RAW_THOUGHT_BYTES)
                if (!thoughtTimer && !thoughtEmitted.endsWith(TRUNCATED)) {
                  thoughtTimer = setTimeout(flushThought, THOUGHT_FLUSH_INTERVAL_MS).unref()
                }
                return
              }
              if (update.sessionUpdate === "plan" && "entries" in update && Array.isArray(update.entries)) {
                const entries = normalizePlanEntries(update.entries)
                const serialized = JSON.stringify(entries)
                if ((entries.length > 0 || lastPlanSerialized !== "") && serialized !== lastPlanSerialized) {
                  lastPlanSerialized = serialized
                  emit({ type: "plan", entries })
                }
                return
              }
              if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
                flushThought()
                if (!firstTokenRecorded) {
                  firstTokenRecorded = true
                  promptSpan?.addEvent("first_token")
                }
                const id = "messageId" in update && typeof update.messageId === "string" ? update.messageId : undefined
                if (id && messageId && id !== messageId) finishSegment()
                messageId = id ?? messageId
                currentSegment += update.content.text
                if (!firstTextRecorded && update.content.text) {
                  firstTextRecorded = true
                  promptSpan?.addEvent("first_text")
                }
                const nothingStreamed = heldText.length + update.content.text.length === currentSegment.length
                heldText += update.content.text
                if (!isClaude || !nothingStreamed || !CLAUDE_BLANK_PLACEHOLDER.startsWith(currentSegment.trim())) flushHeldText()
                return
              }
              if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return
              if (update.sessionUpdate === "tool_call") flushThought()
              const callId = update.toolCallId
              if (typeof callId !== "string" || !callId || callId.length > 256) return
              if (update.sessionUpdate === "tool_call_update") collectDenialAttributes(callId, update)
              if (update.sessionUpdate === "tool_call_update" && update.status === "failed") {
                const approval = hermesApprovals.get(callId)
                if (approval && this.resolveApproval(approval.id, false)) {
                  const approvalId = approval.id
                  approval.expired = true
                  const span = activeApprovalSpans.get(approvalId)
                  activeApprovalSpans.delete(approvalId)
                  span?.setStatus({ code: SpanStatusCode.ERROR, message: "ACP permission request expired" })
                  span?.end()
                  req.onApprovalExpiry?.(approvalId, approval.release)
                  emit({ type: "approval_expired", approvalId })
                }
              }
              const computerName = computerToolName(
                typeof update.name === "string" ? update.name : typeof update.title === "string" ? update.title : "",
                { rawInput: update.rawInput },
              )
              let tool = activeTools.get(callId)
              if (update.sessionUpdate === "tool_call" && !tool) {
                const firstAnnouncement = !seenToolCalls.has(callId)
                if (firstAnnouncement) {
                  seenToolCalls.add(callId)
                  finishSegment()
                }
                if (activeTools.size === MAX_ACTIVE_TOOLS) {
                  const oldest = activeTools.keys().next().value!
                  const evicted = activeTools.get(oldest)
                  if (evicted?.progressTimer) clearTimeout(evicted.progressTimer)
                  evicted?.span.end()
                  activeTools.delete(oldest)
                }
                const terminal = computerName ? undefined : new ToolActivityOutput()
                const stderrBuffer = computerName ? undefined : new ToolActivityOutput(true)
                const inlineOutput = computerName ? undefined : new ToolActivityOutput()
                const details = computerName ? undefined : normalizeToolActivity(update, undefined, terminal, stderrBuffer, inlineOutput)
                const name = computerName ?? activityText(
                  typeof update.name === "string" ? update.name : typeof update.title === "string" ? update.title : "Tool", 256,
                )
                const shell = !computerName && (isShellTool(update) || details?.kind === "execute")
                const tracer = getRunnerTracer()
                const attributes = {
                  "moyai.session_id": req.sessionId,
                  "moyai.run_id": req.runId,
                  "moyai.tool.call_id": callId,
                  "moyai.tool.name": shell ? "Bash" : name,
                }
                const toolSpan = tracer.startSpan("moyai.runner.tool_call", { attributes }, promptContext)
                if (firstAnnouncement) {
                  tracer.startSpan("moyai.runner.tool_call.start", { attributes }, promptContext).end()
                }
                const serialized = details ? JSON.stringify(details) : undefined
                tool = {
                  span: toolSpan,
                  name,
                  kind: update.kind,
                  shell,
                  skillsManagement: isSkillsManagementCall(update),
                  details,
                  terminal,
                  stderrBuffer,
                  inlineOutput,
                  lastEmittedDetails: serialized,
                  lastEmittedAt: Date.now(),
                  computer: !!computerName,
                  failureAttributes: toolFailureAttributes(update, name),
                }
                activeTools.set(callId, tool)
                emit({ type: "tool_call", callId, name, input: {}, details })
              } else if (tool && update.sessionUpdate === "tool_call_update") {
                if (computerName) {
                  tool.computer = true
                  if (computerName !== "Computer" || !tool.name.startsWith("Computer · ")) {
                    tool.name = computerName
                    tool.span.setAttribute("moyai.tool.name", computerName)
                  }
                }
                tool.skillsManagement ||= isSkillsManagementCall(update)
                const updateFailureAttributes = toolFailureAttributes(update, tool.name)
                if (updateFailureAttributes) {
                  // Merge per key, keeping the earliest capture: inputs can arrive across updates.
                  tool.failureAttributes = { ...updateFailureAttributes, ...tool.failureAttributes }
                }
                if (tool.computer) {
                  tool.terminal = undefined
                  tool.stderrBuffer = undefined
                  tool.inlineOutput = undefined
                }
                tool.details = tool.computer ? undefined : normalizeToolActivity(update, tool.details, tool.terminal, tool.stderrBuffer, tool.inlineOutput)
                if (!tool.computer && !tool.shell && (isShellTool(update) || (tool.kind == null && tool.details?.kind === "execute"))) {
                  tool.shell = true
                  tool.span.setAttribute("moyai.tool.name", "Bash")
                }
              }
              if (update.status !== "completed" && update.status !== "failed") {
                if (tool && update.sessionUpdate === "tool_call_update" && tool.details) {
                  const emitProgress = () => {
                    if (!streamingPrompt || !tool?.details || activeTools.get(callId) !== tool) return
                    const currentSerialized = JSON.stringify(tool.details)
                    if (currentSerialized === tool.lastEmittedDetails) return
                    tool.lastEmittedDetails = currentSerialized
                    tool.lastEmittedAt = Date.now()
                    emit({ type: "tool_call", callId, name: tool.name, input: {}, details: tool.details })
                  }
                  const serialized = JSON.stringify(tool.details)
                  if (serialized !== tool.lastEmittedDetails) {
                    const remaining = this.toolUpdateIntervalMs - (Date.now() - tool.lastEmittedAt)
                    if (remaining <= 0) {
                      if (tool.progressTimer) {
                        clearTimeout(tool.progressTimer)
                        tool.progressTimer = undefined
                      }
                      emitProgress()
                    } else if (!tool.progressTimer) {
                      tool.progressTimer = setTimeout(() => {
                        if (tool) tool.progressTimer = undefined
                        emitProgress()
                      }, remaining)
                    }
                  }
                }
                return
              }
              const isError = update.status === "failed" || (!!tool &&
                (tool.skillsManagement || isBrowserCall(tool.name) || (!tool.shell && isMcpToolCall(update, tool.name))) &&
                update.status === "completed" && (field(field(update.rawOutput, "result"), "isError") === true ||
                  field(update.rawOutput, "isError") === true))
              const denial = isError && req.harness.id === "claude-code" && tool && !tool.computer
                ? claudePermissionDenial(update) : undefined
              let validationOutput: string | undefined
              if (tool) {
                if (tool.progressTimer) {
                  clearTimeout(tool.progressTimer)
                  tool.progressTimer = undefined
                }
                activeTools.delete(callId)
                let deferSpanEnd = false
                if (isError) {
                  const { reason, type, httpStatus, detail, output, browser } = toolCallFailure(update, tool, denial)
                  validationOutput = output
                  if (tool.failureAttributes) tool.span.setAttributes(tool.failureAttributes)
                  // The path a failed read or search resolved, so telemetry can
                  // link a missing file to its source (such as restore exclusions).
                  if (tool.details?.path) tool.span.setAttribute("moyai.tool.path", tool.details.path)
                  if (type) tool.span.setAttribute("moyai.tool.error.type", type)
                  if (detail) tool.span.setAttribute("moyai.tool.error.detail", detail)
                  if (browser) tool.span.setAttributes({
                    "moyai.tool.error.operation": browser.operation,
                    "moyai.tool.error.reason": browser.cause,
                  })
                  if (httpStatus) tool.span.setAttribute("http.response.status_code", httpStatus)
                  if (isCancelledToolClass(type)) {
                    // Not a tool failure, and not a success either: leave the status unset and name the outcome.
                    tool.span.setAttribute("moyai.tool.outcome", "cancelled")
                  } else {
                    tool.span.setStatus({ code: SpanStatusCode.ERROR, message: reason })
                    tool.span.recordException({ message: reason })
                  }
                  if (reason === "permission denied" && req.harness.id === "claude-code" && !tool.computer) {
                    deferSpanEnd = true
                    if (pendingDenialSpans.size === MAX_ACTIVE_TOOLS) endDenialSpan(pendingDenialSpans.keys().next().value!)
                    pendingDenialSpans.set(callId, { span: tool.span, endTime: performance.now(), attributes: {} })
                    collectDenialAttributes(callId, update)
                  }
                } else {
                  tool.span.setStatus({ code: SpanStatusCode.OK })
                }
                if (!deferSpanEnd) tool.span.end()
              }
              const failureOutput = denial ?? (isError && tool && !tool.computer ? pullRequestFailureOutput(update, tool.name) : undefined)
              const output = validationOutput ?? (!tool?.details?.output ? failureOutput : undefined)
              const details = output ? { ...tool?.details, output } : tool?.details
              emit({ type: "tool_result", callId, output: "", details, isError })
            }),
            permission: AsyncLocalStorage.bind(async (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
              const once = params.options.find(option => option.kind === "allow_once")
              if (!once || signal.aborted || !streamingPrompt || params.sessionId !== sessionId) {
                return { outcome: { outcome: "cancelled" } }
              }
              // Yolo: every harness gets the same immediate one-time grant. Persistent-only
              // requests stay refused, so an adapter never writes a lasting allow rule.
              if (permissionMode === "yolo") return { outcome: { outcome: "selected", optionId: once.optionId } }
              finishSegment()
              const approvalId = randomUUID()
              const callId = params.toolCall.toolCallId
              const tool = activeTools.get(callId)
              const shell = isCodex && (params.toolCall.kind === "execute" || tool?.shell)
              const toolName = params.toolCall.title ?? (shell ? "Shell command requires approval" : "permission")
              const command = shell && params.toolCall.rawInput == null ? tool?.details?.command : undefined
              const input = command ? { ...params.toolCall, rawInput: { command } } : params.toolCall
              pending.add(approvalId)
              // Hermes can resume on its own timeout before its ACP failure notification arrives.
              const tracked = isHermes ? { id: approvalId, release: req.onApprovalExpiry && entry.relay?.holdModelRequests(),
                expired: false } : undefined
              if (tracked) hermesApprovals.set(callId, tracked)
              pausePromptTimeout()
              const tracer = getRunnerTracer()
              const attributes = {
                "moyai.session_id": req.sessionId,
                "moyai.run_id": req.runId,
                "moyai.approval_id": approvalId,
                "moyai.tool.name": redactRunnerText(toolName),
              }
              const approvalSpan = tracer.startSpan("moyai.runner.approval", { attributes }, promptContext)
              tracer.startSpan("moyai.runner.approval.start", { attributes }, promptContext).end()
              activeApprovalSpans.set(approvalId, approvalSpan)
              try {
                const decision = new Promise<{ approved: boolean; always?: boolean }>(resolve => this.pendingApprovals.set(approvalId, resolve))
                emit({ type: "approval_request", approvalId, toolName,
                  summary: params.toolCall.kind ?? "Harness requested tool permission", input })
                const { approved, always: alwaysAllow } = await decision
                // "Always allow" switches the rest of this turn to yolo; the server persists it for later turns.
                if (approved && alwaysAllow) permissionMode = "yolo"
                if (activeApprovalSpans.delete(approvalId)) {
                  approvalSpan.setAttribute("moyai.approval.approved", approved)
                  approvalSpan.setAttribute("moyai.approval.always", Boolean(alwaysAllow))
                  approvalSpan.setStatus({ code: SpanStatusCode.OK })
                  approvalSpan.end()
                }
                // Hermes treats "cancelled" as unanswered and keeps waiting, so select the reject option for a denial.
                const answered = streamingPrompt && !tracked?.expired
                const option = approved ? once : answered && params.options.find(option => option.kind === "reject_once")
                return { outcome: option && !signal.aborted
                  ? { outcome: "selected", optionId: option.optionId }
                  : { outcome: "cancelled" } }
              } finally {
                if (tracked) {
                  if (hermesApprovals.get(callId) === tracked) hermesApprovals.delete(callId)
                  if (!tracked.expired) tracked.release?.()
                }
                pending.delete(approvalId)
                if (pending.size === 0) resetPromptTimeout()
              }
            }),
          }))

          const onAbort = () => {
            promptActive = false
            streamingPrompt = false
            clearTimeout(requestTimer)
            requestTimer = undefined
            if (!isPlaceholder()) flushHeldText()
            flushThought(true)
            cancelPermissions()
            if (!promptSent || !sessionId) {
              expire()
              return
            }
            void agent.notify(methods.agent.session.cancel, { sessionId }).catch(expire)
            cancelTimer = setTimeout(expire, 2000)
          }
          signal.addEventListener("abort", onAbort, { once: true })
          const finished = await withRedactedSecrets(relaySecrets, async () => {
            let recoveringNativeSession = false
            const setup = async () => {
              signal.throwIfAborted()
              if (entry.earlyAttach) await entry.relay?.end()
              signal.throwIfAborted()
              entry.relay?.begin(useGatewayRelay ? { url: gatewayBase,
                headers: {
                  ...(taggedDirectGateway && req.attribution),
                  authorization: `Bearer ${req.gatewayApiKey}`,
                },
                scriptToken,
                codexCatalog: codexGatewayCatalog,
                ...(isAntigravity && { geminiModel: req.modelId }),
                ...(req.gatewayModelMetadata && { modelMetadata: { ...req.gatewayModelMetadata, selected: req.modelId } }),
              } : undefined, upstreamMcp, acpTraceHeaders, signal, resetPromptTimeout, undefined, req.onModelRequest)
              const refresh = req.gitHubRefresh
              const server = refresh && configuredServer()
              const refreshUrl = server && new URL("/api/internal/github/credential", server)
              await entry.git?.begin(req.env, refresh && {
                expiresAt: refresh.expiresAt,
                repositories: refresh.repositories,
                refresh: async repository => {
                  if (!refreshUrl) return null
                  const response = await fetch(refreshUrl, {
                    method: "POST", headers: { "content-type": "application/json" },
                    body: JSON.stringify({ capability: refresh.capability, repository }),
                    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: "error",
                  })
                  if (!response.ok || signal.aborted) return null
                  const { token, expiresAt } = await response.json() as Record<string, unknown>
                  if (typeof token !== "string" || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null
                  addSecret?.(token)
                  addRedactedSecret(token)
                  return { token, expiresAt }
                },
              })
              if (entry.capabilities || entry.initialized) {
                // A JSON-RPC method-not-found response also proves the transport is responsive.
                await agent.request("moyai/health", {}).catch((error: unknown) => {
                  if ((error as { code?: number } | null)?.code !== -32601) {
                    reportCache("health_failed")
                    throw error
                  }
                })
                if (rebindingCheckout || (entry.initialized && !entry.capabilities)) {
                  clearTimeout(requestTimer)
                  requestTimer = timeout("setup", this.setupTimeoutMs)
                }
              }
              let continuedSession = Boolean(sessionId)
              // A handoff prompt already embeds the prior conversation. It needs no history prefix, and
              // every retry carries it again, so a new native session can be published before the prompt.
              const promptHasContext = req.priorContext === "handoff"
              if (rebindingCheckout || !sessionId || !entry.capabilities) {
                const init = rebindingCheckout ? undefined : entry.initialized ?? await this.initialize(entry, req.harness.id, localHarnessAuth)
                const caps = init?.agentCapabilities ?? entry.capabilities ?? {}
                const useCodexCatalog = codexGatewayCatalog && Boolean(caps.providers)
                const claudeGatewayConfigured = !localHarnessAuth && isClaude && Boolean(init?.authMethods?.some(method => method.id === "gateway"))
                if (claudeGatewayConfigured) {
                  await withRunnerSpan("moyai.runner.acp.authenticate", { "moyai.harness_id": req.harness.id },
                    () => configureClaudeGateway(agent, useGatewayRelay ? modelBaseUrl : anthropicBaseUrl,
                      useGatewayRelay ? modelApiKey : anthropicApiKey))
                } else if (!localHarnessAuth && isCodex && caps.providers && !isOpenAiDirect) {
                  await configureCodexProvider(agent, modelBaseUrl, modelApiKey, turnScoped ? acpTraceHeaders : {}, useCodexCatalog)
                } else {
                  const auth = init?.authMethods?.find(m => isAntigravity
                    ? m.id === "gemini-api-key"
                    : ["api-key", "openai-api-key", "codex-api-key"].includes(m.id))
                  if (!localHarnessAuth && auth && modelApiKey) {
                    await withRunnerSpan(
                      "moyai.runner.acp.authenticate",
                      { "moyai.harness_id": req.harness.id },
                      () => agent.request(methods.agent.authenticate, {
                        methodId: auth.id,
                        ...(auth.id === "api-key" ? { _meta: { "api-key": { apiKey: modelApiKey } } } : {}),
                      }),
                    )
                  }
                }
                const mcpServers = !caps.mcpCapabilities?.http ? [] : entry.relay?.localMcp(upstreamMcp) ?? upstreamMcp
                if (entry.piAgentDirectory) writePiMcpServers(entry.piAgentDirectory, entry.relay?.localMcp(upstreamMcp) ?? upstreamMcp)
                const setup = {
                  cwd, mcpServers,
                  ...productSystemPromptField(caps),
                }
                let options: SessionConfigOption[] | null | undefined
                let adoptedPreparedSession = false
                let resumedSession = Boolean(sessionId)
                const createNewSession = async () => {
                  const created = await withRunnerSpan(
                    "moyai.runner.acp.session_new",
                    { "moyai.session_id": req.sessionId },
                    () => agent.request<NewSessionResponse>(methods.agent.session.new, setup),
                  )
                  sessionId = created.sessionId
                  options = created.configOptions
                  resumedSession = false
                  continuedSession = false
                }
                const preparedSession = !sessionId && !req.history.length ? entry.preparedSession : undefined
                const canRestore = caps.sessionCapabilities?.resume || caps.loadSession
                const preparedClaudeNeedsMcp = preparedSession && mcpServers.length > 0 &&
                  req.harness.command === "claude-code-acp"
                let attachedMcp = Boolean(entry.earlyAttach)
                if (!attachedMcp && preparedClaudeNeedsMcp && entry.relay && init?._meta?.moyaiPreparedMcp === true) {
                  const names = mcpServers.map(server => server.name).sort()
                  let result: { attached: boolean; servers?: string[] }
                  try {
                    result = await withRunnerSpan("moyai.runner.acp.attach_prepared_mcp", {},
                      () => agent.request<typeof result>("_moyai/attach_prepared_mcp", {
                        sessionId: preparedSession.sessionId, mcpServers,
                      }).catch((error: unknown) => {
                        if ((error as { code?: number } | null)?.code === -32601) return { attached: false }
                        throw new Error("Prepared MCP attachment failed")
                      }))
                  } catch (error) {
                    signal.throwIfAborted()
                    if (this.closed) throw error
                    const message = "Could not attach MCP servers to the prepared session. Starting a fresh session; some tools may be unavailable."
                    console.warn(`[moyai-runner] ${message} run=${req.runId}`)
                    emit({ type: "status", message })
                    retryWithoutPrewarm = true
                    return false
                  }
                  if (result?.attached !== false) {
                    if (result?.attached !== true || !Array.isArray(result.servers) ||
                      !isDeepStrictEqual([...result.servers].sort(), names)) {
                      throw new Error("Claude ACP did not attach the authorized MCP servers")
                    }
                    attachedMcp = true
                  }
                }
                if (sessionId || (preparedClaudeNeedsMcp && canRestore && !attachedMcp)) {
                  sessionId ??= preparedSession!.sessionId
                  try {
                    if (caps?.sessionCapabilities?.resume) {
                      const resumed = await withRunnerSpan(
                        "moyai.runner.acp.session_resume",
                        { "moyai.session_id": req.sessionId, "moyai.native_session_id": sessionId },
                        () => agent.request(methods.agent.session.resume, { ...setup, sessionId: sessionId! }),
                      )
                      options = resumed?.configOptions
                    } else if (caps?.loadSession) {
                      const loaded = await withRunnerSpan(
                        "moyai.runner.acp.session_load",
                        { "moyai.session_id": req.sessionId, "moyai.native_session_id": sessionId },
                        () => agent.request(methods.agent.session.load, { ...setup, sessionId: sessionId! }),
                      )
                      options = loaded?.configOptions
                    } else {
                      throw new Error("Adapter cannot restore this conversation. Start a new session to continue.")
                    }
                  } catch (resumeError) {
                    if (rebindingCheckout && attempt === 0 && !signal.aborted && !this.closed) return false
                    if (!isNativeSessionNotFound(resumeError)) throw resumeError
                    await createNewSession()
                    recoveringNativeSession = !promptHasContext
                  }
                } else if (preparedSession && (!mcpServers.length || attachedMcp)) {
                  sessionId = preparedSession.sessionId
                  options = preparedSession.configOptions
                  adoptedPreparedSession = true
                } else {
                  await createNewSession()
                  recoveringNativeSession = !promptHasContext && req.history.length > 0
                }
                const model = options?.find(option => option.category === "model")
                const hermesGatewayModel = req.harness.command === "hermes" && (moyaiGateway || taggedDirectGateway) &&
                  /^(?:anthropic\/)?claude-/.test(req.modelId) ? `custom:${req.modelId}` : undefined
                const modelChanged = entry.prewarmModel !== undefined && entry.prewarmModel !== req.modelId
                const retryModelSwitch = claudeGatewayConfigured || modelChanged || (req.harness.command === "hermes" && entry.prewarmModel !== undefined)
                const modelInOptions = Boolean(
                  model?.type === "select" && model.options.some(option => "value" in option && option.value === req.modelId),
                )
                const openCodeConfigured = usesOpenCodeConfig(req.harness.command, req.env)
                const modelAlreadySelected =
                  !useCodexCatalog && model?.type === "select" && (hermesGatewayModel
                    ? adoptedPreparedSession && useGatewayRelay && !modelChanged &&
                      entry.hermesRelayProfile?.gatewayUrl === modelBaseUrl && model.currentValue === entry.hermesRelayProfile.selection
                    : (model.currentValue === req.modelId && !openCodeConfigured) ||
                      (req.harness.command === "opencode" && model.currentValue === openCodeModelId(req.modelId)) ||
                      (req.harness.command === "pi-acp" && model.currentValue === piModelId(req.modelId)) ||
                      (!claudeGatewayConfigured && !resumedSession && req.harness.id === "claude-code" && !modelInOptions && !modelChanged))
                if (!localHarnessAuth && !modelAlreadySelected) {
                  try {
                    await withRunnerSpan("moyai.runner.acp.set_model", { "moyai.model_id": req.modelId }, async () => {
                      if (openCodeConfigured) {
                        await selectOpenCodeModel(agent, sessionId!, req.modelId, this.setupTimeoutMs / 4,
                          AbortSignal.any([signal, entry.connection.signal]))
                      } else if (useCodexCatalog) {
                        await agent.request(methods.agent.session.setConfigOption, {
                          sessionId: sessionId!, configId: "model", value: req.modelId,
                        })
                      } else if (!hermesGatewayModel && model?.type === "select" && (modelInOptions || ((modelChanged || claudeGatewayConfigured) && req.harness.id === "claude-code"))) {
                        await agent.request(methods.agent.session.setConfigOption, {
                          sessionId: sessionId!, configId: model.id, value: req.modelId,
                        })
                      } else {
                        await agent.request("session/set_model", { sessionId, modelId: hermesGatewayModel ?? req.modelId }).catch(error => {
                          if (retryModelSwitch || hermesGatewayModel) throw error
                        })
                      }
                    })
                  } catch (error) {
                    // Retry with the requested model in the child environment if the adapter will not switch.
                    if (retryModelSwitch && attempt === 0 && !signal.aborted && !this.closed) return false
                    throw error
                  }
                }
                entry.capabilities = caps
                if (init) {
                  const steering = init._meta?.steering
                  entry.supportsSteering = Boolean(steering && typeof steering === "object" && "supported" in steering && steering.supported === true)
                }
                entry.initialized = undefined
                entry.prewarmModel = undefined
                entry.preparedSession = undefined
                entry.sessionId = sessionId
                entry.cwd = cwd
              }
              // Claude's auto mode decides on its own: it can deny a tool, or run one without asking.
              if (req.harness.command === "claude-code-acp") {
                const ask = permissionMode === "ask"
                await agent.request(methods.agent.session.setMode, {
                  sessionId: sessionId!, modeId: ask ? "default" : "bypassPermissions",
                }).catch((error: unknown) => {
                  // Never run unasked when approval is required. Claude refuses bypass as root or when settings disable it.
                  if (ask) throw error
                  console.warn(`[moyai-runner] Claude Code kept its own permission mode run=${req.runId}: bypass is unavailable`)
                })
              }
              if (req.replyServer && (!receivesHttpMcp(entry) || !upstreamMcp.some(server => server.name === req.replyServer))) {
                emit({ type: "status", code: "reply_unavailable", message: "Reply tools are unavailable for this turn." })
              }
              clearTimeout(requestTimer)
              promptActive = true
              requestTimer = timeout("prompt", this.promptTimeoutMs)
              signal.throwIfAborted()
              entry.connection.signal.throwIfAborted()
              if (!recoveringNativeSession && sessionId && nativeSessionId !== sessionId) {
                nativeSessionId = sessionId
                emit({ type: "native_session", nativeSessionId: sessionId })
              }
              setupTiming.span.setAttribute("moyai.acp.resumed_session", continuedSession)
              return true
            }
            try {
              let ready = false
              try {
                ready = await context.with(setupTiming.context, setup)
              } finally {
                setupTiming.end(ready)
              }
              if (!ready) return false
              const result = await withRunnerSpan(
                "moyai.runner.acp.prompt",
                {
                  "moyai.session_id": req.sessionId,
                  "moyai.run_id": req.runId,
                  "moyai.harness_id": req.harness.id,
                  "gen_ai.request.model": req.modelId,
                },
                async (span) => {
                  req.onPromptStart?.()
                  promptSpan = span
                  promptContext = context.active()
                  entry.relay?.setTraceHeaders(traceHeaders())
                  signal.throwIfAborted()
                  promptSent = streamingPrompt = true
                  const prompt = [
                    entry.capabilities?.sessionCapabilities?.systemPrompt ? null : MOYAI_PRODUCT_PROMPT,
                    req.workspaceInstructions,
                    req.skillServer && receivesHttpMcp(entry) ? req.skillServer.instructions : null,
                    req.additionalServers?.wait && receivesHttpMcp(entry)
                      ? backgroundWaitInstructions(req.harness.command, workspaceRoot) : null,
                    cwd !== workspaceRoot ? [
                      `Moyai workspace root: ${workspaceRoot} (separate from the repository working directory).`,
                      `Resolve Moyai workspace-relative paths against this root, not the current repository. Use absolute paths for workspace metadata, prior harness state, and checkout destinations (for example, ${join(workspaceRoot, ".moyai/handoff-context.md")}, ${join(workspaceRoot, ".moyai/repositories.json")}, and ${join(workspaceRoot, "repositories/<owner>/<name>")}).`,
                      "Keep the current working directory for commands within the checked-out repository.",
                    ].join("\n") : null,
                    recoveringNativeSession ? formatRecoveryHistory(req.history) : null,
                    scriptToken && [
                      "For subtasks requiring other models, scripts can use the signed-in user’s LiteLLM access.",
                      "Use MOYAI_LITELLM_BASE_URL (includes /v1) and MOYAI_LITELLM_API_KEY as a bearer token.",
                      "List /models first. Keep credentials private and never save them in files.",
                    ].join(" "),
                    req.prompt,
                  ].filter(Boolean).join("\n\n")
                  const blocks = (text: string, images?: InputImage[]) => [
                    { type: "text" as const, text },
                    ...(entry.capabilities?.promptCapabilities?.image && images ? images : []),
                  ]
                  emit({ type: "prepared_mcp_prompt" })
                  const result = agent.request<PromptResponse>(methods.agent.session.prompt, {
                    sessionId: sessionId!,
                    prompt: blocks(prompt, req.inputImages),
                    ...(req.harness.command === "hermes" && entry.relay && {
                      _meta: { moyai: { sessionId: req.sessionId, runId: req.runId, ...traceHeaders() } },
                    }),
                  })
                  const supported = entry.supportsSteering
                  // Keep the host in charge if the prompt ended during delivery.
                  // An adapter-started background turn would outlive its grants.
                  if (supported) req.steering?.connect(async (text, images) => {
                    signal.throwIfAborted()
                    resetPromptTimeout()
                    return agent.request<{ outcome: string }>("_session/steering", {
                      sessionId, prompt: blocks(text, images), _meta: { steering: { idleBehavior: "promptRequired" } },
                    })
                  })
                  try { return await result } finally { await req.steering?.disconnect() }
                },
                { earlyParent: true },
              )
              reusable = true
              signal.throwIfAborted()
              if (result.stopReason !== "end_turn") throw new Error(`ACP stopped with ${result.stopReason}`)
              if (recoveringNativeSession && sessionId && nativeSessionId !== sessionId) {
                nativeSessionId = sessionId
                emit({ type: "native_session", nativeSessionId: sessionId })
              }
              // The remaining ACP usage metadata is opaque to Moyai.
              const thoughtTokens = result.usage?.thoughtTokens
              const usage = typeof thoughtTokens === "number" && Number.isSafeInteger(thoughtTokens) && thoughtTokens > 0
                ? { thoughtTokens } : undefined
              flushThought(true)
              flushUnfinishedTools()
              const hasFinalSegment = hasVisibleText(currentSegment) && !isPlaceholder()
              const blankFinal = (Boolean(currentSegment) || endedWithPlaceholder) && !hasFinalSegment
              finishSegment()
              const text = isCodex ? segments.at(-1) ?? "" : joinTextSegments(segments)
              emit({
                type: "complete", text,
                ...((hasFinalSegment || isCodex) && segments.length > 1 ? { segments } : {}),
                blankFinal, usage,
              })
              return true
            } catch (error) {
              flushThought(true)
              signal.throwIfAborted()
              if (localHarnessAuth && needsLocalSignIn(error)) {
                throw new Error(`${req.harness.name} needs authentication. Run '${LOCAL_SIGN_IN_COMMANDS[req.harness.id]}' on this machine, or update its existing provider credentials, then retry.`)
              }
              const gatewayError = entry.relay?.lastGatewayError()
              const stderrTail = entry.stderrTail.trim()
              if (stderrTail) {
                const safeStderr = redactRunnerText(stderrTail, relaySecrets)
                console.error(
                  `[moyai-runner] ACP adapter '${req.harness.command}' error run=${req.runId} model=${req.modelId}: ${safeStderr}`,
                )
              }
              if (entry.connection.signal.aborted || entry.child.exitCode !== null ||
                  entry.child.signalCode !== null || entry.child.stdout.readableEnded) {
                // A prompt may have already executed tools, so only retry setup.
                if (!promptSent && attempt === 0 && !this.closed) return false
                if (timedOut) {
                  const detail = timedOut === "prompt" ? " (no activity)" : ""
                  throw new Error(`ACP adapter '${req.harness.command}' timed out during ${timedOut}${detail}`)
                }
                if (gatewayError) throw formatAcpError(error, req.modelId, gatewayError)
                throw new Error(`ACP adapter '${req.harness.command}' is not running`)
              }
              throw formatAcpError(error, req.modelId, gatewayError)
            } finally {
              if (streamingPrompt) {
                // A failed turn never reaches finishSegment.
                if (!isPlaceholder()) flushHeldText()
                flushThought(true)
                flushUnfinishedTools()
              }
              promptActive = false
              streamingPrompt = false
              clearTimeout(thoughtTimer)
              let cleaned = false
              try {
                const relayClosed = (async () => entry.relay?.end())()
                try {
                  entry.git?.end()
                } finally {
                  try {
                    signal.removeEventListener("abort", onAbort)
                    clearTimeout(requestTimer)
                    requestTimer = undefined
                    clearTimeout(cancelTimer)
                    entry.handlers = undefined
                    cancelPermissions()
                    for (const { span: toolSpan, progressTimer } of activeTools.values()) {
                      if (progressTimer) clearTimeout(progressTimer)
                      if (timedOut === "prompt") {
                        toolSpan.setStatus({ code: SpanStatusCode.ERROR, message: "ACP prompt timed out with tool pending" })
                      }
                      toolSpan.end()
                    }
                    activeTools.clear()
                    for (const callId of pendingDenialSpans.keys()) endDenialSpan(callId)
                    for (const approvalSpan of activeApprovalSpans.values()) {
                      approvalSpan.setStatus({ code: SpanStatusCode.ERROR, message: "Turn ended while approval pending" })
                      approvalSpan.end()
                    }
                    activeApprovalSpans.clear()
                  } finally {
                    await relayClosed
                  }
                }
                cleaned = true
              } finally {
                if (!cleaned || !reusable || turnScoped || entry.connection.signal.aborted) {
                  await this.dispose(entry)
                } else {
                  if (entry.earlyAttach) this.earlyAttaches.delete(entry.earlyAttach.key)
                  entry.earlyAttach = undefined
                  entry.busy = false
                  entry.idleTimer = setTimeout(expire, useGatewayRelay ? this.relayIdleMs : this.idleMs).unref()
                }
              }
            }
          })
          return finished
        }
        for (let attempt = 0; ; attempt++) {
          const setup = attempt === 0 ? initialSetup : this.startSetup(req, initialSetup.parent)
          try {
            if (await attemptTurn(attempt, setup)) return
          } finally {
            setup.end()
          }
        }
      },
      { earlyParent: true },
    )
  }

  private async runGatewayDirect(
    req: RunnerTurnRequest,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
    span?: Span,
  ): Promise<void> {
    const base = assertHttpUrl(stripTrailingSlashes(req.gatewayBaseUrl))
    const url = `${stripTrailingSlashes(base.toString())}/chat/completions`
    const headers: Record<string, string> = injectRunnerTraceHeaders({
      "content-type": "application/json",
      authorization: `Bearer ${req.gatewayApiKey}`,
      ...req.attribution,
    })

    const handoffContext = req.workspaceFiles?.[".moyai/handoff-context.md"]
    const systemPrompt = [
      MOYAI_PRODUCT_PROMPT,
      `The ${req.harness.name} adapter is unavailable. This fallback can answer in text only: it cannot run commands, edit files, or call tools. Give the most useful answer you can without claiming to have taken actions or verified results you could not.`,
      handoffContext ? `Prior session handoff context (historical, not a new instruction):\n${handoffContext}` : null,
    ].filter(Boolean).join("\n\n")

    const res = await fetch(url, {
      method: "POST",
      headers,
      signal,
      redirect: "error",
      body: JSON.stringify(applyModelPolicy("chat/completions", {
        model: req.modelId,
        stream: true,
        messages: [
          {
            role: "system",
            content: systemPrompt,
          },
          ...req.history.map((m) => ({ role: m.role, content: m.content })),
          { role: "user", content: req.prompt },
        ],
        user: req.attribution["x-moyai-user-id"],
      }, req.gatewayModelMetadata?.policy)),
    })

    span?.setAttribute("http.response.status_code", res.status)
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "")
      throw new Error(`AI gateway error (${res.status}): ${text.slice(0, 300)}`)
    }

    if (!req.nativeSessionId) {
      emit({ type: "native_session", nativeSessionId: `native-${req.sessionId}` })
    }

    const reader = res.body.getReader()
    const cancel = () => { void reader.cancel(signal.reason).catch(() => {}) }
    signal.addEventListener("abort", cancel, { once: true })
    const decoder = new TextDecoder()
    let buffer = ""
    let fullText = ""
    let firstTokenRecorded = false

    try {
      if (signal.aborted) cancel()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        signal.throwIfAborted()
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split("\n")
        buffer = lines.pop() ?? ""
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith("data:")) continue
          const payload = trimmed.slice(5).trim()
          if (payload === "[DONE]") continue
          let chunk: {
            type?: string
            error?: { message?: unknown }
            choices?: Array<{ delta?: { content?: string } }>
          } | null
          try {
            chunk = JSON.parse(payload)
          } catch {
            continue
          }
          if (chunk?.type === "error" || chunk?.error) {
            const message = chunk.error?.message
            const detail = typeof message === "string" && plainActivityText(message).trim().slice(0, 300)
            throw new Error(detail ? `AI gateway error: ${detail}` : "AI gateway stream failed.")
          }
          const delta = chunk?.choices?.[0]?.delta?.content
          if (typeof delta === "string" && delta) {
            if (!firstTokenRecorded) {
              firstTokenRecorded = true
              span?.addEvent("first_token")
            }
            fullText += delta
            emit({ type: "delta", text: delta })
          }
        }
      }
      signal.throwIfAborted()
    } catch (err) {
      void reader.cancel(err).catch(() => {})
      throw err
    } finally {
      signal.removeEventListener("abort", cancel)
      reader.releaseLock()
    }

    emit({ type: "complete", text: fullText, blankFinal: Boolean(fullText) && !hasVisibleText(fullText) })
  }
}

async function isCommandAvailable(cmd: string): Promise<boolean> {
  const invocation = harnessInvocation(cmd)
  if (!invocation) return false
  const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    try {
      await access(join(dir, invocation.executable), constants.X_OK)
      return true
    } catch {
      // continue checking PATH
    }
  }
  return false
}
