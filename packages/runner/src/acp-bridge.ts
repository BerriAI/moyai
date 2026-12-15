import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { access, constants } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"
import { PROTOCOL_VERSION, AGENT_METHODS, CLIENT_METHODS, type AgentCapabilities, type McpServer } from "@agentclientprotocol/sdk"
import type { RunnerStreamEvent, RunnerTurnRequest } from "@moyai/shared"
import { withGitHubCredentials } from "./github-credentials.js"

const ALLOWED_HARNESS_COMMANDS = new Set([
  "claude-agent-acp",
  "claude-code-acp",
  "codex-acp",
  "hermes",
  "moyai-custom-acp",
])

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
    if (!/^\/api\/internal\/delegation\/[^/]+$/.test(parsed.pathname) || parsed.search || parsed.hash) {
      throw new Error("Invalid delegation MCP path")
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
  ): Promise<void> {
    const hasBinary = await isCommandAvailable(req.harness.command)
    if (hasBinary) {
      await this.runAcpStdio(req, workspaceDir, signal, emit)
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

    if (!ALLOWED_HARNESS_COMMANDS.has(req.harness.command)) {
      throw new Error(`Harness command '${req.harness.command}' is not in the certified allowlist`)
    }

    const args = [...req.harness.args]
    const child: ChildProcessWithoutNullStreams = spawn(req.harness.command, args, {
      cwd: workspaceDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })

    let stderrTail = ""
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000)
    })

    let rpcId = 1
    const pendingRpc = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (err: Error) => void }
    >()

    const sendRpc = (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed) {
        return Promise.reject(new Error(`ACP adapter '${req.harness.command}' is not running`))
      }
      const id = rpcId++
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
      child.stdin.write(payload)
      return new Promise((resolve, reject) => {
        pendingRpc.set(id, { resolve, reject })
      })
    }

    const sendResponse = (id: number | string, result: unknown) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
    }

    let accumulatedText = ""
    let streamingPrompt = false
    let activeNativeSessionId = req.nativeSessionId

    const onAbort = () => {
      if (activeNativeSessionId) {
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            method: AGENT_METHODS.session_cancel,
            params: { sessionId: activeNativeSessionId },
          }) + "\n",
        )
      }
      child.kill("SIGINT")
    }
    signal.addEventListener("abort", onAbort, { once: true })

    const rl = createInterface({ input: child.stdout })
    rl.on("line", async (line) => {
      if (!line.trim()) return
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }

      // Response to our RPC request
      if ("id" in msg && !("method" in msg)) {
        const entry = pendingRpc.get(Number(msg.id))
        if (!entry) return
        pendingRpc.delete(Number(msg.id))
        if ("error" in msg && msg.error) {
          const errObj = msg.error as { message?: string }
          entry.reject(new Error(errObj.message ?? "ACP RPC error"))
        } else {
          entry.resolve(msg.result)
        }
        return
      }

      // Incoming notification or request from agent
      const method = String(msg.method ?? "")
      const params = (msg.params ?? {}) as Record<string, unknown>

      if (method === CLIENT_METHODS.session_update) {
        if (!streamingPrompt) return
        const update = (params.update ?? params) as Record<string, unknown>
        const kind = String(update.sessionUpdate ?? update.type ?? "")
        if (kind === "agent_message_chunk" || kind === "text_delta") {
          const content = update.content as { text?: string } | undefined
          const text = content?.text ?? String(update.text ?? "")
          if (text) {
            accumulatedText += text
            emit({ type: "delta", text })
          }
        } else if (kind === "tool_call") {
          emit({
            type: "tool_call",
            callId: String(update.toolCallId ?? randomUUID()),
            name: String(update.title ?? update.name ?? "tool"),
            input: (update.rawInput as Record<string, unknown>) ?? {},
          })
        } else if (kind === "tool_call_update" && update.status === "completed") {
          emit({
            type: "tool_result",
            callId: String(update.toolCallId ?? ""),
            output: JSON.stringify(update.rawOutput ?? update.content ?? ""),
            isError: false,
          })
        }
      } else if (method === CLIENT_METHODS.session_request_permission && "id" in msg) {
        const approvalId = randomUUID()
        const toolCall = (params.toolCall ?? {}) as Record<string, unknown>
        const options = Array.isArray(params.options)
          ? (params.options as Array<{ optionId?: string; kind?: string }>)
          : []
        const allowOptionId =
          options.find((o) => o.kind === "allow_once")?.optionId ??
          options.find((o) => o.kind === "allow_always")?.optionId ??
          options[0]?.optionId ??
          "allow_once"
        emit({
          type: "approval_request",
          approvalId,
          toolName: String(toolCall.title ?? "permission"),
          summary: String(toolCall.kind ?? "Harness requested tool permission"),
          input: toolCall,
        })
        const decision = await new Promise<{ approved: boolean; reason?: string }>((resolve) => {
          this.pendingApprovals.set(approvalId, resolve)
        })
        sendResponse(msg.id as number | string, {
          outcome: decision.approved
            ? { outcome: "selected", optionId: allowOptionId }
            : { outcome: "cancelled" },
        })
      }
    })

    const exitPromise = new Promise<void>((resolve, reject) => {
      child.on("error", reject)
      child.on("exit", (code) => {
        for (const [, entry] of pendingRpc) {
          entry.reject(
            new Error(
              `ACP adapter '${req.harness.command}' exited (code ${code ?? "unknown"})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
            ),
          )
        }
        pendingRpc.clear()
        resolve()
      })
    })

    try {
      const initResult = (await sendRpc(AGENT_METHODS.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        // Leave fs/terminal delegation off so the harness uses its own native tools inside the sandbox
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "moyai-runner", version: "2.0.0" },
      })) as {
        agentCapabilities?: AgentCapabilities & { providers?: Record<string, unknown> }
        authMethods?: Array<{ id?: string }>
      }

      // Configure custom AI gateway routing via ACP providers/set for codex-acp v2+
      if (
        req.harness.command === "codex-acp" &&
        initResult?.agentCapabilities?.providers &&
        !isOpenAiDirect &&
        req.gatewayBaseUrl
      ) {
        await sendRpc("providers/set", {
          providerId: "openai",
          apiType: "openai",
          baseUrl: stripTrailingSlashes(req.gatewayBaseUrl),
          ...(req.gatewayApiKey
            ? { headers: { Authorization: `Bearer ${req.gatewayApiKey}` } }
            : {}),
        })
      } else {
        // Authenticate via API-key method when advertised by the ACP adapter (e.g. direct OpenAI)
        const apiKeyAuth = (initResult?.authMethods ?? []).find(
          (m) => m.id === "api-key" || m.id === "openai-api-key" || m.id === "codex-api-key",
        )
        if (apiKeyAuth?.id && req.gatewayApiKey) {
          await sendRpc(
            AGENT_METHODS.authenticate,
            apiKeyAuth.id === "api-key"
              ? { methodId: apiKeyAuth.id, _meta: { "api-key": { apiKey: req.gatewayApiKey } } }
              : { methodId: apiKeyAuth.id },
          )
        }
      }

      const sessionOptions = {
        cwd: workspaceDir,
        mcpServers: turnMcpServers(req, initResult?.agentCapabilities),
      }
      const canLoad = Boolean(initResult?.agentCapabilities?.loadSession)
      let loaded = false
      if (req.nativeSessionId && canLoad) {
        try {
          await sendRpc(AGENT_METHODS.session_load, {
            sessionId: req.nativeSessionId,
            ...sessionOptions,
          })
          activeNativeSessionId = req.nativeSessionId
          loaded = true
        } catch {
          loaded = false
        }
      }
      if (!loaded) {
        const created = (await sendRpc(AGENT_METHODS.session_new, sessionOptions)) as { sessionId: string }
        activeNativeSessionId = created.sessionId
        emit({ type: "native_session", nativeSessionId: activeNativeSessionId })
      }

      if (req.modelId && activeNativeSessionId) {
        try {
          await sendRpc("session/set_model", {
            sessionId: activeNativeSessionId,
            modelId: req.modelId,
          })
        } catch {
          // Adapter may not support session/set_model or may use env/default model
        }
      }

      streamingPrompt = true
      await sendRpc(AGENT_METHODS.session_prompt, {
        sessionId: activeNativeSessionId,
        prompt: [{ type: "text", text: req.prompt }],
      })

      emit({ type: "complete", text: accumulatedText })
    } finally {
      signal.removeEventListener("abort", onAbort)
      child.stdin.end()
      child.kill("SIGTERM")
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 500))])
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
