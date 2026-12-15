import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { access, constants } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"
import { context, SpanKind, SpanStatusCode, type Context, type Span } from "@opentelemetry/api"
import { PROTOCOL_VERSION, AGENT_METHODS, CLIENT_METHODS, type AgentCapabilities, type McpServer } from "@agentclientprotocol/sdk"
import type { RunnerStreamEvent, RunnerTurnRequest } from "@moyai/shared"
import { withGitHubCredentials } from "./github-credentials.js"
import { getRunnerTracer, injectRunnerTraceHeaders, withRunnerSpan } from "./telemetry.js"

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

function assertHttpUrl(raw: string): URL {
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
  const allowlist = process.env.MOYAI_ALLOWED_GATEWAY_HOSTS?.split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
  if (allowlist && allowlist.length > 0 && !allowlist.includes(host)) {
    throw new Error(`Gateway host '${parsed.hostname}' is not in MOYAI_ALLOWED_GATEWAY_HOSTS`)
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
  if (traceHeaders.traceparent) {
    headers.push({ name: "traceparent", value: traceHeaders.traceparent })
    if (traceHeaders.tracestate) {
      headers.push({ name: "tracestate", value: traceHeaders.tracestate })
    }
  }
  return [{
    type: "http",
    name: "litellm",
    url: new URL("mcp", base).href,
    headers,
  }]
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
    req: RunnerTurnRequest,
    workspaceDir: string,
    signal: AbortSignal,
    emit: (event: RunnerStreamEvent) => void,
  ): Promise<void> {
    return withRunnerSpan(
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
          MOYAI_SESSION_ID: req.sessionId,
          MOYAI_RUN_ID: req.runId,
          MOYAI_MODEL_ID: req.modelId,
          ...(effectiveTraceparent ? { TRACEPARENT: effectiveTraceparent } : {}),
          ...(effectiveTracestate ? { TRACESTATE: effectiveTracestate } : {}),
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
        let firstTokenRecorded = false
        let activeNativeSessionId = req.nativeSessionId
        let promptContext: Context = context.active()
        let promptSpan: Span | null = null
        const activeToolSpans = new Map<string, Span>()
        const activeApprovalSpans = new Map<string, Span>()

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
                if (!firstTokenRecorded) {
                  firstTokenRecorded = true
                  promptSpan?.addEvent("first_token")
                }
                accumulatedText += text
                emit({ type: "delta", text })
              }
            } else if (kind === "tool_call") {
              const callId = String(update.toolCallId ?? randomUUID())
              const name = String(update.title ?? update.name ?? "tool")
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
              activeToolSpans.set(callId, toolSpan)
              emit({
                type: "tool_call",
                callId,
                name,
                input: (update.rawInput as Record<string, unknown>) ?? {},
              })
            } else if (kind === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
              const callId = String(update.toolCallId ?? "")
              const isError = update.status === "failed"
              const toolSpan = activeToolSpans.get(callId)
              if (toolSpan) {
                activeToolSpans.delete(callId)
                toolSpan.setStatus({
                  code: isError ? SpanStatusCode.ERROR : SpanStatusCode.OK,
                })
                toolSpan.end()
              }
              emit({
                type: "tool_result",
                callId,
                output: JSON.stringify(update.rawOutput ?? update.content ?? ""),
                isError,
              })
            }
          } else if (method === CLIENT_METHODS.session_request_permission && "id" in msg) {
            const approvalId = randomUUID()
            const toolCall = (params.toolCall ?? {}) as Record<string, unknown>
            const toolName = String(toolCall.title ?? "permission")
            const options = Array.isArray(params.options)
              ? (params.options as Array<{ optionId?: string; kind?: string }>)
              : []
            const allowOptionId =
              options.find((o) => o.kind === "allow_once")?.optionId ??
              options.find((o) => o.kind === "allow_always")?.optionId ??
              options[0]?.optionId ??
              "allow_once"
            const approvalSpan = getRunnerTracer().startSpan(
              "moyai.runner.approval",
              {
                attributes: {
                  "moyai.session_id": req.sessionId,
                  "moyai.run_id": req.runId,
                  "moyai.approval_id": approvalId,
                  "moyai.tool.name": toolName,
                },
              },
              promptContext,
            )
            activeApprovalSpans.set(approvalId, approvalSpan)
            emit({
              type: "approval_request",
              approvalId,
              toolName,
              summary: String(toolCall.kind ?? "Harness requested tool permission"),
              input: toolCall,
            })
            const decision = await new Promise<{ approved: boolean; reason?: string }>((resolve) => {
              this.pendingApprovals.set(approvalId, resolve)
            })
            if (activeApprovalSpans.delete(approvalId)) {
              approvalSpan.setAttribute("moyai.approval.approved", decision.approved)
              approvalSpan.setStatus({ code: SpanStatusCode.OK })
              approvalSpan.end()
            }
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
          const initResult = (await withRunnerSpan(
            "moyai.runner.acp.initialize",
            { "moyai.harness_id": req.harness.id },
            () =>
              sendRpc(AGENT_METHODS.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                // Leave fs/terminal delegation off so the harness uses its own native tools inside the sandbox
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                clientInfo: { name: "moyai-runner", version: "2.0.0" },
              }),
          )) as {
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
            const providerHeaders: Record<string, string> = {
              ...(req.gatewayApiKey ? { Authorization: `Bearer ${req.gatewayApiKey}` } : {}),
              ...acpTraceHeaders,
            }
            await withRunnerSpan(
              "moyai.runner.acp.providers_set",
              { "moyai.harness_id": req.harness.id },
              () =>
                sendRpc("providers/set", {
                  providerId: "openai",
                  apiType: "openai",
                  baseUrl: stripTrailingSlashes(req.gatewayBaseUrl),
                  ...(Object.keys(providerHeaders).length > 0 ? { headers: providerHeaders } : {}),
                }),
            )
          } else {
            // Authenticate via API-key method when advertised by the ACP adapter (e.g. direct OpenAI)
            const apiKeyAuth = (initResult?.authMethods ?? []).find(
              (m) => m.id === "api-key" || m.id === "openai-api-key" || m.id === "codex-api-key",
            )
            if (apiKeyAuth?.id && req.gatewayApiKey) {
              await withRunnerSpan(
                "moyai.runner.acp.authenticate",
                { "moyai.harness_id": req.harness.id },
                () =>
                  sendRpc(
                    AGENT_METHODS.authenticate,
                    apiKeyAuth.id === "api-key"
                      ? { methodId: apiKeyAuth.id, _meta: { "api-key": { apiKey: req.gatewayApiKey } } }
                      : { methodId: apiKeyAuth.id },
                  ),
              )
            }
          }

          const sessionOptions = {
            cwd: workspaceDir,
            mcpServers: gatewayMcpServers(req, initResult?.agentCapabilities, acpTraceHeaders),
          }
          const canLoad = Boolean(initResult?.agentCapabilities?.loadSession)
          let loaded = false
          if (req.nativeSessionId && canLoad) {
            try {
              await withRunnerSpan(
                "moyai.runner.acp.session_load",
                { "moyai.harness_id": req.harness.id, "moyai.native_session_id": req.nativeSessionId },
                () =>
                  sendRpc(AGENT_METHODS.session_load, {
                    sessionId: req.nativeSessionId,
                    ...sessionOptions,
                  }),
              )
              activeNativeSessionId = req.nativeSessionId
              loaded = true
            } catch {
              loaded = false
            }
          }
          if (!loaded) {
            const created = (await withRunnerSpan(
              "moyai.runner.acp.session_new",
              { "moyai.harness_id": req.harness.id },
              () => sendRpc(AGENT_METHODS.session_new, sessionOptions),
            )) as { sessionId: string }
            activeNativeSessionId = created.sessionId
            emit({ type: "native_session", nativeSessionId: activeNativeSessionId })
          }

          if (req.modelId && activeNativeSessionId) {
            try {
              await withRunnerSpan(
                "moyai.runner.acp.session_set_model",
                { "moyai.harness_id": req.harness.id, "moyai.model_id": req.modelId },
                () =>
                  sendRpc("session/set_model", {
                    sessionId: activeNativeSessionId,
                    modelId: req.modelId,
                  }),
              )
            } catch {
              // Adapter may not support session/set_model or may use env/default model
            }
          }

          await withRunnerSpan(
            "moyai.runner.acp.prompt",
            {
              "moyai.session_id": req.sessionId,
              "moyai.run_id": req.runId,
              "moyai.harness_id": req.harness.id,
              "moyai.model_id": req.modelId,
            },
            async (span) => {
              promptSpan = span
              promptContext = context.active()
              streamingPrompt = true
              await sendRpc(AGENT_METHODS.session_prompt, {
                sessionId: activeNativeSessionId,
                prompt: [{ type: "text", text: req.prompt }],
              })
            },
          )

          emit({ type: "complete", text: accumulatedText })
        } finally {
          for (const [, toolSpan] of activeToolSpans) {
            toolSpan.end()
          }
          activeToolSpans.clear()
          for (const [approvalId, approvalSpan] of activeApprovalSpans) {
            this.pendingApprovals.delete(approvalId)
            approvalSpan.setStatus({ code: SpanStatusCode.ERROR, message: "Turn ended while approval pending" })
            approvalSpan.end()
          }
          activeApprovalSpans.clear()
          signal.removeEventListener("abort", onAbort)
          child.stdin.end()
          child.kill("SIGTERM")
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 500))])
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

    const headers = injectRunnerTraceHeaders({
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
