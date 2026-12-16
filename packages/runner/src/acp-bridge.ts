import { AsyncLocalStorage } from "node:async_hooks"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { access, constants, lstat, readdir } from "node:fs/promises"
import { delimiter, join, resolve } from "node:path"
import { Readable, Writable } from "node:stream"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { stripVTControlCharacters } from "node:util"
import { context, SpanKind, SpanStatusCode, type Context, type Span } from "@opentelemetry/api"
import {
  client, methods, ndJsonStream, PROTOCOL_VERSION,
  type AgentCapabilities, type ClientConnection, type McpServer, type SessionConfigOption,
  type InitializeResponse, type NewSessionResponse, type PromptResponse, type RequestPermissionRequest, type RequestPermissionResponse,
  type SessionNotification, type ToolCall, type ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable"
import {
  DEFAULT_HARNESSES, joinTextSegments, PLAN_LIMITS, preferredHarness, THOUGHT_STREAM_LIMITS, TOOL_ACTIVITY_LIMITS,
  type PlanEntry, type RunnerStreamEvent, type RunnerTurnRequest, type ToolActivityDetails,
} from "@moyai/shared"
import { computerToolName } from "./computer/events.js"
import { AcpRelay, type AcpRelaySession } from "./acp-relay.js"
import { GitHubCredentialLease, hasGitHubCredentials, withGitHubCredentialFile, withGitHubCredentials, withoutGitHubCredentials } from "./github-credentials.js"
import { getRunnerTracer, injectRunnerTraceHeaders, redactRunnerText, redactRunnerTextPrefix, withRedactedSecrets, withRunnerSpan } from "./telemetry.js"

const ALLOWED_HARNESS_COMMANDS = new Set([
  "claude-agent-acp",
  "claude-code-acp",
  "codex-acp",
  "hermes",
  "moyai-custom-acp",
])
const REUSABLE_HARNESS_COMMANDS = new Set(["claude-agent-acp", "claude-code-acp", "codex-acp"])
const ACP_HEALTH_TIMEOUT_MS = 750

const TRUNCATED = "\n[… truncated]"
const MAX_ACTIVE_TOOLS = 128
const MAX_TOOL_CONTENT_BLOCKS = 64
const DEFAULT_TOOL_UPDATE_INTERVAL_MS = 250
const THOUGHT_FLUSH_INTERVAL_MS = 250
const MAX_RAW_THOUGHT_BYTES = THOUGHT_STREAM_LIMITS.maxBytes * 2

function stripActivityControls(value: string) {
  return stripVTControlCharacters(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
}

function plainActivityText(value: string) {
  return redactRunnerText(stripActivityControls(value))
}

function truncateActivity(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text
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

function textField(value: unknown, field: string) {
  if (value && typeof value === "object" && field in value) {
    const candidate = (value as Record<string, unknown>)[field]
    if (typeof candidate === "string") return candidate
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
  const cleaned = redactRunnerTextPrefix(plain)
  const limit = THOUGHT_STREAM_LIMITS.maxBytes
  if (truncated) return truncateActivity(cleaned + TRUNCATED, limit)
  if (Buffer.byteLength(cleaned) <= limit - Buffer.byteLength(TRUNCATED)) return cleaned
  if (terminal && Buffer.byteLength(cleaned) <= limit) return cleaned
  return truncateActivity(cleaned + TRUNCATED, limit)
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

export function normalizeToolActivity(update: ToolCall | ToolCallUpdate, previous: ToolActivityDetails = {}): ToolActivityDetails {
  const details = { ...previous }
  if (update.kind === "execute" || update.kind === "edit") details.kind = update.kind
  const limits = TOOL_ACTIVITY_LIMITS
  if (details.kind === "execute") {
    const command = textField(update.rawInput, "command") ?? textField(update.rawInput, "cmd")
    if (command?.trim()) details.command = activityText(command, limits.command)
  }
  const blocks = Array.isArray(update.content) ? update.content : []
  const edits = new Map(details.edits?.map(edit => [edit.path, edit]))
  let output = ""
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
      edits.set(path, {
        path,
        oldText: typeof block.oldText === "string" ? activityText(block.oldText, limits.editText) : null,
        newText: activityText(block.newText, limits.editText),
      })
    } else if (details.kind === "execute" && block.type === "content" && block.content?.type === "text"
      && typeof block.content.text === "string" && !output.endsWith(TRUNCATED)) {
      const text = block.content.text
      const consoleBody = /^(`{3,})console\r?\n([\s\S]*?)\r?\n\1\s*$/.exec(text)?.[2]
      const plain = plainActivityText(consoleBody ?? text)
      output = truncateActivity(output ? output + "\n" + plain : plain, limits.output)
    }
  }
  if (details.kind === "edit" && blocks.length > MAX_TOOL_CONTENT_BLOCKS) details.editsTruncated = true
  if (details.kind === "edit" && edits.size === 0) {
    const rawPath = textField(update.rawInput, "file_path") ?? textField(update.rawInput, "path")
    const rawNew = textField(update.rawInput, "new_string") ?? textField(update.rawInput, "content")
    const rawOld = textField(update.rawInput, "old_string")
    if (rawPath && rawNew !== undefined) {
      const path = activityText(rawPath, limits.path)
      if (path) {
        edits.set(path, {
          path,
          oldText: rawOld !== undefined ? activityText(rawOld, limits.editText) : null,
          newText: activityText(rawNew, limits.editText),
        })
      }
    }
  }
  if (edits.size) details.edits = [...edits.values()]
  if (details.kind === "execute") {
    const raw = update.rawOutput
    const streams = [textField(raw, "stdout"), textField(raw, "stderr")].filter(Boolean)
    const result = typeof raw === "string" ? raw : textField(raw, "output") || streams.join("\n")
    if (output) details.output = output
    else if (result) details.output = activityText(result, limits.output)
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
  req: Pick<RunnerTurnRequest, "gatewayMcpToken" | "gatewayBaseUrl">,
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
  return [{
    type: "http",
    name: "litellm",
    url: new URL("mcp", base).href,
    headers,
  }]
}

// Local endpoints are supplied by the runner after parsing the wire request.
type LocalServer = { url: string; token: string }
type AcpTurn = RunnerTurnRequest & { computer?: LocalServer; skillServer?: LocalServer & { instructions: string } }

function claudeRelayEnvironment(harness: AcpTurn["harness"], env: NodeJS.ProcessEnv) {
  return harness.id === "claude-code" && env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS === undefined
    ? { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "0" }
    : {}
}

export function turnMcpServers(
  req: Pick<AcpTurn, "gatewayMcpToken" | "gatewayBaseUrl" | "delegation" | "hindsight" | "computer" | "skillServer">,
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
  for (const [name, server] of [["computer", req.computer], ["skills", req.skillServer]] as const) {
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
  if (req.hindsight) {
    mcpServers.push({
      name: "hindsight", type: "http", url: assertHttpUrl(req.hindsight.url).href,
      headers: [{ name: "Authorization", value: `Bearer ${req.hindsight.token}` }, ...extraTraceHeaders],
    })
  }
  return mcpServers
}

export type ApprovalResolver = (decision: { approved: boolean; reason?: string }) => void

type TurnHandlers = {
  update: (params: SessionNotification) => void
  permission: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>
}

type CacheOutcome = "miss" | "hit" | "prewarmed" | "config_changed" | "credential_changed" | "session_changed" | "disconnected" | "health_failed" | "turn_scoped"

type LiveProcess = {
  command: string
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
  capabilities?: AgentCapabilities
  handlers?: TurnHandlers
  relay?: AcpRelaySession
  git?: GitHubCredentialLease
  stderrTail: string
}

const MAX_STDERR_BYTES = 8 * 1024
const MAX_ERROR_DETAIL_CHARS = 300

function appendBoundedStderr(current: string, chunk: string): string {
  const combined = current + chunk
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

function formatAcpError(
  error: unknown,
  modelId: string,
  gatewayError?: { status: number; message: string },
): Error {
  const baseMessage = error instanceof Error ? error.message : String(error)
  const isGeneric = /^(internal error|unknown error|request failed)$/i.test(baseMessage.trim())
  if (gatewayError && (isGeneric || !baseMessage.includes(gatewayError.message))) {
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

async function repositoryCwd(workspace: string): Promise<string> {
  const missing = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR"
  }
  const entries = async (path: string) => {
    try {
      return await readdir(path, { withFileTypes: true })
    } catch (error) {
      if (missing(error)) return []
      throw error
    }
  }
  const stat = (path: string) => lstat(path).catch(error => {
    if (!missing(error)) throw error
  })
  const repositories = join(workspace, "repositories")
  if (!(await stat(repositories))?.isDirectory()) return workspace
  let checkout: string | undefined
  for (const owner of await entries(repositories)) {
    if (!owner.isDirectory()) continue
    const directory = join(repositories, owner.name)
    for (const repo of await entries(directory)) {
      if (!repo.isDirectory()) continue
      const path = join(directory, repo.name)
      const git = await stat(join(path, ".git"))
      if (!git?.isDirectory() && !git?.isFile()) continue
      if (checkout) return workspace
      checkout = path
    }
  }
  return checkout ?? workspace
}

function signalHarness(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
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
  private readonly processes = new Map<string, LiveProcess>()
  private prepared?: { entry: LiveProcess; harness: AcpTurn["harness"]; workspace: string; model: string; computer: boolean; env: NodeJS.ProcessEnv }
  private readonly fingerprintKey = randomBytes(32)
  private readonly relay = new AcpRelay()
  private readonly maxProcesses: number
  private readonly idleMs: number
  private readonly setupTimeoutMs: number
  private readonly promptTimeoutMs: number
  private readonly toolUpdateIntervalMs: number
  private closed = false

  constructor(options: { maxProcesses?: number; idleMs?: number; setupTimeoutMs?: number; promptTimeoutMs?: number; toolUpdateIntervalMs?: number } = {}) {
    this.maxProcesses = positiveInteger(options.maxProcesses ?? process.env.MOYAI_ACP_MAX_PROCESSES, 2)
    this.idleMs = positiveInteger(options.idleMs ?? process.env.MOYAI_ACP_IDLE_MS, 5 * 60_000)
    this.setupTimeoutMs = positiveInteger(options.setupTimeoutMs ?? process.env.MOYAI_ACP_SETUP_TIMEOUT_MS, 20_000)
    this.promptTimeoutMs = positiveInteger(options.promptTimeoutMs ?? process.env.MOYAI_ACP_PROMPT_TIMEOUT_MS, 30 * 60_000)
    this.toolUpdateIntervalMs = options.toolUpdateIntervalMs ?? DEFAULT_TOOL_UPDATE_INTERVAL_MS
  }

  async clear(): Promise<void> {
    if (this.prepared) await this.dispose(this.prepared.entry)
    await Promise.all([...this.processes.values()].map(process => this.dispose(process)))
  }

  async close(): Promise<void> {
    this.closed = true
    await this.clear()
    await this.relay.close()
  }

  private dispose(entry: LiveProcess): Promise<void> {
    if (entry.disposal) return entry.disposal
    clearTimeout(entry.idleTimer)
    const relayClosed = entry.relay?.close()
    entry.git?.close()
    entry.connection.close()
    signalHarness(entry.child, "SIGTERM")
    const force = setTimeout(() => signalHarness(entry.child, "SIGKILL"), 1000)
    const exited = entry.exited.finally(() => {
      clearTimeout(force)
      if (process.platform !== "win32") signalHarness(entry.child, "SIGKILL")
    })
    entry.disposal = Promise.all([exited, relayClosed]).then(() => {
      if (this.prepared?.entry === entry) this.prepared = undefined
    })
    return entry.disposal
  }

  private async initialize(entry: LiveProcess, harnessId: string): Promise<InitializeResponse> {
    const init = await withRunnerSpan("moyai.runner.acp.initialize", { "moyai.harness_id": harnessId },
      () => entry.connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "moyai-runner", version: "2.0.0" },
      }))
    if (init.protocolVersion != null && init.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Unsupported ACP version ${init.protocolVersion}`)
    }
    return init
  }

  async prewarm(workspaceDir: string, model: string, computer: boolean, signal: AbortSignal): Promise<boolean> {
    const harness = DEFAULT_HARNESSES.find(harness => harness.id === preferredHarness(model))
    if (!harness || this.closed || this.processes.size || this.prepared || !await isCommandAvailable(harness.command)) return false
    const relayBase = await this.relay.listen()
    signal.throwIfAborted()
    if (this.closed || this.processes.size || this.prepared) return false
    const env = { ...process.env }
    const entry = this.spawnProcess(harness, workspaceDir, (relay, git) => {
      const gateway = relay!.gatewayUrl
      return git!.environment({
        ...env,
        OPENAI_BASE_URL: gateway, ANTHROPIC_BASE_URL: gateway.slice(0, -3),
        OPENAI_API_KEY: "<RUNNER_RELAY>", CODEX_API_KEY: "<RUNNER_RELAY>", ANTHROPIC_API_KEY: "<RUNNER_RELAY>",
        OPENAI_MODEL: model, ANTHROPIC_MODEL: model, MOYAI_MODEL_ID: model,
        ...(computer && harness.id === "claude-code" && !env.MCP_TOOL_TIMEOUT ? { MCP_TOOL_TIMEOUT: "900000" } : {}),
        ...claudeRelayEnvironment(harness, env),
      })
    }, "", undefined, null, relayBase, true)
    const prepared = { entry, harness, workspace: resolve(workspaceDir), model, computer, env }
    this.prepared = prepared
    const expire = () => {
      if (this.prepared === prepared) return this.dispose(entry)
    }
    const setup = AbortSignal.any([signal, AbortSignal.timeout(this.setupTimeoutMs)])
    const dispose = () => void expire()
    setup.addEventListener("abort", dispose, { once: true })
    try {
      setup.throwIfAborted()
      entry.initialized = await this.initialize(entry, harness.id)
      // Codex discovers the gateway catalog in providers/set, which needs the turn's grant.
      if (harness.id === "claude-code") {
        await entry.connection.agent.request("_providers/models", { candidateModels: [model] }).catch(() => {})
      }
      setup.throwIfAborted()
      entry.connection.signal.throwIfAborted()
      entry.busy = false
      entry.idleTimer = setTimeout(dispose, this.idleMs).unref()
      return true
    } catch {
      await expire()
      return false
    } finally {
      setup.removeEventListener("abort", dispose)
    }
  }

  private async acquire(
    key: string,
    fingerprint: string,
    directGatewayKey: string | undefined,
    req: AcpTurn,
    workspaceDir: string,
    environment: (relay: AcpRelaySession | undefined, git: GitHubCredentialLease | undefined) => NodeJS.ProcessEnv,
    signal: AbortSignal,
    reportCache: (outcome: CacheOutcome) => void,
    useGatewayRelay: boolean,
    relayBase?: string,
    leaseGit = false,
  ): Promise<LiveProcess> {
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
        const invalidation = current.fingerprint !== fingerprint ? "config_changed"
          : current.directGatewayKey !== directGatewayKey ? "credential_changed"
          : current.sessionId !== req.nativeSessionId ? "session_changed"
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
      const prepared = this.prepared
      if (prepared) {
        const { entry } = prepared
        if (!entry.busy && !entry.disposal && !entry.connection.signal.aborted && entry.child.exitCode === null &&
            entry.child.signalCode === null && useGatewayRelay && !req.nativeSessionId &&
            prepared.workspace === resolve(workspaceDir) && prepared.model === req.modelId &&
            prepared.computer === Boolean(req.computer) && JSON.stringify(prepared.harness) === JSON.stringify(req.harness) &&
            Object.entries(withoutGitHubCredentials(req.env)).every(([key, value]) => prepared.env[key] === value)) {
          this.prepared = undefined
          clearTimeout(entry.idleTimer)
          entry.fingerprint = fingerprint
          entry.busy = true
          this.processes.set(key, entry)
          void entry.exited.then(() => { if (this.processes.get(key) === entry) this.processes.delete(key) })
          reportCache("prewarmed")
          return entry
        }
        await this.dispose(entry)
        continue
      }
      if (this.processes.size >= this.maxProcesses) {
        const oldestIdle = [...this.processes.values()].find(entry => !entry.busy || entry.disposal)
        if (!oldestIdle) throw new Error("ACP process capacity reached")
        await this.dispose(oldestIdle)
        continue
      }
      const entry = this.spawnProcess(req.harness, workspaceDir, environment, fingerprint, directGatewayKey,
        req.nativeSessionId, relayBase, leaseGit)
      this.processes.set(key, entry)
      reportCache("miss")
      void entry.exited.then(() => { if (this.processes.get(key) === entry) this.processes.delete(key) })
      return entry
    }
  }

  private spawnProcess(
    harness: AcpTurn["harness"], workspaceDir: string,
    environment: (relay: AcpRelaySession | undefined, git: GitHubCredentialLease | undefined) => NodeJS.ProcessEnv,
    fingerprint: string, directGatewayKey: string | undefined, sessionId: string | null,
    relayBase?: string, leaseGit = false,
  ): LiveProcess {
    const relay = relayBase ? this.relay.open(relayBase) : undefined
    let git: GitHubCredentialLease | undefined
    let child: ChildProcessWithoutNullStreams
    try {
      git = leaseGit ? new GitHubCredentialLease() : undefined
      child = spawn(harness.command, harness.args, {
        cwd: workspaceDir, env: environment(relay, git), stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      })
    } catch (error) {
      relay?.close()
      git?.close()
      throw error
    }
    const exited = new Promise<void>(resolve => child.once("close", () => resolve()))
    let entry: LiveProcess
    const connection = client({ name: "moyai-runner" })
      .onNotification(methods.client.session.update, ({ params }) => entry.handlers?.update(params))
      .onRequest(methods.client.session.requestPermission, async ({ params }) =>
        entry.handlers?.permission(params) ?? { outcome: { outcome: "cancelled" } })
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)))
    entry = { command: harness.command, fingerprint, directGatewayKey, child, exited, connection, busy: true, sessionId, relay, git, stderrTail: "" }
    // Capture a bounded tail of adapter stderr for redacted server-side diagnostics only.
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      entry.stderrTail = appendBoundedStderr(entry.stderrTail, chunk)
    })
    child.once("error", () => void this.dispose(entry))
    void exited.then(() => this.dispose(entry))
    void connection.closed.then(() => this.dispose(entry))
    return entry
  }

  resolveApproval(approvalId: string, approved: boolean, reason?: string): boolean {
    const resolve = this.pendingApprovals.get(approvalId)
    if (typeof resolve !== "function") return false
    this.pendingApprovals.delete(approvalId)
    resolve({ approved, reason })
    return true
  }

  async runTurn(
    req: AcpTurn,
    workspaceDir: string,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
    addSecret?: (secret: string) => void,
  ): Promise<void> {
    if (this.closed) throw new Error("ACP bridge is closed")
    const workspaceRoot = resolve(workspaceDir)
    const key = JSON.stringify([workspaceRoot, req.sessionId, req.writerEpoch,
      req.attribution["x-moyai-user-id"], req.attribution["x-moyai-team-id"]])
    const cached = this.processes.get(key)
    if (cached?.command === req.harness.command || await isCommandAvailable(req.harness.command)) {
      const cwd = await repositoryCwd(workspaceRoot)
      if (REUSABLE_HARNESS_COMMANDS.has(req.harness.command)) {
        await this.runAcpStdio(req, cwd, workspaceRoot, key, signal, emit, addSecret)
      } else {
        await withGitHubCredentialFile(req.env, file => this.runAcpStdio(req, cwd, workspaceRoot, key, signal, emit, addSecret, file))
      }
      return
    }
    if (cached && !cached.busy) await this.dispose(cached)
    emit({
      type: "status",
      message: `Adapter '${req.harness.command}' not installed in sandbox; routing via LiteLLM gateway`,
    })
    const base = assertHttpUrl(stripTrailingSlashes(req.gatewayBaseUrl))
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
      { kind: SpanKind.CLIENT },
    )
  }

  private async runAcpStdio(
    req: AcpTurn,
    cwd: string,
    workspaceRoot: string,
    key: string,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
    addSecret?: (secret: string) => void,
    githubCredentialFile?: string,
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
        const turnScoped = !REUSABLE_HARNESS_COMMANDS.has(req.harness.command)
        let cacheOutcome: CacheOutcome | undefined = turnScoped ? "turn_scoped" : undefined
        const reportCache = (outcome: CacheOutcome) => {
          if (cacheOutcome && outcome === "miss") return
          cacheOutcome = outcome
          span.setAttribute("moyai.acp.cache.outcome", outcome)
        }
        if (turnScoped) reportCache("turn_scoped")
        const gatewayBase = stripTrailingSlashes(req.gatewayBaseUrl)
        const useGatewayRelay = !turnScoped && gatewayBase.endsWith("/api/internal/gateway/v1")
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
        const relayBase = !turnScoped && (useGatewayRelay || upstreamMcp.length) ? await this.relay.listen() : undefined
        const leaseGit = !turnScoped && hasGitHubCredentials(req.env)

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
          const modelBaseUrl = useGatewayRelay ? relay!.gatewayUrl : req.gatewayBaseUrl
          const modelApiKey = useGatewayRelay ? "<RUNNER_RELAY>" : req.gatewayApiKey
          const env = {
            ...process.env,
            ...req.env,
            OPENAI_BASE_URL: modelBaseUrl,
            OPENAI_API_KEY: modelApiKey,
            CODEX_API_KEY: modelApiKey,
            OPENAI_MODEL: req.modelId,
            ANTHROPIC_BASE_URL: useGatewayRelay ? modelBaseUrl.slice(0, -3) : anthropicBaseUrl,
            ANTHROPIC_API_KEY: useGatewayRelay ? modelApiKey : anthropicApiKey,
            ANTHROPIC_MODEL: req.modelId,
            ...(useGatewayRelay ? claudeRelayEnvironment(req.harness, { ...process.env, ...req.env }) : {}),
            // A user sign-in can outlive Claude Code's default one-minute tool timeout.
            ...(req.computer && req.harness.id === "claude-code" && !req.env.MCP_TOOL_TIMEOUT && !process.env.MCP_TOOL_TIMEOUT
              ? { MCP_TOOL_TIMEOUT: "900000" } : {}),
            MOYAI_SESSION_ID: req.sessionId,
            ...(turnScoped ? { MOYAI_RUN_ID: req.runId } : {}),
            MOYAI_MODEL_ID: req.modelId,
            ...(turnScoped && acpTraceHeaders.traceparent ? { TRACEPARENT: acpTraceHeaders.traceparent } : {}),
            ...(turnScoped && acpTraceHeaders.tracestate ? { TRACESTATE: acpTraceHeaders.tracestate } : {}),
          }
          return git ? git.environment(env) : withGitHubCredentials(env, req.env, githubCredentialFile)
        }

        if (!ALLOWED_HARNESS_COMMANDS.has(req.harness.command)) {
          throw new Error(`Harness command '${req.harness.command}' is not in the certified allowlist`)
        }

        const directGatewayKey = useGatewayRelay ? undefined : req.gatewayApiKey
        const fingerprint = createHmac("sha256", this.fingerprintKey).update(JSON.stringify([
          cwd, req.harness, req.modelId, req.gatewayBaseUrl,
          Object.entries(turnScoped ? req.env : withoutGitHubCredentials(req.env)).sort(([left], [right]) => left.localeCompare(right)),
          upstreamMcp.map(server => server.name), leaseGit,
          turnScoped ? req.runId : undefined,
        ])).digest("hex")
        let nativeSessionId = req.nativeSessionId
        for (let attempt = 0; ; attempt++) {
          const entry = await this.acquire(key, fingerprint, directGatewayKey, { ...req, nativeSessionId }, cwd,
            environment, signal, reportCache, useGatewayRelay, relayBase, leaseGit)
          entry.stderrTail = ""
          const relaySecret = entry.relay && new URL(entry.relay.url).pathname.slice(1)
          if (relaySecret) addSecret?.(relaySecret)
          const modelBaseUrl = useGatewayRelay ? entry.relay!.gatewayUrl : req.gatewayBaseUrl
          const modelApiKey = useGatewayRelay ? "<RUNNER_RELAY>" : req.gatewayApiKey
          const agent = entry.connection.agent
          let promptSent = false
          let reusable = false
          const segments: string[] = []
          const seenToolCalls = new Set<string>()
          let currentSegment = ""
          let streamingPrompt = false
          let firstTokenRecorded = false
          let sessionId = entry.sessionId
          let cancelTimer: NodeJS.Timeout | undefined
          let promptContext: Context = context.active()
          let promptSpan: Span | null = null
          const activeTools = new Map<string, {
            span: Span
            name: string
            details?: ToolActivityDetails
            lastEmittedDetails?: string
            lastEmittedAt: number
            computer: boolean
          }>()
          const activeApprovalSpans = new Map<string, Span>()
          const pending = new Set<string>()
          const thoughtStream = { output: "", truncated: false }
          let thoughtEmitted = ""
          let thoughtTimer: NodeJS.Timeout | undefined
          let lastPlanSerialized = ""
          const flushThought = withRedactedSecrets([relaySecret], () => AsyncLocalStorage.bind((terminal = false) => {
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
          entry.handlers = withRedactedSecrets([relaySecret], () => ({
            update: AsyncLocalStorage.bind((params: SessionNotification) => {
              // session/load may replay history before the current prompt starts.
              if (!streamingPrompt || params?.sessionId !== sessionId || !params?.update) return
              const { update } = params
              if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
                thoughtStream.output = appendBoundedText(thoughtStream, update.content.text, MAX_RAW_THOUGHT_BYTES)
                if (!thoughtTimer && !thoughtEmitted.endsWith(TRUNCATED)) {
                  thoughtTimer = setTimeout(flushThought, THOUGHT_FLUSH_INTERVAL_MS).unref()
                }
                return
              }
              if (update.sessionUpdate === "plan" && "entries" in update) {
                const entries = normalizePlanEntries(update.entries)
                const serialized = JSON.stringify(entries)
                if (entries.length > 0 && serialized !== lastPlanSerialized) {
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
                currentSegment += update.content.text
                emit({ type: "delta", text: update.content.text })
                return
              }
              if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return
              if (update.sessionUpdate === "tool_call") flushThought()
              const callId = update.toolCallId
              if (typeof callId !== "string" || !callId || callId.length > 256) return
              const computerName = computerToolName(
                typeof update.name === "string" ? update.name : typeof update.title === "string" ? update.title : "",
                { rawInput: update.rawInput },
              )
              let tool = activeTools.get(callId)
              if (update.sessionUpdate === "tool_call" && !tool) {
                if (!seenToolCalls.has(callId)) {
                  seenToolCalls.add(callId)
                  if (currentSegment.trim()) segments.push(currentSegment)
                  currentSegment = ""
                }
                if (activeTools.size === MAX_ACTIVE_TOOLS) {
                  const oldest = activeTools.keys().next().value!
                  activeTools.get(oldest)?.span.end()
                  activeTools.delete(oldest)
                }
                const details = computerName ? undefined : normalizeToolActivity(update)
                const name = computerName ?? activityText(
                  typeof update.name === "string" ? update.name : typeof update.title === "string" ? update.title : "Tool", 256,
                )
                const toolSpan = getRunnerTracer().startSpan(
                  "moyai.runner.tool_call",
                  {
                    attributes: {
                      "moyai.session_id": req.sessionId,
                      "moyai.run_id": req.runId,
                      "moyai.tool.call_id": callId,
                      "moyai.tool.name": name,
                    },
                  },
                  promptContext,
                )
                const serialized = details ? JSON.stringify(details) : undefined
                tool = {
                  span: toolSpan,
                  name,
                  details,
                  lastEmittedDetails: serialized,
                  lastEmittedAt: Date.now(),
                  computer: !!computerName,
                }
                activeTools.set(callId, tool)
                emit({ type: "tool_call", callId, name, input: {}, details })
              } else if (tool && update.sessionUpdate === "tool_call_update") {
                tool.computer ||= !!computerName
                tool.details = tool.computer ? undefined : normalizeToolActivity(update, tool.details)
              }
              if (update.status !== "completed" && update.status !== "failed") {
                if (tool && update.sessionUpdate === "tool_call_update" && tool.details) {
                  const serialized = JSON.stringify(tool.details)
                  const now = Date.now()
                  if (serialized !== tool.lastEmittedDetails && now - tool.lastEmittedAt >= this.toolUpdateIntervalMs) {
                    tool.lastEmittedDetails = serialized
                    tool.lastEmittedAt = now
                    emit({ type: "tool_call", callId, name: tool.name, input: {}, details: tool.details })
                  }
                }
                return
              }
              const isError = update.status === "failed"
              if (tool) {
                activeTools.delete(callId)
                tool.span.setStatus({ code: isError ? SpanStatusCode.ERROR : SpanStatusCode.OK })
                tool.span.end()
              }
              emit({ type: "tool_result", callId, output: "", details: tool?.details, isError })
            }),
            permission: AsyncLocalStorage.bind(async (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
              const once = params.options.find(option => option.kind === "allow_once")
              if (!once || signal.aborted || !streamingPrompt || params.sessionId !== sessionId) {
                return { outcome: { outcome: "cancelled" } }
              }
              const approvalId = randomUUID()
              const toolName = params.toolCall.title ?? "permission"
              pending.add(approvalId)
              const approvalSpan = getRunnerTracer().startSpan(
                "moyai.runner.approval",
                {
                  attributes: {
                    "moyai.session_id": req.sessionId,
                    "moyai.run_id": req.runId,
                    "moyai.approval_id": approvalId,
                    "moyai.tool.name": redactRunnerText(toolName),
                  },
                },
                promptContext,
              )
              activeApprovalSpans.set(approvalId, approvalSpan)
              const decision = new Promise<{ approved: boolean }>(resolve => this.pendingApprovals.set(approvalId, resolve))
              emit({ type: "approval_request", approvalId, toolName,
                summary: params.toolCall.kind ?? "Harness requested tool permission", input: params.toolCall })
              const { approved } = await decision
              pending.delete(approvalId)
              if (activeApprovalSpans.delete(approvalId)) {
                approvalSpan.setAttribute("moyai.approval.approved", approved)
                approvalSpan.setStatus({ code: SpanStatusCode.OK })
                approvalSpan.end()
              }
              return { outcome: approved && !signal.aborted
                ? { outcome: "selected", optionId: once.optionId }
                : { outcome: "cancelled" } }
            }),
          }))

          const expire = () => void this.dispose(entry)
          let timedOut: "setup" | "prompt" | undefined
          const timeout = (phase: "setup" | "prompt", ms: number) => setTimeout(() => {
            timedOut = phase
            expire()
          }, ms)
          let requestTimer = timeout("setup", entry.capabilities || entry.initialized
            ? Math.min(this.setupTimeoutMs, ACP_HEALTH_TIMEOUT_MS) : this.setupTimeoutMs)
          const onAbort = () => {
            streamingPrompt = false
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
          const finished = await withRedactedSecrets([relaySecret], async () => {
            try {
              signal.throwIfAborted()
              entry.relay?.begin(useGatewayRelay ? { url: gatewayBase,
                headers: { Authorization: `Bearer ${req.gatewayApiKey}` } } : undefined, upstreamMcp, acpTraceHeaders, signal)
              entry.git?.begin(req.env)
              if (entry.capabilities || entry.initialized) {
                // A JSON-RPC method-not-found response also proves the transport is responsive.
                await agent.request("moyai/health", {}).catch((error: unknown) => {
                  if ((error as { code?: number } | null)?.code !== -32601) {
                    reportCache("health_failed")
                    throw error
                  }
                })
                if (entry.initialized && !entry.capabilities) {
                  clearTimeout(requestTimer)
                  requestTimer = timeout("setup", this.setupTimeoutMs)
                }
              }
              let recoveredFromMissingNativeSession = false
              if (!sessionId || !entry.capabilities) {
                const init = entry.initialized ?? await this.initialize(entry, req.harness.id)
                const caps = init.agentCapabilities ?? {}
                if (req.harness.command === "codex-acp" && caps?.providers && !isOpenAiDirect) {
                  const providerHeaders: Record<string, string> = {
                    ...(modelApiKey ? { Authorization: `Bearer ${modelApiKey}` } : {}),
                    ...(turnScoped ? acpTraceHeaders : {}),
                  }
                  await withRunnerSpan(
                    "moyai.runner.acp.providers_set",
                    { "moyai.harness_id": req.harness.id },
                    () => agent.request(methods.agent.providers.set, {
                      providerId: "openai", apiType: "openai", baseUrl: stripTrailingSlashes(modelBaseUrl),
                      ...(Object.keys(providerHeaders).length > 0 ? { headers: providerHeaders } : {}),
                    }),
                  )
                } else {
                  const auth = init.authMethods?.find(m => ["api-key", "openai-api-key", "codex-api-key"].includes(m.id))
                  if (auth && modelApiKey) {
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
                const setup = { cwd, mcpServers }
                let options: SessionConfigOption[] | null | undefined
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
                }
                if (sessionId) {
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
                    if (!isNativeSessionNotFound(resumeError)) throw resumeError
                    await createNewSession()
                    recoveredFromMissingNativeSession = true
                  }
                } else {
                  await createNewSession()
                }
                const model = options?.find(option => option.category === "model")
                const modelInOptions = Boolean(
                  model?.type === "select" && model.options.some(option => "value" in option && option.value === req.modelId),
                )
                const modelAlreadySelected =
                  model?.type === "select" &&
                  (model.currentValue === req.modelId ||
                    (!resumedSession && req.harness.id === "claude-code" && !modelInOptions))
                if (modelAlreadySelected) {
                  // Fresh claude-code sessions already receive ANTHROPIC_MODEL in env; skip redundant set_model probe.
                } else if (model?.type === "select" && modelInOptions) {
                  await withRunnerSpan(
                    "moyai.runner.acp.set_model",
                    { "moyai.model_id": req.modelId },
                    () => agent.request(methods.agent.session.setConfigOption, {
                      sessionId: sessionId!, configId: model.id, value: req.modelId,
                    }),
                  )
                } else {
                  // Legacy adapters also receive the model through their per-turn environment.
                  await withRunnerSpan(
                    "moyai.runner.acp.set_model",
                    { "moyai.model_id": req.modelId },
                    () => agent.request("session/set_model", { sessionId, modelId: req.modelId }).catch(() => {}),
                  )
                }
                entry.capabilities = caps
                entry.initialized = undefined
                entry.sessionId = sessionId
              }
              clearTimeout(requestTimer)
              requestTimer = timeout("prompt", this.promptTimeoutMs)
              signal.throwIfAborted()
              entry.connection.signal.throwIfAborted()
              if ((!nativeSessionId || nativeSessionId !== sessionId) && sessionId) {
                nativeSessionId = sessionId
                emit({ type: "native_session", nativeSessionId: sessionId })
              }
              const result = await withRunnerSpan(
                "moyai.runner.acp.prompt",
                {
                  "moyai.session_id": req.sessionId,
                  "moyai.run_id": req.runId,
                  "moyai.harness_id": req.harness.id,
                  "gen_ai.request.model": req.modelId,
                },
                async (span) => {
                  promptSpan = span
                  promptContext = context.active()
                  entry.relay?.setTraceHeaders(traceHeaders())
                  signal.throwIfAborted()
                  promptSent = streamingPrompt = true
                  const prompt = [
                    req.skillServer && entry.capabilities?.mcpCapabilities?.http ? req.skillServer.instructions : null,
                    cwd !== workspaceRoot ? `Moyai workspace root: ${workspaceRoot} (separate from the repository working directory).` : null,
                    recoveredFromMissingNativeSession ? formatRecoveryHistory(req.history) : null,
                    req.prompt,
                  ].filter(Boolean).join("\n\n")
                  return agent.request<PromptResponse>(methods.agent.session.prompt, {
                    sessionId: sessionId!,
                    prompt: [{ type: "text", text: prompt }],
                  })
                },
              )
              reusable = true
              signal.throwIfAborted()
              if (result.stopReason !== "end_turn") throw new Error(`ACP stopped with ${result.stopReason}`)
              // The remaining ACP usage metadata is opaque to Moyai.
              const thoughtTokens = result.usage?.thoughtTokens
              const usage = typeof thoughtTokens === "number" && Number.isSafeInteger(thoughtTokens) && thoughtTokens > 0
                ? { thoughtTokens } : undefined
              flushThought(true)
              if (currentSegment.trim()) segments.push(currentSegment)
              emit({ type: "complete", text: joinTextSegments(segments), ...(segments.length > 1 ? { segments } : {}), usage })
              return true
            } catch (error) {
              flushThought(true)
              signal.throwIfAborted()
              const gatewayError = entry.relay?.lastGatewayError()
              const stderrTail = entry.stderrTail.trim()
              if (stderrTail) {
                const safeStderr = redactRunnerText(stderrTail, [relaySecret])
                console.error(
                  `[moyai-runner] ACP adapter '${req.harness.command}' error run=${req.runId} model=${req.modelId}: ${safeStderr}`,
                )
              }
              if (entry.connection.signal.aborted || entry.child.exitCode !== null ||
                  entry.child.signalCode !== null || entry.child.stdout.readableEnded) {
                // A prompt may have already executed tools, so only retry setup.
                if (!promptSent && attempt === 0 && !this.closed) return false
                if (timedOut) throw new Error(`ACP adapter '${req.harness.command}' timed out during ${timedOut}`)
                if (gatewayError) throw formatAcpError(error, req.modelId, gatewayError)
                throw new Error(`ACP adapter '${req.harness.command}' is not running`)
              }
              throw formatAcpError(error, req.modelId, gatewayError)
            } finally {
              const relayClosed = entry.relay?.end()
              entry.git?.end()
              signal.removeEventListener("abort", onAbort)
              clearTimeout(requestTimer)
              entry.handlers = undefined
              for (const { span: toolSpan } of activeTools.values()) {
                toolSpan.end()
              }
              activeTools.clear()
              for (const approvalSpan of activeApprovalSpans.values()) {
                approvalSpan.setStatus({ code: SpanStatusCode.ERROR, message: "Turn ended while approval pending" })
                approvalSpan.end()
              }
              activeApprovalSpans.clear()
              clearTimeout(cancelTimer)
              cancelPermissions()
              await relayClosed
              if (!reusable || turnScoped || entry.connection.signal.aborted) {
                await this.dispose(entry)
              } else {
                entry.busy = false
                entry.idleTimer = setTimeout(expire, this.idleMs).unref()
              }
            }
          })
          if (finished) return
        }
      },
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
    const systemPrompt = handoffContext
      ? `You are running inside a Moyai sandbox using the ${req.harness.name} harness.\n\nPrior session handoff context:\n${handoffContext}`
      : `You are running inside a Moyai sandbox using the ${req.harness.name} harness.`

    const res = await fetch(url, {
      method: "POST",
      headers,
      signal,
      redirect: "error",
      body: JSON.stringify({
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
      }),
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
    const decoder = new TextDecoder()
    let buffer = ""
    let fullText = ""
    let firstTokenRecorded = false

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith("data:")) continue
        const payload = trimmed.slice(5).trim()
        if (payload === "[DONE]") continue
        try {
          const chunk = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string } }>
          }
          const delta = chunk.choices?.[0]?.delta?.content
          if (delta) {
            if (!firstTokenRecorded) {
              firstTokenRecorded = true
              span?.addEvent("first_token")
            }
            fullText += delta
            emit({ type: "delta", text: delta })
          }
        } catch {
          // ignore malformed SSE keepalives
        }
      }
    }

    emit({ type: "complete", text: fullText })
  }
}

async function isCommandAvailable(cmd: string): Promise<boolean> {
  if (!ALLOWED_HARNESS_COMMANDS.has(cmd)) return false
  const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    try {
      await access(join(dir, cmd), constants.X_OK)
      return true
    } catch {
      // continue checking PATH
    }
  }
  return false
}
