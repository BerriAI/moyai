import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { access, constants } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { Readable, Writable } from "node:stream"
import { randomUUID } from "node:crypto"
import {
  client, methods, ndJsonStream, PROTOCOL_VERSION,
  type AgentCapabilities, type McpServer, type SessionConfigOption, type NewSessionResponse, type PromptResponse,
} from "@agentclientprotocol/sdk/unstable"
import type { RunnerStreamEvent, RunnerTurnRequest } from "@moyai/shared"
import { withGitHubCredentials } from "./github-credentials.js"

const SAFE_COMMAND_RE = /^[a-zA-Z0-9._/@+-]+$/

function isValidHarnessCommand(cmd: string): boolean {
  return Boolean(cmd) && SAFE_COMMAND_RE.test(cmd) && !cmd.includes("..")
}

function stripTrailingSlashes(value: string): string {
  let out = value.trim()
  while (out.endsWith("/")) out = out.slice(0, -1)
  return out
}

function assertHttpUrl(raw: string, options?: { allowlist?: boolean }): URL {
  const parsed = new URL(raw)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
  }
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
): McpServer[] {
  if (!req.gatewayMcpToken || !capabilities?.mcpCapabilities?.http) return []
  const base = assertHttpUrl(stripTrailingSlashes(req.gatewayBaseUrl))
  if (!base.pathname.endsWith("/api/internal/gateway/v1")) return []
  return [{
    type: "http",
    name: "litellm",
    url: new URL("mcp", base).href,
    headers: [{ name: "Authorization", value: `Bearer ${req.gatewayMcpToken}` }],
  }]
}

