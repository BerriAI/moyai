import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { access, constants } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { Readable, Writable } from "node:stream"
import { randomUUID } from "node:crypto"
import { stripVTControlCharacters } from "node:util"
import { context, SpanKind, SpanStatusCode, type Context, type Span } from "@opentelemetry/api"
import {
  client, methods, ndJsonStream, PROTOCOL_VERSION,
  type AgentCapabilities, type McpServer, type SessionConfigOption, type NewSessionResponse, type PromptResponse,
  type ToolCall, type ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable"
import { TOOL_ACTIVITY_LIMITS, type RunnerStreamEvent, type RunnerTurnRequest, type ToolActivityDetails } from "@moyai/shared"
import { computerToolName } from "./computer/events.js"
import { withGitHubCredentialFile, withGitHubCredentials } from "./github-credentials.js"
import { getRunnerTracer, injectRunnerTraceHeaders, redactRunnerText, withRunnerSpan } from "./telemetry.js"

const ALLOWED_HARNESS_COMMANDS = new Set([
  "claude-agent-acp",
  "claude-code-acp",
  "codex-acp",
  "hermes",
  "moyai-custom-acp",
])

const TRUNCATED = "\n[… truncated]"
const MAX_ACTIVE_TOOLS = 128
const MAX_TOOL_CONTENT_BLOCKS = 64

function plainActivityText(value: string, truncated = false) {
  return redactRunnerText(stripVTControlCharacters(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ""), undefined, truncated)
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

export class ToolActivityOutput {
  private buffer?: Buffer
  private length = 0
  private truncated = false

  append(data: string) {
    if (this.truncated || !data) return
    const limit = TOOL_ACTIVITY_LIMITS.output
    this.buffer ??= Buffer.alloc(limit)
    const written = this.buffer.write(data, this.length, limit - this.length)
    this.length += written
    this.truncated = data.length > written || Buffer.byteLength(data) > written
  }

  preview() {
    if (!this.buffer) return
    const text = plainActivityText(this.buffer.toString("utf8", 0, this.length), this.truncated)
    return truncateActivity(text, TOOL_ACTIVITY_LIMITS.output, this.truncated)
  }
}

function terminalOutputDelta(update: ToolCall | ToolCallUpdate) {
  const delta = update._meta?.terminal_output_delta
  if (textField(delta, "terminal_id") === update.toolCallId) return textField(delta, "data")
}

export function normalizeToolActivity(
  update: ToolCall | ToolCallUpdate,
  previous: ToolActivityDetails = {},
  terminal?: ToolActivityOutput,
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
  const delta = terminalOutputDelta(update)
  const exit = update._meta?.terminal_exit
  const terminalExitCode = textField(exit, "terminal_id") === update.toolCallId ? integerField(exit, "exit_code") : undefined
  const canInferExecute = update.kind == null && !details.kind
  if (canInferExecute && (command?.trim() || stdout || stderr || delta || terminalExitCode !== undefined)) details.kind = "execute"
  const blocks = Array.isArray(update.content) ? update.content : []
  const edits = new Map(details.edits?.map(edit => [edit.path, edit]))
  const output = new ToolActivityOutput()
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
    } else if ((details.kind === "execute" || canInferExecute) && block.type === "content" && block.content?.type === "text"
      && typeof block.content.text === "string") {
      const text = block.content.text
      const consoleBody = /^(`{3,})console\r?\n([\s\S]*?)\r?\n\1\s*$/.exec(text)?.[2]
      if (canInferExecute && consoleBody !== undefined) details.kind ??= "execute"
      output.append(consoleBody ?? text)
    }
  }
  if (details.kind === "edit" && blocks.length > MAX_TOOL_CONTENT_BLOCKS) details.editsTruncated = true
  if (edits.size) details.edits = [...edits.values()]
  if (details.kind === "execute") {
    if (command?.trim()) details.command = activityText(command, limits.command)
    if (delta) terminal?.append(delta)
    const result = typeof raw === "string" ? raw : textField(raw, "output") || stdout
    const error = stderr || (update.status === "failed" ? textField(raw, "error") : undefined)
    if (error) details.stderr = activityText(error, limits.output)
    const exitCode = terminalExitCode ?? integerField(raw, "exit_code") ?? integerField(raw, "exitCode")
    if (exitCode !== undefined) details.exitCode = exitCode
    const terminalOutput = update.status === "completed" || update.status === "failed" ? terminal?.preview() : undefined
    const preview = terminalOutput || output.preview()
    if (preview) details.output = preview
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

// Only the runner can supply these endpoints, after parsing the wire request.
type LocalServer = { url: string; token: string }
type AcpTurn = RunnerTurnRequest & {
  computer?: LocalServer
  skillServer?: LocalServer & { instructions: string }
  additionalServers?: Record<string, LocalServer>
}

export function turnMcpServers(
  req: Pick<AcpTurn, "gatewayMcpToken" | "gatewayBaseUrl" | "delegation" | "hindsight" | "computer" | "skillServer" | "additionalServers">,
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
  if (req.hindsight) {
    mcpServers.push({
      name: "hindsight", type: "http", url: assertHttpUrl(req.hindsight.url).href,
      headers: [{ name: "Authorization", value: `Bearer ${req.hindsight.token}` }, ...extraTraceHeaders],
    })
  }
  return mcpServers
}

export type ApprovalResolver = (decision: { approved: boolean; reason?: string }) => void

/**
 * Runs a single harness turn inside the sandbox:
 * - Launches the configured ACP v1 harness adapter over stdio when available.
 * - Negotiates ACP capabilities (initialize -> session/new or session/load -> session/prompt).
 * - Bridges permission requests and streaming updates back to the control plane.
 * - Falls back to direct LiteLLM OpenAI-compatible streaming when the binary is absent
 *   (used for lightweight sandbox images & gateway-direct smoke tests).
 */
export class AcpBridge {
  private pendingApprovals = new Map<string, ApprovalResolver>()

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
  ): Promise<void> {
    const hasBinary = await isCommandAvailable(req.harness.command)
    if (hasBinary) {
      await withGitHubCredentialFile(req.env, file => this.runAcpStdio(req, workspaceDir, signal, emit, file))
      return
    }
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
    workspaceDir: string,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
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
      async () => {
        const acpTraceHeaders = injectRunnerTraceHeaders()
        const effectiveTraceparent = acpTraceHeaders.traceparent ?? req.attribution.traceparent
        const effectiveTracestate = acpTraceHeaders.tracestate ?? req.attribution.tracestate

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

        const env = withGitHubCredentials({
          ...process.env,
          ...req.env,
          OPENAI_BASE_URL: req.gatewayBaseUrl,
          OPENAI_API_KEY: req.gatewayApiKey,
          CODEX_API_KEY: req.gatewayApiKey,
          OPENAI_MODEL: req.modelId,
          ANTHROPIC_BASE_URL: anthropicBaseUrl,
          ANTHROPIC_API_KEY: anthropicApiKey,
          ANTHROPIC_MODEL: req.modelId,
          // Sign-in and image generation can outlive Claude Code's default tool timeout.
          ...((req.computer || req.additionalServers?.images) && req.harness.id === "claude-code" && !req.env.MCP_TOOL_TIMEOUT && !process.env.MCP_TOOL_TIMEOUT
            ? { MCP_TOOL_TIMEOUT: "900000" } : {}),
          MOYAI_SESSION_ID: req.sessionId,
          MOYAI_RUN_ID: req.runId,
          MOYAI_MODEL_ID: req.modelId,
          ...(effectiveTraceparent ? { TRACEPARENT: effectiveTraceparent } : {}),
          ...(effectiveTracestate ? { TRACESTATE: effectiveTracestate } : {}),
        }, req.env, githubCredentialFile)

        if (!ALLOWED_HARNESS_COMMANDS.has(req.harness.command)) {
          throw new Error(`Harness command '${req.harness.command}' is not in the certified allowlist`)
        }

        const args = [...req.harness.args]
        const child: ChildProcessWithoutNullStreams = spawn(req.harness.command, args, {
          cwd: workspaceDir,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        })

        // Adapter diagnostics may contain credentials. Never forward stderr to the event log.
        child.stderr.resume()
        const exited = new Promise<void>((resolve) => {
          child.once("close", () => resolve())
          child.once("error", () => resolve())
        })
        const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
        let accumulatedText = ""
        let streamingPrompt = false
        let firstTokenRecorded = false
        let sessionId = req.nativeSessionId
        let cancelTimer: NodeJS.Timeout | undefined
        let promptContext: Context = context.active()
        let promptSpan: Span | null = null
        const activeTools = new Map<string, { span: Span; details?: ToolActivityDetails; terminal?: ToolActivityOutput; computer: boolean }>()
        const activeApprovalSpans = new Map<string, Span>()
        const pending = new Set<string>()
        const cancelPermissions = () => {
          for (const id of pending) this.resolveApproval(id, false)
        }
        const acp = client({ name: "moyai-runner" })
          .onNotification(methods.client.session.update, ({ params }) => {
            // session/load may replay history before the current prompt starts.
            if (!streamingPrompt || params?.sessionId !== sessionId || !params?.update) return
            const { update } = params
            if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
              if (!firstTokenRecorded) {
                firstTokenRecorded = true
                promptSpan?.addEvent("first_token")
              }
              accumulatedText += update.content.text
              emit({ type: "delta", text: update.content.text })
              return
            }
            if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return
            const callId = update.toolCallId
            if (typeof callId !== "string" || !callId || callId.length > 256) return
            const computerName = computerToolName(
              typeof update.name === "string" ? update.name : typeof update.title === "string" ? update.title : "",
              { rawInput: update.rawInput },
            )
            let tool = activeTools.get(callId)
            if (update.sessionUpdate === "tool_call" && !tool) {
              if (activeTools.size === MAX_ACTIVE_TOOLS) {
                const oldest = activeTools.keys().next().value!
                activeTools.get(oldest)?.span.end()
                activeTools.delete(oldest)
              }
              const terminal = computerName ? undefined : new ToolActivityOutput()
              const details = computerName ? undefined : normalizeToolActivity(update, undefined, terminal)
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
              tool = { span: toolSpan, details, terminal, computer: !!computerName }
              activeTools.set(callId, tool)
              emit({ type: "tool_call", callId, name, input: {}, details })
            } else if (tool && update.sessionUpdate === "tool_call_update") {
              tool.computer ||= !!computerName
              if (tool.computer) tool.terminal = undefined
              tool.details = tool.computer ? undefined : normalizeToolActivity(update, tool.details, tool.terminal)
            }
            if (update.status !== "completed" && update.status !== "failed") return
            const isError = update.status === "failed"
            if (tool) {
              activeTools.delete(callId)
              tool.span.setStatus({ code: isError ? SpanStatusCode.ERROR : SpanStatusCode.OK })
              tool.span.end()
            }
            emit({ type: "tool_result", callId, output: "", details: tool?.details, isError })
          })
          .onRequest(methods.client.session.requestPermission, async ({ params }) => {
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
          })

        try {
          await acp.connectWith(stream, async agent => {
            const onAbort = () => {
              cancelPermissions()
              if (sessionId) void agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {})
              cancelTimer = setTimeout(() => child.kill("SIGKILL"), 2000)
            }
            signal.throwIfAborted()
            signal.addEventListener("abort", onAbort, { once: true })
            try {
              const init = await withRunnerSpan(
                "moyai.runner.acp.initialize",
                { "moyai.harness_id": req.harness.id },
                () => agent.request(methods.agent.initialize, {
                  protocolVersion: PROTOCOL_VERSION,
                  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                  clientInfo: { name: "moyai-runner", version: "2.0.0" },
                }),
              )
              if (init.protocolVersion != null && init.protocolVersion !== PROTOCOL_VERSION) {
                throw new Error(`Unsupported ACP version ${init.protocolVersion}`)
              }
              const caps = init.agentCapabilities
              if (req.harness.command === "codex-acp" && caps?.providers && !isOpenAiDirect) {
                const providerHeaders: Record<string, string> = {
                  ...(req.gatewayApiKey ? { Authorization: `Bearer ${req.gatewayApiKey}` } : {}),
                  ...acpTraceHeaders,
                }
                await withRunnerSpan(
                  "moyai.runner.acp.providers_set",
                  { "moyai.harness_id": req.harness.id },
                  () => agent.request(methods.agent.providers.set, {
                    providerId: "openai", apiType: "openai", baseUrl: stripTrailingSlashes(req.gatewayBaseUrl),
                    ...(Object.keys(providerHeaders).length > 0 ? { headers: providerHeaders } : {}),
                  }),
                )
              } else {
                const auth = init.authMethods?.find(m => ["api-key", "openai-api-key", "codex-api-key"].includes(m.id))
                if (auth && req.gatewayApiKey) {
                  await withRunnerSpan(
                    "moyai.runner.acp.authenticate",
                    { "moyai.harness_id": req.harness.id },
                    () => agent.request(methods.agent.authenticate, {
                      methodId: auth.id,
                      ...(auth.id === "api-key" ? { _meta: { "api-key": { apiKey: req.gatewayApiKey } } } : {}),
                    }),
                  )
                }
              }
              const mcpServers = turnMcpServers(req, caps, acpTraceHeaders)
              const setup = { cwd: workspaceDir, mcpServers }
              let options: SessionConfigOption[] | null | undefined
              if (sessionId) {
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
              } else {
                const created = await withRunnerSpan(
                  "moyai.runner.acp.session_new",
                  { "moyai.session_id": req.sessionId },
                  () => agent.request<NewSessionResponse>(methods.agent.session.new, setup),
                )
                sessionId = created.sessionId
                options = created.configOptions
                emit({ type: "native_session", nativeSessionId: sessionId })
              }
              const model = options?.find(option => option.category === "model")
              if (model?.type === "select" && model.options.some(option => "value" in option && option.value === req.modelId)) {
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
              signal.throwIfAborted()
              streamingPrompt = true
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
                  return agent.request<PromptResponse>(methods.agent.session.prompt, {
                    sessionId: sessionId!,
                    prompt: [{ type: "text", text: req.skillServer && caps?.mcpCapabilities?.http
                      ? `${req.skillServer.instructions}\n\n${req.prompt}` : req.prompt }],
                  })
                },
              )
              if (result.stopReason !== "end_turn") throw new Error(`ACP stopped with ${result.stopReason}`)
              // The remaining ACP usage metadata is opaque to Moyai.
              const thoughtTokens = result.usage?.thoughtTokens
              const usage = typeof thoughtTokens === "number" && Number.isSafeInteger(thoughtTokens) && thoughtTokens > 0
                ? { thoughtTokens } : undefined
              emit({ type: "complete", text: accumulatedText, usage })
            } finally {
              signal.removeEventListener("abort", onAbort)
            }
          })
        } catch (error) {
          if (child.exitCode !== null || child.signalCode !== null || child.stdout.readableEnded) {
            throw new Error(`ACP adapter '${req.harness.command}' is not running`)
          }
          throw error
        } finally {
          for (const { span: toolSpan } of activeTools.values()) {
            toolSpan.end()
          }
          activeTools.clear()
          for (const [approvalId, approvalSpan] of activeApprovalSpans) {
            this.pendingApprovals.delete(approvalId)
            approvalSpan.setStatus({ code: SpanStatusCode.ERROR, message: "Turn ended while approval pending" })
            approvalSpan.end()
          }
          activeApprovalSpans.clear()
          clearTimeout(cancelTimer)
          cancelPermissions()
          child.stdin.end()
          child.kill("SIGTERM")
          const force = setTimeout(() => child.kill("SIGKILL"), 1000)
          await exited
          clearTimeout(force)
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