export function turnMcpServers(
  req: Pick<RunnerTurnRequest, "gatewayMcpToken" | "gatewayBaseUrl" | "delegation" | "hindsight">,
  capabilities?: AgentCapabilities,
): McpServer[] {
  const mcpServers = gatewayMcpServers(req, capabilities)
  if (!capabilities?.mcpCapabilities?.http) return mcpServers
  if (req.delegation) {
    const parsed = assertHttpUrl(req.delegation.url, { allowlist: false })
    if (!parsed.pathname.includes("/api/internal/delegation/")) {
      throw new Error(`Invalid delegation MCP path: ${parsed.pathname}`)
    }
    mcpServers.push({
      name: "moyai", type: "http", url: parsed.href,
      headers: [{ name: "Authorization", value: `Bearer ${req.delegation.token}` }],
    })
  }
  if (req.hindsight) {
    mcpServers.push({
      name: "hindsight", type: "http", url: assertHttpUrl(req.hindsight.url).href,
      headers: [{ name: "Authorization", value: `Bearer ${req.hindsight.token}` }],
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
    req: RunnerTurnRequest,
    workspaceDir: string,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
    prepared?: { env: Record<string, string>; extraArgs: string[] },
  ): Promise<void> {
    const searchPath = prepared?.env.PATH ?? process.env.PATH ?? ""
    const hasBinary = await isCommandAvailable(req.harness.command, searchPath)
    if (hasBinary) {
      await this.runAcpStdio(req, workspaceDir, signal, emit, prepared)
      return
    }
    emit({
      type: "status",
      message: `Adapter '${req.harness.command}' not installed in sandbox; routing via LiteLLM gateway`,
    })
    await this.runGatewayDirect(req, signal, emit)
  }

  private async runAcpStdio(
    req: RunnerTurnRequest,
    workspaceDir: string,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
    prepared?: { env: Record<string, string>; extraArgs: string[] },
  ): Promise<void> {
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
      ...prepared?.env,
      ...req.harness.env,
      ...req.env,
      OPENAI_BASE_URL: req.gatewayBaseUrl,
      OPENAI_API_KEY: req.gatewayApiKey,
      CODEX_API_KEY: req.gatewayApiKey,
      OPENAI_MODEL: req.modelId,
      ANTHROPIC_BASE_URL: anthropicBaseUrl,
      ANTHROPIC_API_KEY: anthropicApiKey,
      ANTHROPIC_MODEL: req.modelId,
      MOYAI_SESSION_ID: req.sessionId,
      MOYAI_RUN_ID: req.runId,
      MOYAI_MODEL_ID: req.modelId,
      ...(req.attribution.traceparent ? { TRACEPARENT: req.attribution.traceparent } : {}),
    }, req.env)

    if (!isValidHarnessCommand(req.harness.command)) {
      throw new Error(`Harness command '${req.harness.command}' is invalid`)
    }

    const args = [...req.harness.args, ...(prepared?.extraArgs ?? [])]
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
    let sessionId = req.nativeSessionId
    let cancelTimer: NodeJS.Timeout | undefined
    const pending = new Set<string>()
    const cancelPermissions = () => {
      for (const id of pending) this.resolveApproval(id, false)
    }
    const acp = client({ name: "moyai-runner" })
      .onNotification(methods.client.session.update, ({ params }) => {
        // session/load may replay history before the current prompt starts.
        if (!streamingPrompt || params.sessionId !== sessionId) return
        const { update } = params
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          accumulatedText += update.content.text
          emit({ type: "delta", text: update.content.text })
        } else if (update.sessionUpdate === "tool_call") {
          emit({ type: "tool_call", callId: update.toolCallId, name: update.title,
            input: (update.rawInput as Record<string, unknown>) ?? {} })
        } else if (update.sessionUpdate === "tool_call_update" &&
                   (update.status === "completed" || update.status === "failed")) {
          emit({ type: "tool_result", callId: update.toolCallId,
            output: JSON.stringify(update.rawOutput ?? update.content ?? ""), isError: update.status === "failed" })
        }
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        if (req.sessionControl?.turnSource === "delegated") {
          emit({
            type: "status",
            message: `Auto-cancelled interactive permission prompt '${params.toolCall.title ?? "permission"}' on delegated turn`,
          })
          return { outcome: { outcome: "cancelled" } }
        }
        const once = params.options.find(option => option.kind === "allow_once")
        if (!once || signal.aborted || !streamingPrompt || params.sessionId !== sessionId) {
          return { outcome: { outcome: "cancelled" } }
        }
        const approvalId = randomUUID()
        pending.add(approvalId)
        const decision = new Promise<{ approved: boolean }>(resolve => this.pendingApprovals.set(approvalId, resolve))
        emit({ type: "approval_request", approvalId, toolName: params.toolCall.title ?? "permission",
          summary: params.toolCall.kind ?? "Harness requested tool permission", input: params.toolCall })
        const { approved } = await decision
        pending.delete(approvalId)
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
          const init = await agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: "moyai-runner", version: "2.0.0" },
          })
          if (init.protocolVersion != null && init.protocolVersion !== PROTOCOL_VERSION) {
            throw new Error(`Unsupported ACP version ${init.protocolVersion}`)
          }
          const caps = init.agentCapabilities
          if (req.harness.command === "codex-acp" && caps?.providers && !isOpenAiDirect) {
            await agent.request(methods.agent.providers.set, {
              providerId: "openai", apiType: "openai", baseUrl: stripTrailingSlashes(req.gatewayBaseUrl),
              ...(req.gatewayApiKey ? { headers: { Authorization: `Bearer ${req.gatewayApiKey}` } } : {}),
            })
          } else {
            const auth = init.authMethods?.find(m => ["api-key", "openai-api-key", "codex-api-key"].includes(m.id))
            if (auth && req.gatewayApiKey) {
              await agent.request(methods.agent.authenticate, {
                methodId: auth.id,
                ...(auth.id === "api-key" ? { _meta: { "api-key": { apiKey: req.gatewayApiKey } } } : {}),
              })
            }
          }
          const mcpServers = turnMcpServers(req, caps)
          const setup = { cwd: workspaceDir, mcpServers }
          let options: SessionConfigOption[] | null | undefined
          if (sessionId) {
            if (caps?.sessionCapabilities?.resume) {
              const resumed = await agent.request(methods.agent.session.resume, { ...setup, sessionId })
              options = resumed?.configOptions
            } else if (caps?.loadSession) {
              const loaded = await agent.request(methods.agent.session.load, { ...setup, sessionId })
              options = loaded?.configOptions
            } else {
              throw new Error("Adapter cannot restore this conversation. Start a new session to continue.")
            }
          } else {
            const created = await agent.request<NewSessionResponse>(methods.agent.session.new, setup)
            sessionId = created.sessionId
            options = created.configOptions
            emit({ type: "native_session", nativeSessionId: sessionId })
          }
          const model = options?.find(option => option.category === "model")
          if (model?.type === "select" && model.options.some(option => "value" in option && option.value === req.modelId)) {
            await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: model.id, value: req.modelId })
          } else {
            // Legacy adapters also receive the model through their per-turn environment.
            await agent.request("session/set_model", { sessionId, modelId: req.modelId }).catch(() => {})
          }
          signal.throwIfAborted()
          streamingPrompt = true
          const result = await agent.request<PromptResponse>(methods.agent.session.prompt, {
            sessionId, prompt: [{ type: "text", text: req.prompt }],
          })
          if (result.stopReason !== "end_turn") throw new Error(`ACP stopped with ${result.stopReason}`)
          emit({ type: "complete", text: accumulatedText })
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
      clearTimeout(cancelTimer)
      cancelPermissions()
      child.stdin.end()
      child.kill("SIGTERM")
      const force = setTimeout(() => child.kill("SIGKILL"), 1000)
      await exited
      clearTimeout(force)
    }
  }

  private async runGatewayDirect(
    req: RunnerTurnRequest,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
  ): Promise<void> {
    const base = assertHttpUrl(stripTrailingSlashes(req.gatewayBaseUrl))
    const url = `${stripTrailingSlashes(base.toString())}/chat/completions`
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${req.gatewayApiKey}`,
      ...req.attribution,
    }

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

async function isCommandAvailable(cmd: string, pathEnv = process.env.PATH ?? ""): Promise<boolean> {
  if (!isValidHarnessCommand(cmd)) return false
  if (cmd.includes("/")) {
    try {
      await access(cmd, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
  const pathDirs = pathEnv.split(delimiter).filter(Boolean)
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
