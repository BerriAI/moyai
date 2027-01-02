import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { pathToFileURL } from "node:url"
import { after, before, describe, it, test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { install } from "@sinonjs/fake-timers"
import { strToU8, zipSync } from "fflate"
import type { ToolCallUpdate } from "@agentclientprotocol/sdk/unstable"
import { context, SpanStatusCode, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Agent, setGlobalDispatcher } from "undici"
import { RunnerStreamEventSchema, THOUGHT_STREAM_LIMITS, TOOL_ACTIVITY_LIMITS, DEFAULT_HARNESSES, NATIVE_DEFAULT_MODEL, RunnerTurnRequestSchema, RUNNER_SCOPED_TURN_CONTENT_TYPE, RUNNER_TURN_SCOPE_HEADER, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge, normalizePlanEntries, normalizeToolActivity, ToolActivityOutput } from "./acp-bridge.js"
import { AcpRelaySession } from "./acp-relay.js"
import { BACKGROUND_WAIT_INSTRUCTIONS, registerBackgroundWait } from "./background-wait.js"
import { Computer } from "./computer/computer.js"
import { Display } from "./computer/display.js"
import { computerMcp } from "./computer/mcp.js"
import { MOYAI_DOCS_URL, MOYAI_PRODUCT_PROMPT, moyaiDeploymentBlurb } from "./product-prompt.js"
import { GitHubCredentialLease } from "./github-credentials.js"
import { registerImages } from "./images.js"
import { createRunnerApp } from "./index.js"
import { withRedactedSecrets } from "./telemetry.js"
import { createWorkspaceBundle } from "./workspace.js"

// Node 22's bundled undici (6.x) can kill this process after every test passes: an idle
// keep-alive parser may be garbage collected before its timer fires, and its onParserTimeout
// destructures parser.deref() without checking for undefined. The npm undici Agent (7.x)
// guards that deref, and node's global fetch adopts it through the shared
// Symbol.for("undici.globalDispatcher.1") registry.
setGlobalDispatcher(new Agent())

const adapter = `#!${process.execPath}
const fs = require("node:fs")
const { execFileSync, spawn } = require("node:child_process")
const { basename, join } = require("node:path")
const { createInterface } = require("node:readline")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
let slackFiles
let delegation
let wait
let clientCapabilities
if (fs.existsSync(join(process.cwd(), "slow-exit"))) {
  const hold = setInterval(() => {}, 1000)
  process.on("SIGTERM", () => setTimeout(() => { clearInterval(hold); process.exit() }, 200))
}
let active
let mcp, mcpId
let approval
let approvalSession
let expiredEditPrompt
let codexModels = []
let codexProvider
let geminiAuthenticated = false
let claudeGateway
let openCodeRejected = false
let openCodeMisses = Number(process.env.ACP_TEST_OPENCODE_MISSES ?? 0)
const postMcp = (url, method, ms) => fetch(url, {
  method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }), signal: AbortSignal.timeout(ms),
}).then(async response => { await response.text(); return response.status }, error => error.name)
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params, result } = JSON.parse(line)
  // Measured on OpenCode 2.6.6: it holds session/new, session/resume and session/load until every
  // MCP server passed over ACP has connected, 30 s for one that never answers. It connects the
  // servers in its own config in the background and takes a prompt without waiting for them.
  if (basename(process.argv[1]) === "opencode" && ["session/new", "session/resume", "session/load"].includes(method)) {
    await Promise.all((params.mcpServers ?? []).filter(server => server.type === "http").map(server => postMcp(server.url, "initialize", 30_000)))
    const configured = process.env.ACP_TEST_OPENCODE_MCP === "1" ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp?.servers ?? {} : {}
    for (const [name, server] of Object.entries(configured)) {
      void postMcp(server.url, "initialize", 30_000)
        .then(() => fetch(server.url, { headers: { accept: "text/event-stream" }, signal: AbortSignal.timeout(30_000) }).then(response => response.text()))
        .then(() => postMcp(server.url, "tools/list", 30_000))
        .then(listed => fs.appendFileSync(process.env.ACP_TEST_LOG, JSON.stringify({ method: "opencode/mcp", name, listed }) + "\\n"))
    }
  }
  if (id === "approve" || id === "expired-edit") {
    fs.appendFileSync(process.env.ACP_TEST_LOG, JSON.stringify({ pid: process.pid, method: "permission/answer", outcome: result?.outcome }) + "\\n")
    if (id === "expired-edit" && expiredEditPrompt !== undefined) {
      send({ id: expiredEditPrompt, result: { stopReason: "end_turn" } })
      expiredEditPrompt = undefined
    }
    if (id === "approve" && result?.outcome?.outcome === "selected") send({ id: approval, result: { stopReason: "end_turn" } })
    return
  }
  if (id === "approve-first") {
    fs.appendFileSync(process.env.ACP_TEST_LOG, JSON.stringify({ method: "permission_result", result }) + "\\n")
    if (result?.outcome?.outcome !== "selected") return send({ id: approval, result: { stopReason: "end_turn" } })
    send({ id: "approve", method: "session/request_permission", params: {
      sessionId: approvalSession, toolCall: { toolCallId: "tool-2", title: "second" },
      options: [{ optionId: "yes", name: "Approve", kind: "allow_once" }],
    } })
    return
  }
  // Every Claude turn sets its permission mode; a separate log keeps it out of the lifecycle assertions.
  if (method === "session/set_mode" || method === "session/prompt") {
    fs.appendFileSync(process.env.ACP_TEST_LOG + ".modes", JSON.stringify([params.sessionId, params.modeId ?? "prompt"]) + "\\n")
  }
  if (method === "session/set_mode") {
    if (fs.existsSync(join(process.cwd(), "reject-mode"))) return send({ id, error: { code: -32602, message: "Mode not available" } })
    return send({ id, result: {} })
  }
  fs.appendFileSync(process.env.ACP_TEST_LOG, JSON.stringify({
    pid: process.pid, command: basename(process.argv[1]), method, nativeId: params?.sessionId, processCwd: process.cwd(), setupCwd: params?.cwd,
    gatewayAuthCapability: params?.clientCapabilities?.auth?._meta?.gateway,
    claudeGatewayRequest: method === "authenticate" && params?.methodId === "gateway" ? params._meta?.gateway : undefined,
    model: params?.value ?? params?.modelId, customBase: process.env.CUSTOM_BASE_URL, openAiBase: process.env.OPENAI_BASE_URL,
    managedDir: process.env.HERMES_MANAGED_DIR, openCodeConfig: process.env.OPENCODE_CONFIG_CONTENT,
    piAgentDir: process.env.PI_CODING_AGENT_DIR,
    piConfig: process.env.PI_CODING_AGENT_DIR && method === "session/new" ? Object.fromEntries(["models.json", "settings.json", "mcp.json"]
      .map(name => [name, JSON.parse(fs.readFileSync(join(process.env.PI_CODING_AGENT_DIR, name), "utf8"))])) : undefined,
    piKey: process.env.MOYAI_PI_API_KEY, piOffline: process.env.PI_OFFLINE,
    copilotProvider: process.env.COPILOT_PROVIDER_BASE_URL && {
      base: process.env.COPILOT_PROVIDER_BASE_URL, token: process.env.COPILOT_PROVIDER_BEARER_TOKEN,
      model: process.env.COPILOT_MODEL, autoUpdate: process.env.COPILOT_AUTO_UPDATE, args: process.argv.slice(2),
    },
    providerKeys: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "CODEX_API_KEY",
      "OPENROUTER_API_KEY", "HF_TOKEN"].filter(name => process.env[name] !== undefined),
    nativeConfiguration: process.env.ACP_TEST_NATIVE_AUTH === "1" ? Object.fromEntries([
      "HOME", "CODEX_PATH", "CLAUDE_CODE_EXECUTABLE", "CODEX_CONFIG", "OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL",
      "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL", "GEMINI_API_KEY", "CODEX_API_KEY",
      "COPILOT_PROVIDER_BASE_URL", "COPILOT_PROVIDER_BEARER_TOKEN", "COPILOT_MODEL",
    ].map(name => [name, process.env[name]])) : undefined,
    systemPrompt: params?.systemPrompt, mcpNames: params?.mcpServers?.map(server => server.name), mcpToolTimeout: process.env.MCP_TOOL_TIMEOUT,
    mcpStartupWait: process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, turnContext: params?._meta?.moyai, nodeEnv: process.env.NODE_ENV,
    claudeEffort: process.env.CLAUDE_CODE_EFFORT_LEVEL, claudeAutoMemoryDisabled: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY,
    codexLimits: basename(process.argv[1]) === "codex-acp" && method === "initialize"
      ? (({ model_context_window, model_auto_compact_token_limit }) =>
          ({ model_context_window, model_auto_compact_token_limit }))(JSON.parse(process.env.CODEX_CONFIG || "{}"))
      : undefined,
    envSession: process.env.MOYAI_SESSION_ID, envRun: process.env.MOYAI_RUN_ID, envTrace: process.env.TRACEPARENT,
    hasGitCredentials: fs.existsSync(process.env.MOYAI_GITHUB_CREDENTIAL_FILE || ""),
    hasPersonalSecret: Boolean(process.env.MOYAI_SECRET_EXAMPLE),
    usesGatewayRelay: process.env.OPENAI_API_KEY === "<RUNNER_RELAY>",
  }) + "\\n")
  const reply = result => send({ id, result })
  if (method === "initialize") {
    clientCapabilities = params.clientCapabilities
    if (basename(process.argv[1]) === process.env.ACP_TEST_BLOCK_INITIALIZE) {
      const gate = join(process.cwd(), "initialize-ready")
      while (!fs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (basename(process.argv[1]) === "hermes" && process.env.ACP_TEST_HERMES_INIT_BARRIER) {
      const response = await fetch(process.env.ACP_TEST_HERMES_INIT_BARRIER)
      await response.arrayBuffer()
    }
    const flag = join(process.cwd(), "fault")
    const fault = fs.existsSync(flag) && fs.readFileSync(flag, "utf8")
    if (fault) {
      fs.unlinkSync(flag)
      if (fault === "crash") process.exit(1)
      return
    }
    const attach = fs.existsSync(join(process.cwd(), "attach-mcp"))
    const authMethods = process.env.ACP_TEST_CLAUDE_GATEWAY === "1" && clientCapabilities?.auth?._meta?.gateway
      ? [{ id: "gateway", name: "Custom model gateway", _meta: { gateway: { protocol: "anthropic" } } }]
      : process.env.ACP_TEST_NATIVE_AUTH === "1"
      ? ["gemini-api-key", "api-key", "openai-api-key", "codex-api-key"].map(id => ({ id, name: id }))
      : process.env.ACP_TEST_GEMINI === "1" ? [{ id: "gemini-api-key", name: "Gemini API key" }] : undefined
    reply({ protocolVersion: 1, authMethods, ...(attach && { _meta: { moyaiPreparedMcp: true } }), agentCapabilities: {
      sessionCapabilities: {
        ...(process.env.ACP_TEST_LOAD_ONLY === "1" ? {} : { resume: {} }),
        ...(process.env.ACP_TEST_NO_SYSTEM_PROMPT === "1" ? {} : { systemPrompt: {} }),
      },
      ...(process.env.ACP_TEST_LOAD_ONLY === "1" ? { loadSession: true } : {}),
      // The real pi-acp cannot take ACP mcpServers; Pi reads them from its generated mcp.json.
      mcpCapabilities: { http: basename(process.argv[1]) !== "pi-acp" },
      ...(process.env.ACP_TEST_PROVIDERS === "1" ? { providers: {} } : {}),
    } })
  } else if (method === "authenticate" && process.env.ACP_TEST_CLAUDE_GATEWAY === "1") {
    if (process.env.ACP_TEST_CLAUDE_GATEWAY_REJECT === "1") return send({ id, error: { code: -32602, message: "Gateway route rejected" } })
    const provider = await import(process.env.ACP_TEST_CLAUDE_PROVIDERS)
    claudeGateway = provider.gatewayRequestToProviderConfig(provider.validatedGatewayAuthRequest(params))
    reply({})
  } else if (method === "authenticate" && process.env.ACP_TEST_GEMINI === "1") {
    geminiAuthenticated = params.methodId === "gemini-api-key" && Boolean(process.env.GEMINI_API_KEY)
    reply({})
  } else if (method === "providers/set") {
    codexProvider = params
    const models = await fetch(params.baseUrl + "/models", { headers: params.headers })
    if (!models.ok && models.status !== 403) {
      send({ id, error: { code: -32603, message: "Model catalog unavailable" } })
      return
    }
    if (models.ok) {
      const catalog = await models.json()
      if (process.env.ACP_TEST_CODEX_CATALOG === "1") {
        const revision = params._meta?.jetbrains?.air?.modelList?.revision
        const config = JSON.parse(process.env.CODEX_CONFIG || "{}")
        if (revision > 0 && config.model_catalog_json && catalog.x_air?.v === 1) {
          codexModels = catalog.data.filter(model => model.x_air?.v === 1 && model.x_air.key === model.id).map(model => model.id)
        }
      }
    }
    reply({})
  } else if (method === "session/new") {
    if (process.env.ACP_TEST_CLAUDE_GATEWAY === "1" && process.env.ACP_TEST_NATIVE_AUTH !== "1") {
      if (!claudeGateway) return send({ id, error: { code: -32602, message: "No gateway route configured" } })
      const provider = await import(process.env.ACP_TEST_CLAUDE_PROVIDERS)
      const path = join(params.cwd, ".claude", "settings.json")
      const settings = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {}
      const route = provider.providerRouteSettings(provider.createEnvForProvider(claudeGateway), claudeGateway)
      fs.appendFileSync(process.env.ACP_TEST_LOG, JSON.stringify({ method: "claude/route", settings: provider.routedSettings(settings, route) }) + "\\n")
    }
    if (process.env.ACP_TEST_REQUIRE_AUTH === "1") {
      send({ id, error: { code: -32000, message: "Authentication required" } })
      return
    }
    if (process.env.ACP_TEST_GEMINI === "1" && !geminiAuthenticated) {
      send({ id, error: { code: -32000, message: "Authentication required" } })
      return
    }
    mcp = params.mcpServers.find(server => server.name === "litellm")?.url
    if (mcp && fs.existsSync(join(process.cwd(), "reject-gateway-mcp"))) {
      const response = await fetch(mcp, { method: "POST", body: JSON.stringify({ method: "initialize" }) })
      await response.arrayBuffer()
      if (!response.ok) mcp = undefined
    }
    slackFiles = params.mcpServers.find(server => server.name === "slack_files")?.url
    delegation = params.mcpServers.find(server => server.name === "moyai")?.url
    wait = params.mcpServers.find(server => server.name === "wait")
    const report = basename(process.argv[1]) === "hermes" && process.env.ACP_TEST_HERMES_MODEL
    let configOptions = process.env.MOCK_CONFIG_OPTIONS === "1"
      ? [{ id: "model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }]
      : undefined
    if (basename(process.argv[1]) === "opencode" && process.env.OPENCODE_CONFIG_CONTENT) {
      const currentValue = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).model
      // Before OpenCode loads the config it lists built-in models, which can include the bare model ID.
      const listed = process.env.ACP_TEST_OPENCODE_MISSES ? currentValue.replace("moyai/", "") : currentValue
      configOptions = [{ id: "model", category: "model", type: "select", currentValue: listed, options: [{ value: listed, name: listed }] }]
    }
    if (basename(process.argv[1]) === "pi-acp" && process.env.PI_CODING_AGENT_DIR) {
      const settings = JSON.parse(fs.readFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8"))
      const currentValue = settings.defaultProvider + "/" + settings.defaultModel
      configOptions = [{ id: "model", category: "model", type: "select", currentValue, options: [{ value: currentValue, name: currentValue }] }]
    }
    if (report) {
      const file = join(process.env.HERMES_MANAGED_DIR || process.cwd(), "config.yaml")
      const seed = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).model
      const provider = report.startsWith("route mismatch") ? "custom:stale" : seed?.provider || "custom"
      const model = report === "model mismatch" ? "anthropic/claude-sonnet-4-6" : "anthropic/claude-fable-5"
      const currentValue = provider + ":" + model
      configOptions = [{ id: "model", category: "model", type: "select", currentValue, options: [{ value: currentValue, name: currentValue }] }]
    }
    reply({ sessionId: "native-" + process.pid, ...(configOptions ? { configOptions } : {}) })
  } else if (method === "_moyai/attach_prepared_mcp") {
    const mode = fs.readFileSync(join(process.cwd(), "attach-mcp"), "utf8")
    if (fs.existsSync(join(process.cwd(), "reject-gateway-mcp"))) {
      const gateway = params.mcpServers.find(server => server.name === "litellm")
      const response = await fetch(gateway.url, { method: "POST", body: JSON.stringify({ method: "initialize" }) })
      await response.arrayBuffer()
      if (!response.ok) {
        send({ id, error: { code: -32603, message: "Could not attach the authorized MCP servers" } })
        return
      }
    }
    if (mode === "refuse") { reply({ attached: false }); return }
    if (mode === "refuse-delegation" && params.mcpServers.some(server => server.name === "moyai")) {
      reply({ attached: false })
      return
    }
    const server = params.mcpServers.find(server => server.name === "slack")
    if (params.sessionId !== "native-" + process.pid || !server) process.exit(1)
    mcp = server.url
    slackFiles = params.mcpServers.find(server => server.name === "slack_files")?.url
    delegation = params.mcpServers.find(server => server.name === "moyai")?.url
    if (mode === "gated-cleanup") {
      const response = await fetch(mcp, { method: "POST", body: JSON.stringify({ method: "initialize" }) })
      await response.arrayBuffer()
    }
    if (mode === "gated" || mode === "gated-refuse" || mode === "gated-cleanup") {
      while (!fs.existsSync(join(process.cwd(), "release-attach"))) await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (mode === "gated-refuse") { reply({ attached: false }); return }
    reply({ attached: true, servers: mode === "partial" ? [] : params.mcpServers.map(server => server.name) })
  } else if (method === "session/resume" || method === "session/load") {
    if (method === "session/resume" && params.cwd !== process.cwd() &&
        fs.existsSync(join(process.cwd(), "reject-rebound-resume"))) {
      send({ id, error: { code: -32603, message: "Cannot resume in a different checkout" } })
      return
    }
    if (params?.sessionId === "missing-native") {
      send({ id, error: { code: -32002, message: "Resource not found" } })
      return
    }
    const sessionDirectory = process.env.ACP_TEST_SESSION_DIRECTORY
    if (method === "session/resume" && sessionDirectory && params.cwd !== sessionDirectory) {
      send({ id, error: { code: -32602, message: "Invalid params: session " + params.sessionId + " does not belong to cwd: " + params.cwd,
        data: { sessionId: params.sessionId, cwd: params.cwd, directory: sessionDirectory } } })
      return
    }
    mcp = params.mcpServers?.find(server => ["litellm", "slack"].includes(server.name))?.url
    const configOptions = process.env.MOCK_CONFIG_OPTIONS === "1"
      ? [{ id: "model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }]
      : undefined
    reply({ ...(configOptions ? { configOptions } : {}) })
  } else if (method === "_providers/models") {
    const gatewayStatus = await fetch(process.env.OPENAI_BASE_URL + "/models").then(response => response.status)
    if (gatewayStatus !== 403 || process.env.GH_TOKEN || fs.existsSync(process.env.MOYAI_GITHUB_CREDENTIAL_FILE)) process.exit(1)
    reply({ knownModels: [], knownCandidates: [] })
  } else if (method === "session/set_config_option") {
    if (basename(process.argv[1]) === "opencode" && openCodeMisses-- > 0) {
      // Alternate between rejecting the model and accepting the request while still on the old one.
      openCodeRejected = !openCodeRejected
      if (openCodeRejected) send({ id, error: { code: -32602, message: "Invalid params: model not found: " + params.value } })
      else reply({ configOptions: [{ id: "model", category: "model", type: "select", currentValue: "built-in", options: [] }] })
      return
    }
    if (process.env.ACP_TEST_CODEX_CATALOG === "1" && !codexModels.includes(params.value)) {
      send({ id, error: { code: -32602, message: "Model is not in the catalog" } })
      return
    }
    reply({ configOptions: [{ id: "model", category: "model", type: "select", currentValue: params.value,
      options: [{ value: params.value, name: params.value }] }] })
  } else if (method === "session/set_model") {
    if (process.env.ACP_TEST_CODEX_CATALOG === "1" && basename(process.argv[1]) === "codex-acp") {
      send({ id, error: { code: -32603, message: "Internal error" } })
      return
    }
    if (basename(process.argv[1]) === "hermes" && (fs.existsSync(join(process.cwd(), "reject-hermes-model")) ||
      (process.env.ACP_TEST_HERMES_MODEL === "route mismatch retry" && process.env.HERMES_MANAGED_DIR))) {
      send({ id, error: { code: -32602, message: "Hermes rejected model selection" } })
      return
    }
    reply({})
  } else if (method === "moyai/health") {
    const flag = join(process.cwd(), "hang-when-probed")
    if (fs.existsSync(flag)) { fs.unlinkSync(flag); return }
    send({ id, error: { code: -32601, message: "Method not found" } })
  } else if (method === "session/prompt") {
    let text = params.prompt[0].text
    const toolProbe = join(process.cwd(), "list-attached-tools")
    if (fs.existsSync(toolProbe)) {
      const withDelegation = fs.readFileSync(toolProbe, "utf8") === "slack-and-delegation"
      if (!slackFiles) process.exit(1)
      if (fs.existsSync(join(process.cwd(), "reject-gateway-mcp")) && mcp) process.exit(1)
      const response = await fetch(slackFiles, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
      const { result } = await response.json()
      text = result.tools.map(tool => tool.name).sort().join(",")
      if (withDelegation) {
        const response = await fetch(delegation, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        })
        const { result } = await response.json()
        text += "," + result.tools.map(tool => tool.name).join(",")
      }
    }
    if (text === "check Slack tools") {
      const call = (url, method, id) => fetch(url, {
        method: "POST", headers: { "content-type": "application/json", ...(id && { "mcp-session-id": id }) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
      })
      const started = await call(mcp, "initialize")
      const tools = await call(mcp, "tools/list", started.headers.get("mcp-session-id"))
      const denied = await call(new URL("computer", mcp), "initialize")
      text = JSON.stringify({ tools: await tools.json(), denied: denied.status })
    }
    if (text.endsWith("stop before recovery completes")) {
      reply({ stopReason: "max_tokens" })
      return
    }
    const resumeAfterExpiry = text.endsWith("resume-after-expiry")
    if (text === "expired-edit-approval" || resumeAfterExpiry) {
      const update = toolCallId => send({ method: "session/update", params: {
        sessionId: params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, status: "failed" },
      } })
      // A turn-scoped process can be disposed as soon as it replies to session/prompt.
      // Record the permission answer first, except when testing independent resumption.
      if (!resumeAfterExpiry) expiredEditPrompt = id
      send({ id: "expired-edit", method: "session/request_permission", params: {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "edit-approval-1", title: "Approve edit: notes.txt", kind: "edit", status: "pending" },
        options: [{ optionId: "allow_once", name: "Allow edit", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }],
      } })
      update("unrelated-tool")
      update("edit-approval-1")
      if (!resumeAfterExpiry) return
      const response = await fetch(process.env.CUSTOM_BASE_URL + "/chat/completions", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      })
      if (!response.ok) return send({ id, error: { code: -32603, message: "Gateway request failed" } })
      await response.text()
      return reply({ stopReason: "end_turn" })
    }
    if (text === "approve-twice") {
      approval = id
      approvalSession = params.sessionId
      send({ id: "approve-first", method: "session/request_permission", params: {
        sessionId: params.sessionId, toolCall: { toolCallId: "tool-1", title: "first" },
        options: [{ optionId: "yes", name: "Approve", kind: "allow_once" },
          { optionId: "forever", name: "Always", kind: "allow_always" }],
      } })
      return
    }
    if (text.startsWith("approve-shell:")) {
      approval = id
      const command = text.slice("approve-shell:".length)
      if (command) send({ method: "session/update", params: {
        sessionId: params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "shell",
          title: "Running command", kind: "execute", status: "pending", rawInput: { command } },
      } })
      send({ id: "approve", method: "session/request_permission", params: {
        sessionId: params.sessionId, toolCall: { toolCallId: "shell", kind: "execute", status: "pending", rawInput: null },
        options: [{ optionId: "yes", name: "Approve", kind: "allow_once" }],
      } })
      return
    }
    if (text.startsWith("approve:")) {
      approval = id
      send({ id: "approve", method: "session/request_permission", params: {
        sessionId: params.sessionId, toolCall: { toolCallId: "tool", title: text.slice(8) },
        options: [{ optionId: "yes", name: "Approve", kind: "allow_once" },
          ...(text === "approve:no-reject" ? [] : [{ optionId: "no", name: "Deny", kind: "reject_once" }])],
      } })
      return
    }
    if (text === "permission-denial") {
      const toolName = "mcp__moyai__open_pull_request"
      const toolCallId = "denied-pr"
      const decisionReason = "Deception or Mistreatment of Humans " + process.env.ACP_TEST_SECRET + " " + "é".repeat(8192)
      const update = value => send({ method: "session/update", params: { sessionId: params.sessionId, update: { toolCallId, ...value } } })
      update({ sessionUpdate: "tool_call", name: toolName, title: toolName, kind: "other", status: "pending", rawInput: { path: "repositories/BerriAI/moyai" }, _meta: { claudeCode: { toolName } } })
      update({
        sessionUpdate: "tool_call_update", status: "failed",
        content: [{ type: "content", content: { type: "text", text: "Permission denied: " + decisionReason } }],
        _meta: { claudeCode: { toolResponse: { decisionReasonType: "classifier", decisionReason, message: "The auto-mode classifier blocked this tool call." } } },
      })
      update({
        sessionUpdate: "tool_call_update", status: "failed",
        content: [{ type: "content", content: { type: "text", text: "The auto-mode classifier blocked this tool call." } }],
        _meta: { claudeCode: { nonExecutionKind: "automode-blocked" } },
      })
    }
    if (text === "permission-refusal") {
      const update = value => send({ method: "session/update", params: { sessionId: params.sessionId, update: value } })
      update({ sessionUpdate: "tool_call", toolCallId: "refused-pr", name: "mcp__moyai__open_pull_request", title: "mcp__moyai__open_pull_request", kind: "other", status: "pending", rawInput: { path: "repositories/BerriAI/moyai" } })
      update({
        sessionUpdate: "tool_call_update", toolCallId: "refused-pr", status: "failed",
        content: [{ type: "content", content: { type: "text", text: "The auto-mode classifier blocked this tool call." } }],
        _meta: { claudeCode: { nonExecutionKind: "automode-blocked" } },
      })
      update({ sessionUpdate: "tool_call", toolCallId: "failed-command", name: "Bash", title: "Bash", kind: "execute", status: "pending" })
      update({ sessionUpdate: "tool_call_update", toolCallId: "failed-command",
        _meta: { terminal_output_delta: { terminal_id: "failed-command", data: "Earlier command output" } },
      })
      update({
        sessionUpdate: "tool_call_update", toolCallId: "failed-command", status: "failed",
        content: [{ type: "content", content: { type: "text", text: "Permission denied: opening file" } }],
        _meta: { claudeCode: { toolResponse: { exitCode: 1 } } },
      })
    }
    if (text === "pull-request-results") {
      const name = "mcp__moyai__open_pull_request"
      for (const [callId, status, text] of [
        ["prepare-rejection", "failed", "Create a feature branch and commit your changes before opening a pull request."],
        ["push-conflict", "failed", "The checkout changed. Refresh the Git status and try again. " + process.env.ACP_TEST_SECRET],
        ["published", "completed", "https://github.com/example/project/pull/42"],
      ]) {
        const update = value => send({ method: "session/update", params: { sessionId: params.sessionId, update: { toolCallId: callId, ...value } } })
        const fence = String.fromCharCode(96).repeat(3)
        update({ sessionUpdate: "tool_call", title: "moyai: open_pull_request", kind: "other", status: "pending" })
        update({ sessionUpdate: "tool_call_update", status, _meta: { claudeCode: { toolName: name } },
          content: [{ type: "content", content: { type: "text", text: status === "failed" ? [fence, text, fence].join("\\n") : text } }] })
      }
    }
    if (text === "tool-span-outcomes") {
      for (const [i, { name, start, progress, terminal }] of JSON.parse(process.env.ACP_TEST_TOOL_OUTCOMES).entries()) {
        const toolCallId = "outcome-" + i
        const update = value => send({ method: "session/update", params: { sessionId: params.sessionId, update: { toolCallId, ...value } } })
        update({ sessionUpdate: "tool_call", name, title: name, kind: progress ? "execute" : "other", status: "pending", ...start })
        for (const rawOutput of (Array.isArray(progress) ? progress : progress ? [progress] : [])) {
          update({ sessionUpdate: "tool_call_update", status: "in_progress", rawOutput })
        }
        update({ sessionUpdate: "tool_call_update", status: "failed", ...terminal })
      }
    }
    if (text === "request-attribution") {
      const command = basename(process.argv[1])
      const claude = command === "claude-code-acp"
      const base = claude ? process.env.ANTHROPIC_BASE_URL : command === "hermes" ? process.env.CUSTOM_BASE_URL :
        command === "codex-acp" ? codexProvider.baseUrl : process.env.OPENAI_BASE_URL
      const route = claude ? "/v1/messages" : command === "codex-acp" ? "/responses" : "/chat/completions"
      const response = await fetch(base + route, {
        method: "POST",
        headers: { "content-type": "application/json", "x-litellm-tags": "adapter-tag", "user-agent": command },
        body: "{}",
      })
      if (!response.ok) {
        send({ id, error: { code: -32603, message: "Gateway request failed" } })
        return
      }
      await response.text()
    }
    if (text === "native Gemini request") {
      const response = await fetch(process.env.GOOGLE_GEMINI_BASE_URL + "/v1beta/models/native-model:streamGenerateContent?alt=sse", {
        method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "ping" }] }] }),
      })
      if (!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
        send({ id, error: { code: -32603, message: "Native Gemini request failed" } })
        return
      }
      await response.text()
    }
    if (text === "gateway-error") {
      const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL, messages: [{ role: "user", content: "hi" }] }),
      })
      await res.text()
      const sec = process.env.ACP_TEST_SECRET || ""
      // Emit a secret crossing the 8 KiB tail boundary plus an inline secret at the end.
      const padAfterBoundary = "x".repeat(Math.max(0, 8192 - Math.floor(sec.length / 2)))
      process.stderr.write("lead" + sec + padAfterBoundary + " adapter diagnostic secret=" + sec + " status=" + res.status + "\\n")
      send({ id, error: { code: -32603, message: "Internal error" } })
      return
    }
    if (text.startsWith("artifact-outcome:")) {
      const update = value => send({ method: "session/update", params: { sessionId: params.sessionId, update: value } })
      const name = text.slice("artifact-outcome:".length)
      const toolCallId = "share-artifact"
      update({ sessionUpdate: "tool_call", toolCallId, name: "mcp__litellm__" + name, title: name, kind: "other", status: "pending" })
      const response = await fetch(mcp, {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }),
      })
      const body = await response.text()
      const message = response.headers.get("content-type")?.startsWith("text/event-stream")
        ? body.split("\\n").find(line => line.startsWith("data: ")).slice(6) : body
      const { result } = JSON.parse(message)
      update({ sessionUpdate: "tool_call_update", toolCallId, status: result.isError ? "failed" : "completed", rawOutput: { result } })
      text = JSON.stringify(result)
    }
    if (text === "proxy") {
      const request = (method, sessionId) => fetch(mcp, {
        method: "POST",
        headers: { "content-type": "application/json", ...(sessionId && { "mcp-session-id": sessionId }) },
        body: JSON.stringify({ jsonrpc: "2.0", method }),
      })
      if (!mcpId) {
        const initialized = await request("initialize")
        mcpId = initialized.headers.get("mcp-session-id")
        await initialized.text()
        await (await request("notifications/initialized", mcpId)).text()
      }
      const tools = await request("tools/list", mcpId)
      const model = await fetch(process.env.OPENAI_BASE_URL + "/models")
      const git = fs.readFileSync(process.env.MOYAI_GITHUB_CREDENTIAL_FILE, "utf8")
      const credential = execFileSync("git", ["credential", "fill"], {
        input: "protocol=https\\nhost=github.com\\npath=sample/repo.git\\n\\n", encoding: "utf8",
      })
      text = JSON.stringify({ mcp, gateway: process.env.OPENAI_BASE_URL, tools: await tools.text(),
        model: await model.text(), git: JSON.parse(git).token, gitFile: process.env.MOYAI_GITHUB_CREDENTIAL_FILE,
        credential,
        childEnv: process.env.GH_TOKEN ?? null })
    }
    if (text === "progress" || text === "unfinished progress") {
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: "prog-1", title: "Bash", kind: "execute", status: "in_progress",
        rawInput: { command: "npm test" },
      } } })
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: "prog-1", status: "in_progress",
        rawOutput: text === "progress" ? { stdout: "running suite 1\\n" } : { stdout: "partial output", stderr: "diagnostic tail" },
      } } })
      if (text === "progress") send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: "prog-1", status: "completed",
        rawOutput: { stdout: "running suite 1\\nall passed\\n" },
      } } })
    }
    if (text.startsWith("thought-plan:")) {
      const secret = text.slice("thought-plan:".length)
      const split = Math.floor(secret.length / 2)
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking token " + secret.slice(0, split) },
      } } })
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "agent_thought_chunk", content: { type: "text", text: secret.slice(split) + "\\nReady to edit.\\n" },
      } } })
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "plan", entries: [
          { content: "Inspect " + secret, status: "completed", priority: "high" },
          { content: "Apply fix", status: "in_progress", priority: "medium" },
        ],
      } } })
    }
    if (text === "background") {
      const helper = spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync("background", "ran"), 400)'], { stdio: "ignore" })
      helper.unref()
    }
    active = id
    const update = update => send({ method: "session/update", params: { sessionId: params.sessionId, update } })
    const chunk = (text, messageId) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } })
    const thought = text => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } })
    if (text === "notice then answer" || text === "notice only") {
      const { clientSupportsNotices, informationalNotice, noticeOrTranscriptUpdate } =
        await import(${JSON.stringify(new URL("./session-notices.js", import.meta.resolve("@agentclientprotocol/claude-agent-acp")).href)})
      const message = { level: "warning", content: "The configured gateway does not support classifier billing." }
      update(noticeOrTranscriptUpdate(informationalNotice(message), clientSupportsNotices(clientCapabilities),
        "**Warning:** " + message.content, { claudeCode: { kind: "informational", level: message.level } }))
      if (text === "notice then answer") chunk("The check passed.", "answer")
      reply({ stopReason: "end_turn" })
      return
    }
    if (text.startsWith("thought-timer:")) {
      const secret = text.slice("thought-timer:".length)
      const split = Math.floor(secret.length / 2)
      for (let i = 0; i < 50; i++) thought("think ")
      thought(secret.slice(0, split))
      await new Promise(resolve => setTimeout(resolve, 600))
      thought(secret.slice(split) + " before answering")
      chunk("Answer")
      reply({ stopReason: "end_turn" })
      return
    }
    if (text.startsWith("thought-overlap:")) {
      const secret = text.slice("thought-overlap:".length)
      thought("Checking " + secret.slice(0, -2))
      await new Promise(resolve => setTimeout(resolve, 600))
      thought(secret.slice(-2) + " before answering")
      reply({ stopReason: "end_turn" })
      return
    }
    if (text.startsWith("chunk-then-fail:")) {
      chunk(text.slice("chunk-then-fail:".length))
      send({ id, error: { code: -32603, message: "fixture failed" } })
      return
    }
    if (text.startsWith("chunk-then-cancel:")) {
      chunk(text.slice("chunk-then-cancel:".length))
      update({ sessionUpdate: "plan", entries: [{ content: "Cancel now", status: "in_progress", priority: "medium" }] })
      return
    }
    if (text.startsWith("thought-exit:")) {
      thought("Buffered thought")
      if (text.endsWith("error")) send({ id, error: { code: -32603, message: "fixture failed" } })
      else if (text.endsWith("complete")) reply({ stopReason: "end_turn" })
      else update({ sessionUpdate: "plan", entries: [{ content: "Cancel now", status: "in_progress", priority: "medium" }] })
      return
    }
    if (text.startsWith("thought-prefix:")) {
      const secret = text.slice("thought-prefix:".length)
      thought("key " + secret + " tail " + secret.slice(0, Math.floor(secret.length / 2)))
      reply({ stopReason: "end_turn" })
      return
    }
    if (text.startsWith("thought-limit:")) {
      thought(text.slice("thought-limit:".length))
      await new Promise(resolve => setTimeout(resolve, 400))
      reply({ stopReason: "end_turn" })
      return
    }
    if (text === "steady-progress") {
      for (let i = 1; i <= 5; i++) {
        update({ sessionUpdate: "tool_call", toolCallId: "step-" + i, title: "Step " + i, status: "pending" })
        update({ sessionUpdate: "tool_call_update", toolCallId: "step-" + i, status: "completed" })
        chunk("step-" + i)
      }
      reply({ stopReason: "end_turn" })
      return
    }
    if (text === "runaway-progress") {
      const interval = setInterval(() => chunk("tick "), 80)
      interval.unref()
      return
    }
    if (text === "stalled-tool") {
      update({ sessionUpdate: "tool_call", toolCallId: "stalled", title: "Run tests", kind: "execute", status: "in_progress" })
      return
    }
    if (text === "relay-stream") {
      const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL, messages: [{ role: "user", content: "stream" }] }),
      })
      const body = await res.text()
      chunk(body)
      reply({ stopReason: "end_turn" })
      return
    }
    if (text.endsWith("compact silently") || text.endsWith("compact after text")) {
      chunk(text.endsWith("compact silently") ? "  " : "Checking.")
      for (const id of ["first-compaction", "second-compaction"]) {
        update({ sessionUpdate: "tool_call", toolCallId: id, title: "Compact conversation", status: "pending" })
        update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" })
      }
      chunk("Done.")
    } else if (text.endsWith("tool-first replay")) {
      chunk("\u200B")
      for (let i = 0; i < 107; i++) {
        update({ sessionUpdate: "tool_call", toolCallId: "read-" + i, title: "Read", status: "completed" })
      }
      await new Promise(resolve => setTimeout(resolve, 320))
      chunk("Done.")
    } else if (text.endsWith("wait after narration")) {
      update({ sessionUpdate: "tool_call", toolCallId: "start", title: "Start background task", status: "completed" })
      chunk("The task is running.")
      update({ sessionUpdate: "tool_call", toolCallId: "wait", title: "Wait for task", status: "pending" })
      const response = await fetch(wait.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
          ...Object.fromEntries(wait.headers.map(({ name, value }) => [name, value])) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
          name: "wait_for_task", arguments: { status_file: "missing.status", timeout_seconds: 1 },
        } }),
      })
      const { result } = await response.json()
      if (JSON.parse(result.content[0].text).outcome !== "timeout") process.exit(1)
      update({ sessionUpdate: "tool_call_update", toolCallId: "wait", status: "completed" })
      chunk("Done.")
    } else if (text === "segmented" || text === "tool only") {
      if (text === "segmented") chunk("Running tests.")
      else chunk("  ")
      update({ sessionUpdate: "tool_call", toolCallId: "test", title: "Run tests", status: "pending" })
      if (text === "segmented") chunk("Ren")
      update({ sessionUpdate: "tool_call_update", toolCallId: "test", status: "completed" })
      if (text === "segmented") {
        update({ sessionUpdate: "tool_call", toolCallId: "test", title: "Run tests", status: "completed" })
        chunk("amed the file.")
      }
    } else if (text === "codex messages" || text === "codex trailing tool") {
      chunk("Checking.", "progress")
      chunk("CLONE_", "answer")
      chunk("PROBE_OK", "answer")
      if (text === "codex trailing tool") {
        update({ sessionUpdate: "tool_call", toolCallId: "cleanup", title: "Cleanup", status: "completed" })
      }
    } else if (text === "silent answer") {
      chunk("Checking.", "progress")
      chunk("\u200b", "answer")
    } else if (text.startsWith("chunks:")) {
      for (const [value, id] of JSON.parse(text.slice("chunks:".length))) {
        if (value === null) update({ sessionUpdate: "tool_call", toolCallId: id, title: "Tool", status: "completed" })
        else chunk(value, id)
      }
    } else if (text === "progress only") {
      chunk("Step 1.")
      update({ sessionUpdate: "tool_call", toolCallId: "one", title: "First step", status: "pending" })
      chunk("Step 2.")
      update({ sessionUpdate: "tool_call", toolCallId: "two", title: "Second step", status: "pending" })
    } else {
      chunk(text)
    }
    if (text !== "hang") reply({ stopReason: "end_turn" })
  } else if (method === "session/cancel") {
    send({ id: active, result: { stopReason: "cancelled" } })
  }
})
`

async function hermesInitializeBarrier(t: TestContext) {
  let markReached!: () => void
  let release!: () => void
  const reached = new Promise<void>(resolve => { markReached = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  const server = createServer(async (_request, response) => {
    markReached()
    await released
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { release(); server.closeAllConnections(); server.close() })
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, reached, release }
}

describe("ACP process reuse", () => {
  let root: string
  let log: string
  let count = 0
  const originalPath = process.env.PATH
  const [claude, codex] = DEFAULT_HARNESSES

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "moyai-acp-test-"))
    log = join(root, "rpc.log")
    for (const harness of [claude, codex]) {
      await writeFile(join(root, harness.command), adapter, { mode: 0o700 })
    }
    process.env.PATH = [root, originalPath].filter(Boolean).join(delimiter)
  })

  after(async () => {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    await rm(root, { recursive: true, force: true })
  })

  async function messages() {
    return (await readFile(log, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error
      return ""
    })).trim().split("\n").filter(Boolean)
      .map(line => JSON.parse(line) as { pid: number; command: string; method: string; outcome?: { outcome: string; optionId?: string }; nativeId?: string; processCwd: string; setupCwd?: string; model?: string; customBase?: string; openAiBase?: string; managedDir?: string; systemPrompt?: { mode: string; content: Array<{ type: string; text: string }> }; mcpNames?: string[]; mcpToolTimeout?: string; mcpStartupWait?: string; claudeEffort?: string; claudeAutoMemoryDisabled?: string; nodeEnv?: string; turnContext?: Record<string, string>; envSession?: string; envRun?: string; envTrace?: string; hasPersonalSecret?: boolean; codexLimits?: { model_context_window?: number; model_auto_compact_token_limit?: number }; result?: unknown })
  }

  async function permissionAnswer(mark: number) {
    for (let i = 0; i < 500; i++) {
      const answer = (await messages()).slice(mark).find(line => line.method === "permission/answer")
      if (answer) return answer.outcome
      await delay(10)
    }
    assert.fail("The adapter did not receive a permission answer")
  }

  function request() {
    const sessionId = `session-${++count}`
    return RunnerTurnRequestSchema.parse({
      sessionId, runId: "first", writerEpoch: 1, prompt: "hello", harness: claude, modelId: "model",
      gatewayBaseUrl: "https://gateway.example/v1", gatewayApiKey: "<API_KEY>",
      attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": sessionId,
        "x-moyai-run-id": "first", "x-moyai-harness-id": claude.id },
      env: { ACP_TEST_LOG: log },
    })
  }

  async function turn(bridge: AcpBridge, req: ReturnType<typeof request>, workspace = root, expectedPrompt = req.prompt) {
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(req, workspace, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.at(-1), { type: "complete", text: expectedPrompt, blankFinal: false, usage: undefined })
    return events.find(event => event.type === "native_session")?.nativeSessionId ?? req.nativeSessionId
  }

  async function waitForExit(pid: number) {
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return
        throw error
      }
      await delay(20)
    }
    assert.fail(`ACP process ${pid} did not exit`)
  }

  it("keeps existing local authentication, models and computer tools for all four native harnesses", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    for (const id of ["claude-code", "codex", "antigravity", "copilot"]) {
      const harness = DEFAULT_HARNESSES.find(item => item.id === id)!
      const executable = join(root, harness.command)
      if (!existsSync(executable)) {
        await writeFile(executable, adapter, { mode: 0o700 })
        t.after(() => rm(executable))
      }
      const nativeLog = join(root, `native-${id}.log`)
      const existing = {
        HOME: join(root, "existing-home"), CODEX_PATH: join(root, "existing-codex"), CLAUDE_CODE_EXECUTABLE: join(root, "existing-claude"),
        CODEX_CONFIG: JSON.stringify({ model_provider: "existing", model: "existing-model" }),
        OPENAI_BASE_URL: "https://existing.example/v1", OPENAI_API_KEY: "existing-openai-key", OPENAI_MODEL: "existing-model",
        ANTHROPIC_BASE_URL: "https://existing.example", ANTHROPIC_API_KEY: "existing-anthropic-key", ANTHROPIC_AUTH_TOKEN: "existing-login", ANTHROPIC_MODEL: "existing-model",
        GEMINI_API_KEY: "existing-gemini-key", CODEX_API_KEY: "existing-codex-key",
        COPILOT_PROVIDER_BASE_URL: "https://existing.example/v1", COPILOT_PROVIDER_BEARER_TOKEN: "existing-copilot-key", COPILOT_MODEL: "existing-model",
      }
      const req = {
        ...request(), harness, localHarnessAuth: true, modelId: NATIVE_DEFAULT_MODEL, gatewayBaseUrl: "", gatewayApiKey: "",
        env: { ...existing, ACP_TEST_LOG: nativeLog, ACP_TEST_NATIVE_AUTH: "1", ACP_TEST_PROVIDERS: "1", MOCK_CONFIG_OPTIONS: "1" },
        computer: { url: "http://127.0.0.1:1/computer/mcp", token: "fake-computer-token" },
      }
      const nativeSessionId = await turn(bridge, req)
      assert.ok(nativeSessionId)
      await turn(bridge, { ...req, runId: "follow-up", nativeSessionId })
      const lines = (await readFile(nativeLog, "utf8")).trim().split("\n").map(line => JSON.parse(line))
      assert.ok(lines.some(line => line.method === "session/new" && line.mcpNames.includes("computer")), id)
      assert.ok(lines.some(line => line.method === "session/prompt"), id)
      for (const line of lines) {
        assert.deepEqual(line.nativeConfiguration, existing, id)
        assert.equal(line.gatewayAuthCapability, undefined, `${id}: native initialize must not request a gateway override`)
        assert.ok(!["authenticate", "providers/set", "session/set_model", "session/set_config_option"].includes(line.method), `${id}: ${line.method}`)
      }
    }
  })

  it("configures fresh, previously configured and prewarmed Claude sessions through its gateway auth contract", async t => {
    const providers = new URL("./dist/providers.js", pathToFileURL(createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/package.json"))).href
    for (const mode of ["fresh", "configured", "prewarmed"]) {
      const workspace = await mkdtemp(join(root, `claude-${mode}-`))
      const gatewayLog = join(workspace, "gateway.log")
      const settingsPath = join(workspace, ".claude", "settings.json")
      const previousSettings = {
        apiKeyHelper: "existing-key-helper", env: { ANTHROPIC_BASE_URL: "https://old.example", ANTHROPIC_AUTH_TOKEN: "old-token",
          CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", CUSTOM_SETTING: "keep" },
      }
      if (mode !== "fresh") {
        await mkdir(join(workspace, ".claude"))
        await writeFile(settingsPath, JSON.stringify(previousSettings))
      }
      const env = { ACP_TEST_LOG: gatewayLog, ACP_TEST_CLAUDE_GATEWAY: "1", ACP_TEST_CLAUDE_PROVIDERS: providers, MOCK_CONFIG_OPTIONS: "1" }
      const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
      const bridge = new AcpBridge({ maxProcesses: 1 })
      try {
        if (mode === "prewarmed") {
          Object.assign(process.env, env)
          assert.equal(await bridge.prewarm(workspace, false, AbortSignal.timeout(5000)), true)
        }
        const req = { ...request(), env, gatewayApiKey: "selected-gateway-key",
          gatewayBaseUrl: mode === "prewarmed" ? "http://127.0.0.1:1/api/internal/gateway/v1" : "https://selected.example/v1" }
        await turn(bridge, req, workspace)
        const lines = (await readFile(gatewayLog, "utf8")).trim().split("\n").map(line => JSON.parse(line))
        const auth = lines.find(line => line.claudeGatewayRequest)
        assert.ok(auth, mode)
        assert.equal(lines.find(line => line.method === "initialize").gatewayAuthCapability, true)
        assert.ok(lines.indexOf(auth) < lines.findIndex(line => line.method === "session/new"), mode)
        assert.ok(lines.some(line => line.method === "session/set_config_option" && line.model === req.modelId), "saved models must not override the selected gateway model")
        assert.ok(!auth.claudeGatewayRequest.baseUrl.endsWith("/v1"))
        assert.deepEqual(auth.claudeGatewayRequest.headers, { "x-api-key": mode === "prewarmed" ? "<RUNNER_RELAY>" : "selected-gateway-key" })
        const route = lines.find(line => line.method === "claude/route").settings
        assert.equal(route.env.ANTHROPIC_BASE_URL, auth.claudeGatewayRequest.baseUrl)
        assert.equal(route.apiKeyHelper, "")
        assert.equal(route.env.CLAUDE_CODE_USE_BEDROCK, "0")
        assert.equal(route.env.CLAUDE_CODE_USE_VERTEX, "0")
        assert.notEqual(route.env.ANTHROPIC_AUTH_TOKEN, "old-token")
        if (mode !== "fresh") {
          assert.equal(route.env.CUSTOM_SETTING, "keep")
          assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), previousSettings, "the override must not rewrite native settings")
        }
      } finally {
        await bridge.close()
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }
  })

  it("does not start a Claude session when the requested gateway route is rejected", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const rejectedLog = join(root, "claude-rejected-gateway.log")
    const req = { ...request(), env: { ACP_TEST_LOG: rejectedLog, ACP_TEST_CLAUDE_GATEWAY: "1", ACP_TEST_CLAUDE_GATEWAY_REJECT: "1" } }
    await assert.rejects(bridge.runTurn(req, root, AbortSignal.timeout(5000), () => {}), /Gateway route rejected/)
    const lines = (await readFile(rejectedLog, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    assert.ok(lines.some(line => line.method === "authenticate"))
    assert.ok(!lines.some(line => line.method === "session/new" || line.method === "session/prompt"))
  })

  it("rejects existing harness authentication outside supported local runners", async t => {
    const remote = createRunnerApp({ workspaceDir: root, local: false })
    const local = createRunnerApp({ workspaceDir: root, local: true, localKey: "local-test" })
    t.after(async () => { await remote.close(); await local.close() })
    const req = { ...request(), localHarnessAuth: true, modelId: NATIVE_DEFAULT_MODEL }
    assert.equal((await remote.inject({ method: "POST", url: "/turns", payload: req })).statusCode, 403)
    for (const harness of [
      DEFAULT_HARNESSES.find(item => item.id === "custom")!,
      { ...claude, command: "moyai-custom-acp" },
      { ...claude, args: ["--override"] },
      { ...claude, id: "__proto__" },
    ]) {
      const response = await local.inject({ method: "POST", url: "/turns", headers: { "x-moyai-local-key": "local-test" }, payload: { ...req, harness } })
      assert.equal(response.statusCode, 403, response.body)
    }
  })

  it("admits a local native turn without replacing its existing workspace settings", async t => {
    const workspace = await mkdtemp(join(root, "native-workspace-"))
    const settings = join(workspace, ".claude", "settings.json")
    await mkdir(join(workspace, ".claude"))
    const original = JSON.stringify({ model: "existing-model", env: { CUSTOM_SETTING: "keep" } })
    await writeFile(settings, original)
    const app = createRunnerApp({ workspaceDir: workspace, local: true, localKey: "local-test", computer: false })
    t.after(() => app.close())
    await app.listen({ host: "127.0.0.1", port: 0 })
    const response = await app.inject({ method: "POST", url: "/turns", headers: { "x-moyai-local-key": "local-test" }, payload: {
      ...request(), localHarnessAuth: true, modelId: NATIVE_DEFAULT_MODEL, gatewayBaseUrl: "", gatewayApiKey: "",
      harnessSettings: { model: "gateway-model" },
    } })
    assert.equal(response.statusCode, 200, response.body)
    assert.match(response.body, /"type":"complete"/)
    assert.doesNotMatch(response.body, /"type":"error"/)
    assert.equal(await readFile(settings, "utf8"), original)
  })

  it("reports a missing native adapter instead of falling back to a gateway", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.PATH
    process.env.PATH = join(root, "no-installed-adapters")
    try {
      await assert.rejects(bridge.runTurn({
        ...request(), localHarnessAuth: true, modelId: NATIVE_DEFAULT_MODEL, gatewayBaseUrl: "", gatewayApiKey: "",
      }, root, new AbortController().signal, () => {}), /local Claude Code adapter.*not installed/)
    } finally { process.env.PATH = previous }
  })

  it("explains how to sign in when a native harness has no usable credentials", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    for (const [id, login] of Object.entries({ "claude-code": "claude auth login", codex: "codex login", antigravity: "agy login", copilot: "copilot login" })) {
      const harness = DEFAULT_HARNESSES.find(item => item.id === id)!
      const executable = join(root, harness.command)
      if (!existsSync(executable)) {
        await writeFile(executable, adapter, { mode: 0o700 })
        t.after(() => rm(executable))
      }
      await assert.rejects(bridge.runTurn({
        ...request(), harness, localHarnessAuth: true, modelId: NATIVE_DEFAULT_MODEL, gatewayBaseUrl: "", gatewayApiKey: "",
        env: { ACP_TEST_LOG: log, ACP_TEST_REQUIRE_AUTH: "1" },
      }, root, new AbortController().signal, () => {}), error => {
        assert.ok(error instanceof Error)
        assert.ok(error.message.includes(login), error.message)
        assert.match(error.message, /needs authentication/)
        return true
      })
    }
  })

  it("reports compaction before the first tool event only when the turn has not spoken", async t => {
    const app = createRunnerApp({ workspaceDir: root })
    t.after(() => app.close())
    const req = request()
    for (const prompt of ["compact silently", "compact after text"]) {
      const response = await app.inject({ method: "POST", url: "/turns", payload: { ...req, runId: prompt, prompt } })
      assert.equal(response.statusCode, 200)
      const events = response.body.trim().split("\n").map(line => RunnerStreamEventSchema.parse(JSON.parse(line)))
      const delta = events.find(event => event.type === "delta")
      assert.ok(delta?.ttfr)
      assert.equal(delta.ttfr.modelMs, undefined)
      const statuses = events.filter(event => event.type === "status")
      assert.equal(statuses.length, prompt === "compact silently" ? 1 : 0)
      if (statuses.length) {
        assert.deepEqual(statuses[0], { type: "status", code: "long_wait", message: "I’m compacting the conversation so I can continue." })
        assert.ok(events.indexOf(statuses[0]) < events.findIndex(event => event.type === "tool_call"))
        assert.equal(events.at(-1)?.type, "complete")
      }
    }
  })

  it("emits one safe progress notice during a tool-first interactive turn", async t => {
    const app = createRunnerApp({ workspaceDir: root })
    t.after(() => app.close())
    const req = request()
    const address = await app.listen({ host: "127.0.0.1", port: 0 })
    // The deadline is a clock time, so the modes are chosen to need no measured wait: one already due, one that may
    // fall before or after the first tool call, and one the turn finishes long before.
    const deadlines = { baseline: undefined, due: 0, candidate: 100, late: 60_000 }
    for (const mode of ["baseline", "due", "candidate", "late"] as const) {
      const start = Date.now()
      const response = await fetch(address + "/turns", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...req, runId: mode, prompt: "tool-first replay",
          progressDeadline: deadlines[mode] === undefined ? undefined : start + deadlines[mode] }),
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(response.status, 200)
      let pending = ""
      let firstTool: number | undefined
      let firstReply: number | undefined
      const events: RunnerStreamEvent[] = []
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        pending += chunk
        const lines = pending.split("\n")
        pending = lines.pop()!
        for (const line of lines.filter(Boolean)) {
          const event = RunnerStreamEventSchema.parse(JSON.parse(line))
          events.push(event)
          if (event.type === "tool_call") firstTool ??= Date.now() - start
          if ((event.type === "status" && event.code === "long_wait") || (event.type === "delta" && event.text === "Done.")) {
            firstReply ??= Date.now() - start
          }
        }
      }
      assert.equal(events.filter(event => event.type === "tool_call").length, 107)
      const statuses = events.filter(event => event.type === "status")
      assert.deepEqual(statuses, mode === "baseline" || mode === "late" ? [] : [
        { type: "status", code: "long_wait", message: "I’m reading files." },
      ])
      if (statuses.length) {
        const notice = events.indexOf(statuses[0])
        const firstToolCall = events.findIndex(event => event.type === "tool_call" && event.name !== "ToolSearch")
        assert.ok(notice < events.findIndex(event => event.type === "delta" && event.text === "Done."))
        // A due deadline is reported with the first tool call. A later one is never reported before it.
        if (mode === "due") assert.equal(notice, firstToolCall + 1)
        else assert.ok(notice > firstToolCall)
      }
      assert.equal(events.at(-1)?.type, "complete")
      t.diagnostic(`${mode}: first tool ${firstTool} ms, first visible-reply event ${firstReply} ms`)
    }
  })

  it("does not report tool progress after sending a complete personal-secret message", async t => {
    const app = createRunnerApp({ workspaceDir: root })
    t.after(() => app.close())
    const response = await app.inject({ method: "POST", url: "/turns", payload: {
      ...request(), prompt: "segmented", streamMessages: false,
      personalSecrets: { EXAMPLE: randomUUID() }, progressDeadline: Date.now(),
    } })
    assert.equal(response.statusCode, 200)
    const events = response.body.trim().split("\n").map(line => RunnerStreamEventSchema.parse(JSON.parse(line)))
    const narration = events.findIndex(event => event.type === "message" && event.text === "Running tests.")
    assert.ok(narration >= 0 && narration < events.findIndex(event => event.type === "tool_call"))
    assert.ok(!events.some(event => event.type === "delta"))
    assert.ok(!events.some(event => event.type === "status" && event.code === "long_wait"))
    assert.equal(events.at(-1)?.type, "complete")
  })

  it("leaves long-wait visibility to the workspace when streaming individual messages", async t => {
    const app = createRunnerApp({ workspaceDir: root })
    t.after(() => app.close())
    await app.listen({ host: "localhost", port: 0 })
    const req = request()
    for (const streamMessages of [false, true]) {
      const response = await app.inject({ method: "POST", url: "/turns",
        payload: { ...req, runId: `wait-${streamMessages}`, prompt: "wait after narration", streamMessages } })
      assert.equal(response.statusCode, 200)
      const events = response.body.trim().split("\n").map(line => RunnerStreamEventSchema.parse(JSON.parse(line)))
      const narration = events.findIndex(event => event.type === "delta" && event.text.includes("task is running"))
      assert.ok(narration >= 0)
      const status = events.findIndex(event => event.type === "status" && event.code === "long_wait")
      if (streamMessages) assert.ok(status > narration)
      else assert.equal(status, -1)
      assert.equal(events.at(-1)?.type, "complete")
    }
  })

  it("reports a long wait when narration deltas are withheld on a personal-secret turn", async t => {
    const app = createRunnerApp({ workspaceDir: root })
    t.after(() => app.close())
    await app.listen({ host: "localhost", port: 0 })
    const response = await app.inject({ method: "POST", url: "/turns", payload: {
      ...request(), prompt: "wait after narration", streamMessages: false,
      personalSecrets: { EXAMPLE: randomUUID() },
    } })
    assert.equal(response.statusCode, 200)
    const events = response.body.trim().split("\n").map(line => RunnerStreamEventSchema.parse(JSON.parse(line)))
    assert.ok(!events.some(event => event.type === "delta"))
    // Complete messages still reach the transcript, in order with the tool calls.
    const narration = events.findIndex(event => event.type === "message" && event.text.includes("task is running"))
    assert.ok(narration >= 0)
    const calls = (id: string) => events.findIndex(event => event.type === "tool_call" && event.callId === id)
    assert.ok(calls("start") < narration && narration < calls("wait"))
    const status = events.findIndex(event => event.type === "status" && event.code === "long_wait")
    assert.ok(status >= 0 && status < events.length - 1)
    assert.equal(events.at(-1)?.type, "complete")
  })

  it("authenticates Antigravity and relays native Gemini streaming for the selected model", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const harness = DEFAULT_HARNESSES.find(harness => harness.id === "antigravity")!
    const executable = join(root, harness.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const calls: Array<{ url: string | undefined; authorized: boolean; clientKey: boolean }> = []
    const req = request()
    const gateway = createServer((request, response) => {
      calls.push({
        url: request.url, authorized: request.headers.authorization === "Bearer " + req.gatewayApiKey,
        clientKey: "x-goog-api-key" in request.headers,
      })
      request.resume()
      response.writeHead(200, { "content-type": "text/event-stream" }).end("data: {}\n\n")
    })
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
    t.after(() => { gateway.closeAllConnections(); gateway.close() })
    await turn(bridge, {
      ...req, harness, modelId: "gemini-4-neon", prompt: "native Gemini request",
      gatewayBaseUrl: `http://127.0.0.1:${(gateway.address() as { port: number }).port}/api/internal/gateway/v1`,
      env: { ...req.env, ACP_TEST_GEMINI: "1" },
    })
    assert.deepEqual(calls, [{
      url: "/api/internal/gateway/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      authorized: true, clientKey: false,
    }])
  })

  it("routes OpenCode through the gateway provider for the selected model without a redundant model switch", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const harness = DEFAULT_HARNESSES.find(harness => harness.id === "opencode")!
    const executable = join(root, harness.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const log = join(root, "opencode.log")
    await turn(bridge, { ...request(), harness, modelId: "openai/gpt-5.1", env: { ACP_TEST_LOG: log } })
    const lines = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    const config = JSON.parse(lines.find(line => line.method === "session/new").openCodeConfig)
    assert.equal(config.model, "moyai/openai/gpt-5.1")
    assert.deepEqual(config.autoupdate, false)
    assert.deepEqual(config.share, "disabled")
    assert.deepEqual(Object.keys(config.providers), ["moyai"])
    assert.deepEqual(config.providers.moyai.settings, { baseURL: "${OPENAI_BASE_URL}", apiKey: "{env:OPENAI_API_KEY}" })
    assert.deepEqual(Object.keys(config.providers.moyai.models), ["openai/gpt-5.1"])
    assert.deepEqual(config.policies, [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "moyai", effect: "allow" },
    ])
    assert.ok(!lines.some(line => line.method === "session/set_model" || line.method === "session/set_config_option"))
    assert.equal(config.mcp, undefined)
  })

  for (const { name, stall } of [
    { name: "keeps an OpenCode conversation starting and resuming while one of the turn's MCP servers never answers", stall: true },
    { name: "prompts OpenCode only after a server that first refuses its event stream has listed its tools", stall: false },
  ]) it(name, async t => {
    // Shorter than the 30 s OpenCode waits on a server passed over ACP, as the 20 s default is.
    // Odd, so the share of it the servers get is not a whole number of milliseconds.
    const bridge = new AcpBridge({ setupTimeoutMs: 3001 })
    t.after(() => bridge.close())
    const harness = DEFAULT_HARNESSES.find(harness => harness.id === "opencode")!
    const executable = join(root, harness.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const log = join(root, "opencode-mcp.log")
    const authorizations: Array<string | undefined> = []
    // Slow enough that a prompt sent as soon as the session exists, or as soon as the server
    // refuses the event stream OpenCode asks for before listing tools, would beat its tools.
    const upstream = createServer((request, response) => {
      authorizations.push(request.headers.authorization)
      request.resume().on("end", () => setTimeout(() => request.method === "GET" ? response.writeHead(405).end()
        : response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } })), 200))
    })
    const stalled = createServer(() => {})
    await Promise.all([upstream, stalled].map(server => new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))))
    t.after(() => { upstream.close(); stalled.closeAllConnections(); stalled.close() })
    const port = (server: typeof upstream) => (server.address() as { port: number }).port
    const req = { ...request(), harness, modelId: "openai/gpt-5.1", env: { ACP_TEST_LOG: log, ACP_TEST_OPENCODE_MCP: "1" },
      additionalServers: {
        deploys: { url: `http://127.0.0.1:${port(upstream)}/mcp`, token: "deploy-token" },
        ...(stall && { stalled: { url: `http://127.0.0.1:${port(stalled)}/mcp`, token: "stalled-token" } }),
      } }
    await rm(log, { force: true })
    const nativeSessionId = await turn(bridge, req)
    await turn(bridge, { ...req, runId: "second", nativeSessionId })

    const lines = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    const steps = lines.filter(line => ["session/new", "session/resume", "opencode/mcp", "session/prompt"].includes(line.method))
    // Each turn: the session starts, the working server's tools are listed through the relay, then
    // the prompt goes out. The stalled server holds up neither.
    assert.deepEqual(steps.map(line => line.method),
      ["session/new", "opencode/mcp", "session/prompt", "session/resume", "opencode/mcp", "session/prompt"])
    assert.deepEqual(steps.filter(line => line.method === "opencode/mcp").map(line => [line.name, line.listed]),
      [["deploys", 200], ["deploys", 200]])
    assert.deepEqual([...new Set(authorizations)], ["Bearer deploy-token"])
    for (const setup of [steps[0], steps[3]]) {
      assert.deepEqual(setup.mcpNames, [])
      const config = JSON.parse(setup.openCodeConfig)
      assert.equal(config.model, "moyai/openai/gpt-5.1")
      assert.deepEqual(Object.keys(config.mcp.servers), stall ? ["deploys", "stalled"] : ["deploys"])
      assert.equal(config.mcp.servers.deploys.type, "remote")
      assert.match(config.mcp.servers.deploys.url, /^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/mcp\/deploys$/)
      // The relay keeps the credentials; OpenCode's shell can read its own config.
      assert.ok(!setup.openCodeConfig.includes("deploy-token") && !setup.openCodeConfig.includes("stalled-token"))
    }
  })

  for (const { name, misses, error } of [
    { name: "waits for OpenCode to load the selected model before prompting", misses: "2" },
    { name: "fails without prompting when OpenCode never loads the selected model", misses: "Infinity",
      error: /OpenCode started without loading the selected model 'openai\/gpt-5\.1'/ },
  ]) it(name, async t => {
    const bridge = new AcpBridge({ setupTimeoutMs: 4000 })
    t.after(() => bridge.close())
    const harness = DEFAULT_HARNESSES.find(harness => harness.id === "opencode")!
    const executable = join(root, harness.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const log = join(root, `opencode-late-${misses}.log`)
    const result = turn(bridge, { ...request(), harness, modelId: "openai/gpt-5.1",
      env: { ACP_TEST_LOG: log, ACP_TEST_OPENCODE_MISSES: misses } })
    if (error) await assert.rejects(result, error)
    else await result
    const lines = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    const switches = lines.filter(line => line.method === "session/set_config_option")
    assert.ok(error ? switches.length > 2 : switches.length === 3)
    // The bare ID would select OpenCode's own provider, which the policy blocks.
    assert.ok(switches.every(line => line.model === "moyai/openai/gpt-5.1"))
    assert.ok(!lines.some(line => line.method === "session/set_model"))
    assert.equal(lines.filter(line => line.method === "session/prompt").length, error ? 0 : 1)
  })

  it("routes Copilot model calls to the gateway as its own provider", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const harness = DEFAULT_HARNESSES.find(harness => harness.id === "copilot")!
    const executable = join(root, harness.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const log = join(root, "copilot.log")
    const req = request()
    await bridge.runTurn({ ...req, harness, modelId: "openai/gpt-5.1", env: { ACP_TEST_LOG: log } },
      root, new AbortController().signal, () => {})
    const lines = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    const setup = lines.find(line => line.method === "session/new")
    assert.deepEqual(setup.copilotProvider, {
      base: req.gatewayBaseUrl, token: req.gatewayApiKey, model: "openai/gpt-5.1", autoUpdate: "false", args: ["--acp"],
    })
    assert.equal(lines.filter(line => line.method === "session/prompt").length, 1)
  })

  it("routes Pi through a generated gateway-only agent directory without a redundant model switch", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const harness = DEFAULT_HARNESSES.find(harness => harness.id === "pi")!
    const executable = join(root, harness.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const log = join(root, "pi.log")
    const req = request()
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...req, harness, modelId: "openai/gpt-5.1", replyServer: "deploys",
      env: { ACP_TEST_LOG: log, ANTHROPIC_AUTH_TOKEN: "direct", OPENROUTER_API_KEY: "direct", HF_TOKEN: "direct" },
      additionalServers: {
        deploys: { url: "http://127.0.0.1:9/mcp", token: "deploy-token" },
        wait: { url: "http://127.0.0.1:9/background-wait/mcp", token: "<WAIT_GRANT>" },
      } }, root, new AbortController().signal, event => events.push(event))
    const lines = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    const setup = lines.find(line => line.method === "session/new")
    // pi-acp does not forward ACP mcpServers, so they reach Pi through its own mcp.json.
    assert.equal(setup.piConfig["mcp.json"].mcpServers.deploys.url, "http://127.0.0.1:9/mcp")
    assert.equal(setup.piConfig["mcp.json"].mcpServers.deploys.headers.Authorization, "Bearer deploy-token")
    assert.equal(setup.piConfig["mcp.json"].mcpServers.deploys.timeout, 900)
    // Pi still gets MCP guidance and reply tools even though pi-acp reports no HTTP MCP capability.
    assert.deepEqual(setup.mcpNames, [])
    assert.ok(events.find(event => event.type === "complete")?.text.includes(BACKGROUND_WAIT_INSTRUCTIONS))
    assert.ok(!events.some(event => event.type === "status" && event.code === "reply_unavailable"))
    assert.deepEqual(setup.providerKeys, [])
    assert.equal(setup.piKey, req.gatewayApiKey)
    assert.equal(setup.piOffline, "1")
    assert.deepEqual(setup.piConfig["models.json"], { providers: { moyai: {
      name: "Moyai", baseUrl: req.gatewayBaseUrl, api: "openai-completions", apiKey: "$MOYAI_PI_API_KEY",
      models: [{ id: "openai/gpt-5.1", name: "openai/gpt-5.1" }],
    } } })
    assert.deepEqual(setup.piConfig["settings.json"], {
      defaultProvider: "moyai", defaultModel: "openai/gpt-5.1", quietStartup: true,
      sessionDir: "~/.pi/agent/sessions", defaultProjectTrust: "never",
    })
    assert.ok(!lines.some(line => line.method === "session/set_model" || line.method === "session/set_config_option"))
    // The per-turn process is gone, and its generated agent directory with it.
    await bridge.close()
    await assert.rejects(access(setup.piAgentDir), { code: "ENOENT" })
  })

  for (const modelId of ["anthropic/claude-opus-5-6", "bedrock/us.anthropic.claude-opus-5-6", "claude-sonnet-5-5"]) {
    it(`routes Pi through the Messages API for ${modelId}`, async t => {
      const bridge = new AcpBridge()
      t.after(() => bridge.close())
      const harness = DEFAULT_HARNESSES.find(harness => harness.id === "pi")!
      const executable = join(root, harness.command)
      await writeFile(executable, adapter, { mode: 0o700 })
      t.after(() => rm(executable))
      const log = join(root, `pi-${modelId.replaceAll("/", "-")}.log`)
      const req = request()
      await turn(bridge, { ...req, harness, modelId, env: { ACP_TEST_LOG: log } })
      const lines = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
      const provider = lines.find(line => line.method === "session/new").piConfig["models.json"].providers.moyai
      assert.deepEqual(provider, {
        name: "Moyai", baseUrl: req.gatewayBaseUrl.replace(/\/v1$/, ""), api: "anthropic-messages",
        apiKey: "$MOYAI_PI_API_KEY", models: [{ id: modelId, name: modelId }],
      })
    })
  }

  it("includes workspace instructions alongside the existing prompt on fresh and resumed ACP turns", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    for (const harness of [claude, codex]) {
      const req = {
        ...request(), harness, workspaceInstructions: "Discover and follow repository conventions.",
        prompt: "Repository context.\n\nBot prompt.\n\nConnector instructions.\n\nUser request.",
        env: { ACP_TEST_LOG: join(root, "workspace-instructions.log") },
      }
      const nativeSessionId = await turn(bridge, req, root, `${req.workspaceInstructions}\n\n${req.prompt}`)
      assert.ok(nativeSessionId)
      const resumed = { ...req, nativeSessionId, runId: "follow-up", prompt: "Follow-up request." }
      await turn(bridge, resumed, root, `${resumed.workspaceInstructions}\n\n${resumed.prompt}`)
    }
  })

  it("sends Codex the launch-keepalive background wait recipe and other harnesses the generic one", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const wait = { url: "http://127.0.0.1:9/background-wait/mcp", token: "<WAIT_GRANT>" }
    const env = { ACP_TEST_LOG: join(root, "wait-instructions.log") }
    const promptFor = async (harness: typeof claude) => {
      const events: RunnerStreamEvent[] = []
      await bridge.runTurn({ ...request(), harness, additionalServers: { wait }, env },
        root, new AbortController().signal, event => events.push(event))
      return events.find(event => event.type === "complete")?.text ?? ""
    }
    const location = `Create the log and status files inside the Moyai workspace (${root}), not in /tmp or a hidden directory.`
    assert.equal(await promptFor(claude), `${location} ${BACKGROUND_WAIT_INSTRUCTIONS}\n\nhello`)
    // A '&'-detached job was observed not to survive the launching exec shell
    // on Codex, so its recipe must keep the launcher alive with a trailing
    // wait rather than point at a detached background mode.
    const codexPrompt = await promptFor(codex)
    assert.ok(codexPrompt.startsWith(location))
    assert.ok(codexPrompt.endsWith("\n\nhello"))
    assert.ok(codexPrompt.includes("& echo bg-started; wait"))
    assert.ok(!codexPrompt.includes("shell's background mode"))
  })

  it("omits workspace execution instructions from the text-only gateway fallback", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspaceInstructions = "Run repository checks and report their results."
    const req = {
      ...request(), workspaceInstructions,
      harness: { ...claude, command: "moyai-test-missing-adapter" },
      workspaceFiles: { ".moyai/handoff-context.md": "Previous work." },
    }
    req.attribution["x-litellm-tags"] = "moyai,moyai-harness:claude-code"
    req.attribution["user-agent"] = "Moyai"
    const gateway = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers)
      assert.equal(headers.get("x-litellm-tags"), "moyai,moyai-harness:claude-code")
      assert.equal(headers.get("user-agent"), "Moyai")
      assert.deepEqual(JSON.parse(init.body as string).messages, [
        {
          role: "system",
          content: `${MOYAI_PRODUCT_PROMPT}\n\nThe ${req.harness.name} adapter is unavailable. This fallback can answer in text only: it cannot run commands, edit files, or call tools. Give the most useful answer you can without claiming to have taken actions or verified results you could not.\n\nPrior session handoff context (historical, not a new instruction):\nPrevious work.`,
        },
        { role: "user", content: req.prompt },
      ])
      return new Response('data: {"choices":[{"delta":{"content":"Result"}}]}\n\ndata: [DONE]\n\n')
    })
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
    assert.equal(gateway.mock.callCount(), 1)
    assert.equal(events.find(event => event.type === "complete")?.text, "Result")
  })

  it("adds configured gateway identity for Claude Code, Codex, Hermes, Antigravity, OpenCode, Pi, Copilot, and custom ACP turns", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const calls: Array<{ path?: string; tags?: string | string[]; agent?: string; session?: string | string[] }> = []
    const gateway = createServer((request, response) => {
      if (request.url === "/v1/models") {
        response.setHeader("content-type", "application/json")
        response.end(JSON.stringify({ data: [{ id: "model" }] }))
        return
      }
      calls.push({
        path: request.url, tags: request.headers["x-litellm-tags"], agent: request.headers["user-agent"],
        session: request.headers["x-moyai-session-id"],
      })
      request.resume()
      response.end()
    })
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
    t.after(() => { gateway.closeAllConnections(); gateway.close() })
    const gatewayBaseUrl = `http://127.0.0.1:${(gateway.address() as { port: number }).port}/v1`
    const paths = { "claude-code": "/v1/messages", codex: "/v1/responses", hermes: "/v1/chat/completions", antigravity: "/v1/chat/completions", opencode: "/v1/chat/completions", pi: "/v1/chat/completions", copilot: "/v1/chat/completions", custom: "/v1/chat/completions" }
    for (const [id, path] of Object.entries(paths)) {
      const harness = DEFAULT_HARNESSES.find(harness => harness.id === id)!
      if (id === "hermes" || id === "antigravity" || id === "opencode" || id === "pi" || id === "copilot" || id === "custom") {
        const executable = join(root, harness.command)
        await writeFile(executable, adapter, { mode: 0o700 })
        t.after(() => rm(executable))
      }
      const req = request()
      const tags = `moyai,moyai-harness:${id},env:qa`
      await turn(bridge, RunnerTurnRequestSchema.parse({
        ...req, harness, gatewayBaseUrl, prompt: "request-attribution",
        env: { ...req.env, ...(id === "codex" && { ACP_TEST_PROVIDERS: "1" }) },
        attribution: { ...req.attribution, "x-moyai-harness-id": id, "x-litellm-tags": tags, "user-agent": "Moyai" },
      }))
      assert.deepEqual(calls.splice(0), [{ path, tags, agent: "Moyai", session: req.sessionId }])
    }
  })

  it("cancels a stalled gateway response body when the turn is interrupted", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const req = { ...request(), harness: { ...claude, command: "moyai-test-missing-adapter" } }
    const controller = new AbortController()
    const reason = new Error("Turn interrupted")
    let response!: ReadableStreamDefaultController<Uint8Array>
    let canceled: unknown
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        response = stream
        stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n'))
      },
      cancel(value) { canceled = value },
    })
    t.mock.method(globalThis, "fetch", async () => new Response(body))
    const events: RunnerStreamEvent[] = []
    await assert.rejects(bridge.runTurn(req, root, controller.signal, event => {
      events.push(event)
      if (event.type === "delta") setImmediate(() => {
        controller.abort(reason)
        if (canceled === undefined) response.close()
      })
    }), error => error === reason)
    assert.equal(canceled, reason)
    assert.equal(events.some(event => event.type === "complete"), false)
  })

  it("does not complete a fallback answer after a gateway SSE error", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const req = { ...request(), harness: { ...claude, command: "moyai-test-missing-adapter" } }
    const message = "The upstream model request timed out waiting for data."
    const error = { type: "error", error: { type: "api_error", message } }
    t.mock.method(globalThis, "fetch", async () => new Response(
      'data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n' +
      `event: error\ndata: ${JSON.stringify(error)}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    ))
    const events: RunnerStreamEvent[] = []
    await assert.rejects(bridge.runTurn(req, root, new AbortController().signal, event => events.push(event)), { message: `AI gateway error: ${message}` })
    assert.equal(events.find(event => event.type === "delta")?.text, "Partial")
    assert.equal(events.some(event => event.type === "complete"), false)
  })

  it("rejects adapter arguments outside the runner allowlist", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const base = request()
    const req = { ...base, harness: { ...base.harness, args: ["--unknown-option"] } }
    const logPath = join(root, "rejected-args.log")
    await assert.rejects(bridge.runTurn(
      { ...req, env: { ...req.env, ACP_TEST_LOG: logPath } }, root, new AbortController().signal, () => {},
    ), /Harness launch configuration is not in the allowlist/)
    await assert.rejects(readFile(logPath), { code: "ENOENT" })
  })

  it("adopts idle Claude, Codex and Hermes sessions and preserves Antigravity, OpenCode, Pi, Copilot and custom process attribution", async t => {
    const bridge = new AcpBridge({ maxProcesses: 4 })
    t.after(() => bridge.close())
    for (const harness of DEFAULT_HARNESSES.slice(2)) {
      const path = join(root, harness.command)
      await writeFile(path, adapter, { mode: 0o700 })
      t.after(() => rm(path))
    }
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
    })
    const traceparent = `00-${"1".repeat(32)}-${"2".repeat(16)}-01`
    for (const harness of DEFAULT_HARNESSES) {
      await bridge.clear()
      const before = (await messages().catch(() => [])).length
      assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
      const idle = (await messages()).slice(before)
      const prepared = idle.find(line => line.command === harness.command && line.method === "session/new")
      const base = request()
      const req = { ...base, harness, modelId: "requested-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1",
        attribution: { ...base.attribution, traceparent } }
      const native = await turn(bridge, req)
      const active = (await messages()).slice(before + idle.length)
      const prompt = active.find(line => line.method === "session/prompt")!
      if (harness.id === "antigravity" || harness.id === "opencode" || harness.id === "pi" || harness.id === "copilot" || harness.id === "custom") {
        assert.equal(prepared, undefined)
        assert.equal(prompt.envSession, req.sessionId)
        assert.equal(prompt.envRun, req.runId)
        assert.equal(prompt.envTrace, traceparent)
        continue
      }
      assert.ok(prepared, `${harness.id} did not create an idle session`)
      assert.equal(native, `native-${prepared.pid}`)
      assert.ok(active.every(line => line.pid === prepared.pid))
      assert.ok(!active.some(line => line.method === "session/new" || line.method === "initialize"))
      if (harness.id === "hermes") {
        assert.deepEqual(prompt.turnContext, { sessionId: req.sessionId, runId: req.runId, traceparent })
      }
    }
  })

  it("pins Hermes model switches to the Moyai gateway on cold and prewarmed turns", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const hermes = DEFAULT_HARNESSES.find(harness => harness.id === "hermes")!
    const executable = join(root, hermes.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const oldLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
    })
    const rejection = join(root, "reject-hermes-model")
    t.after(() => rm(rejection, { force: true }))
    for (const { warm, reject } of [
      { warm: false, reject: false }, { warm: true, reject: false },
      { warm: false, reject: true }, { warm: true, reject: true },
    ]) {
      if (reject) await writeFile(rejection, "")
      if (warm) assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
      const before = (await messages()).length
      const req = { ...request(), harness: hermes, modelId: "anthropic/claude-fable-5",
        gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
      if (reject) {
        await assert.rejects(
          bridge.runTurn(req, root, new AbortController().signal, () => {}),
          /Hermes rejected model selection/,
        )
      } else await turn(bridge, req)
      const active = (await messages()).slice(before)
      const selected = active.find(line => line.method === "session/set_model")!
      assert.equal(selected.model, "custom:anthropic/claude-fable-5")
      assert.equal(selected.customBase, selected.openAiBase)
      assert.equal(active[0].method === "initialize", !warm)
      assert.equal(active.some(line => line.method === "session/prompt"), !reject)
    }
  })

  for (const mode of ["match", "model mismatch", "route mismatch", "unowned route", "new MCP session", "route mismatch retry"] as const) {
    it(`skips the Hermes model switch only for an adopted session on the exact seeded route (${mode})`, async t => {
      const bridge = new AcpBridge()
      t.after(() => bridge.close())
      const hermes = DEFAULT_HARNESSES.find(harness => harness.id === "hermes")!
      const executable = join(root, hermes.command)
      await writeFile(executable, adapter, { mode: 0o700 })
      t.after(() => rm(executable))
      const modelId = "anthropic/claude-fable-5"
      const operatorDir = mode === "unowned route" ? await mkdtemp(join(root, "operator-")) : undefined
      const env = { ACP_TEST_LOG: log, ACP_TEST_HERMES_MODEL: mode, HERMES_MANAGED_DIR: operatorDir }
      const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
      const setEnv = (values: NodeJS.ProcessEnv) => {
        for (const [key, value] of Object.entries(values)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
      setEnv(env)
      t.after(() => setEnv(previousEnv))
      const before = (await messages()).length
      assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
      const idle = (await messages()).slice(before)
      const prepared = idle.find(line => line.command === hermes.command && line.method === "session/new")!
      assert.ok(prepared)
      if (operatorDir) {
        assert.equal(prepared.managedDir, operatorDir)
      } else {
        assert.ok(prepared.managedDir)
        const seed = JSON.parse(await readFile(join(prepared.managedDir, "config.yaml"), "utf8"))
        const provider = seed.model.provider
        assert.match(provider, /^custom:moyai-[0-9a-f-]+$/)
        const route = { base_url: prepared.openAiBase, api_mode: "chat_completions" }
        assert.deepEqual(seed, {
          providers: { [provider.slice("custom:".length)]: route },
          model: { provider, default: modelId, ...route },
        })
      }
      await turn(bridge, {
        ...request(), harness: hermes, modelId,
        gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1",
        ...(mode === "new MCP session" && { gatewayMcpToken: "<MCP_TOKEN>" }),
      })
      const active = (await messages()).slice(before + idle.length)
      if (mode === "route mismatch retry") {
        const warm = active.filter(line => line.pid === prepared.pid)
        const cold = active.filter(line => line.pid !== prepared.pid)
        assert.deepEqual(warm.map(line => line.method), ["moyai/health", "session/set_model"])
        assert.deepEqual(cold.map(line => line.method), ["initialize", "session/new", "session/set_model", "session/prompt"])
        assert.equal(new Set(cold.map(line => line.pid)).size, 1)
        assert.equal(cold.find(line => line.method === "session/set_model")?.model, `custom:${modelId}`)
      } else {
        assert.ok(active.every(line => line.pid === prepared.pid))
        assert.deepEqual(active.map(line => line.method), [
          "moyai/health",
          ...(mode === "new MCP session" ? ["session/new"] : []),
          ...(mode === "match" ? [] : ["session/set_model"]),
          "session/prompt",
        ])
      }
      if (mode !== "match") assert.equal(active.find(line => line.method === "session/set_model")?.model, `custom:${modelId}`)
      await bridge.close()
      if (!operatorDir) await assert.rejects(readFile(join(prepared.managedDir!, "config.yaml")), { code: "ENOENT" })
    })
  }

  for (const mode of ["attach", "refuse", "partial"] as const) it(`configures authorized Slack tools on prepared Claude (${mode})`, async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, mode)
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
    })
    const upstream = createServer(async (request, response) => {
      assert.equal(request.headers.authorization, "Bearer <SLACK_GRANT>")
      if (request.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify(method === "tools/list" ? ["send_message"] : {}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    assert.deepEqual(prepared.mcpNames, [])
    const req = { ...request(), modelId: "anthropic/claude-fable-5", prompt: "check Slack tools",
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      additionalServers: { slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" } } }
    if (mode === "partial") {
      await assert.rejects(bridge.runTurn(req, root, AbortSignal.timeout(3000), () => {}), /MCP/)
    } else {
      const nativeId = await turn(bridge, req, root, JSON.stringify({ tools: ["send_message"], denied: 404 }))
      assert.equal(nativeId, `native-${prepared.pid}`)
    }
    const active = (await messages()).slice(start + idle.length)
    const attachment = active.find(line => line.method === "_moyai/attach_prepared_mcp")
    assert.deepEqual(attachment?.mcpNames, ["slack"])
    assert.equal(attachment?.nativeId, `native-${prepared.pid}`)
    assert.ok(active.every(line => line.pid === prepared.pid))
    assert.ok(!active.some(line => ["initialize", "session/load", "session/new"].includes(line.method)))
    assert.equal(active.some(line => line.method === "session/resume"), mode === "refuse")
    assert.equal(active.some(line => line.method === "session/prompt"), mode !== "partial")
  })

  it("starts a fresh Claude session when the delegated gateway rejects MCP initialize", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "gateway-mcp-"))
    await writeFile(join(workspace, "attach-mcp"), "attach")
    await writeFile(join(workspace, "reject-gateway-mcp"), "")
    await writeFile(join(workspace, "list-attached-tools"), "slack-files")
    let initializations = 0
    const upstream = createServer(async (request, response) => {
      assert.equal(request.method, "POST")
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const { id, method } = JSON.parse(Buffer.concat(chunks).toString())
      if (request.url === "/slack/files") {
        assert.equal(method, "tools/list")
        response.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [{ name: "send_file" }] } }))
        return
      }
      assert.equal(request.url, "/api/internal/gateway/mcp")
      assert.equal(method, "initialize")
      initializations++
      response.writeHead(403).end()
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
    })
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(workspace, false, AbortSignal.timeout(3000)), true)
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const req = { ...request(), modelId: "anthropic/claude-fable-5",
      gatewayBaseUrl: origin + "/api/internal/gateway/v1", gatewayMcpToken: randomUUID(),
      additionalServers: { slack_files: { url: origin + "/slack/files", token: randomUUID() } } }
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(req, workspace, AbortSignal.timeout(5000), event => events.push(event))
    assert.equal(initializations, 2)
    assert.ok(events.some(event => event.type === "status" && /MCP/.test(event.message)))
    assert.deepEqual(events.at(-1), { type: "complete", text: "send_file", blankFinal: false, usage: undefined })
    const active = (await messages()).slice(start)
    const attach = active.find(line => line.method === "_moyai/attach_prepared_mcp")!
    const prompt = active.find(line => line.method === "session/prompt")!
    assert.notEqual(prompt.pid, attach.pid)
    assert.deepEqual(active.find(line => line.pid === prompt.pid && line.method === "session/new")?.mcpNames, ["litellm", "slack_files"])
    await waitForExit(attach.pid)
  })

  it("skips the in-turn _moyai/attach_prepared_mcp when earlyAttachPreparedMcp matched the same runId", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, "attach")
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
    })
    const upstream = createServer(async (request, response) => {
      if (request.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    assert.deepEqual(prepared.mcpNames, [])
    const req = { ...request(), modelId: "anthropic/claude-fable-5", prompt: "hello",
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      additionalServers: { slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" } } }
    const earlyResult = await bridge.earlyAttachPreparedMcp({
      runId: req.runId,
      sessionId: req.sessionId,
      writerEpoch: req.writerEpoch,
      gatewayBaseUrl: req.gatewayBaseUrl,
      slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" },
    })
    assert.equal(earlyResult.attached, true)
    assert.deepEqual(earlyResult.servers, ["slack"])
    const afterEarly = (await messages()).slice(start + idle.length)
    assert.ok(afterEarly.some(line => line.method === "_moyai/attach_prepared_mcp"),
      "early attach should have issued ACP call")
    const nativeId = await turn(bridge, req, root)
    assert.equal(nativeId, `native-${prepared.pid}`)
    const afterTurn = (await messages()).slice(start + idle.length + afterEarly.length)
    assert.ok(!afterTurn.some(line => line.method === "_moyai/attach_prepared_mcp"),
      "in-turn attach_prepared_mcp should be skipped when early attach matched runId")
    assert.ok(afterTurn.some(line => line.method === "session/prompt"),
      "prompt should still be dispatched on the prepared process")
  })

  for (const { refuse, github, refuseDelegation, wake } of [
    { refuse: false }, { refuse: true }, { refuse: false, wake: true }, { refuse: false, github: true }, { refuse: false, github: true, refuseDelegation: true },
  ]) it(
    refuseDelegation ? "disposes prepared MCP when admission-time delegation attachment is refused" :
      github ? "adopts a prepared GitHub-enabled Slack turn with live delegation tools" :
      refuse ? "keeps Slack file tools live when in-flight attachment is refused" :
      wake ? "lets a resumed Slack turn send files, and only send them" :
        "adopts a prepared Slack turn with the same live slack_files registration", async t => {
    const token = randomUUID()
    const upstream = createServer(async (request, response) => {
      if (request.url !== "/api/internal/delegation/first" || request.headers.authorization !== "Bearer " + token) {
        response.writeHead(403).end()
        return
      }
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const { id, method } = JSON.parse(Buffer.concat(chunks).toString())
      assert.equal(method, "tools/list")
      response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [{ name: "open_pull_request" }] } }))
    })
    if (github) {
      await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
      t.after(() => { upstream.closeAllConnections(); upstream.close() })
    }
    const env = { ACP_TEST_LOG: log, MOYAI_ACP_PREWARM: "true", MOYAI_INTERNAL_URL: "http://127.0.0.1:1" }
    const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]))
    Object.assign(process.env, env)
    t.after(() => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })
    const workspaceDir = await mkdtemp(join(root, "slack-workspace-"))
    await writeFile(join(workspaceDir, "attach-mcp"), refuseDelegation ? "refuse-delegation" : refuse ? "gated-refuse" : "attach")
    await writeFile(join(workspaceDir, "list-attached-tools"), github ? "slack-and-delegation" : "slack-files")
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    await app.listen({ host: "127.0.0.1", port: 0 })
    const start = (await messages()).length
    assert.deepEqual((await app.inject({ method: "POST", url: "/acp/prewarm" })).json(), { prewarmed: true })
    const admissionScope = (await app.inject("/activity")).json().turnAdmissionScope
    const req = { ...request(), modelId: "anthropic/claude-fable-5",
      prompt: "Continue the Slack turn", slackToken: randomUUID(), ...(wake && { slackScope: "wake" as const, slackOrigin: true }),
      ...(github && {
        delegation: { url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/internal/delegation/first`, token },
        env: { GH_TOKEN: token, GITHUB_TOKEN: token },
      }),
      gatewayBaseUrl: env.MOYAI_INTERNAL_URL + "/api/internal/gateway/v1" }
    const binding = { runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch, admissionScope }
    const earlyRequest = app.inject({ method: "POST", url: "/acp/prepared-mcp-attach", payload: {
      ...binding, slackToken: req.slackToken, gatewayBaseUrl: req.gatewayBaseUrl,
    } }).then(response => response)
    const submit = () => app.inject({ method: "POST", url: "/turns", payload: req,
      headers: { [RUNNER_TURN_SCOPE_HEADER]: admissionScope, "content-type": RUNNER_SCOPED_TURN_CONTENT_TYPE } }).then(response => response)
    let submitted: ReturnType<typeof submit> | undefined
    if (refuse) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await messages()).slice(start).some(line => line.method === "_moyai/attach_prepared_mcp")) break
        await delay(10)
      }
      assert.ok((await messages()).slice(start).some(line => line.method === "_moyai/attach_prepared_mcp"))
      submitted = submit()
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await app.inject("/activity")).json().activeTurns === 1) break
        await delay(10)
      }
      assert.equal((await app.inject("/activity")).json().activeTurns, 1)
      await writeFile(join(workspaceDir, "release-attach"), "")
    }
    const early = await earlyRequest
    assert.equal(early.statusCode, 200)
    assert.deepEqual(early.json(), refuse ? { attached: false, servers: [] } : { attached: true, servers: ["slack", "slack_files"] })
    const response = await (submitted ?? submit())
    assert.equal(response.statusCode, 200)
    const events = response.body.trim().split("\n").map(line => RunnerStreamEventSchema.parse(JSON.parse(line)))
    assert.ok(events.some(event => event.type === "prepared_mcp_prompt"))
    assert.equal(events.at(-1)?.type, "complete")
    const slackFiles = wake ? "send_file" : "download_file,download_profile_picture,send_file"
    assert.equal(events.find(event => event.type === "complete")?.text,
      github ? slackFiles + ",open_pull_request" : slackFiles)
    const active = (await messages()).slice(start)
    const attached = active.filter(line => line.method === "_moyai/attach_prepared_mcp")
    assert.equal(attached.length, refuse ? 1 : 2)
    assert.deepEqual(attached[0]?.mcpNames, ["slack", "slack_files"])
    if (!refuse) {
      assert.deepEqual(attached[1]?.mcpNames, ["slack", "slack_files", "wait", ...(github ? ["moyai"] : [])])
      assert.equal(attached[1]?.pid, attached[0]?.pid)
    }
    const promptPid = active.find(line => line.method === "session/prompt")?.pid
    assert.ok(promptPid)
    assert.equal(promptPid === attached[0]?.pid, !refuse && !refuseDelegation)
    if (refuseDelegation) await waitForExit(attached[0]!.pid)
  })

  it("disposes the early-attached prepared entry when runId differs, routing the turn to a fresh process", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, "attach")
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
    })
    const upstream = createServer(async (request, response) => {
      if (request.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    const req = request()
    await bridge.earlyAttachPreparedMcp({
      runId: "abandoned-turn",  // differs from req.runId ("first")
      sessionId: req.sessionId,
      writerEpoch: req.writerEpoch,
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" },
    })
    await turn(bridge, req, root)
    const active = (await messages()).slice(start + idle.length)
    assert.ok(!active.some(line => line.pid === prepared.pid && line.method === "session/prompt"),
      "prewarmed process must not receive prompt after runId mismatch")
    assert.ok(active.some(line => line.pid !== prepared.pid && line.method === "session/prompt"),
      "a fresh process should receive the prompt instead")
    await waitForExit(prepared.pid)
  })

  it("stops waiting for a stalled early attach after earlyAttachTurnWaitMs and prompts on a fresh process", async t => {
    const bridge = new AcpBridge({ earlyAttachTurnWaitMs: 200 })
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, "gated")  // the fake adapter never replies: release-attach is never written
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
    })
    const upstream = createServer(async (request, response) => {
      if (request.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    const slack = { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" }
    const req = { ...request(), gatewayBaseUrl: origin + "/api/internal/gateway/v1", additionalServers: { slack } }
    const early = bridge.earlyAttachPreparedMcp({
      runId: req.runId,
      sessionId: req.sessionId,
      writerEpoch: req.writerEpoch,
      gatewayBaseUrl: req.gatewayBaseUrl,
      slack,
    })
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await messages()).slice(start + idle.length).some(line => line.method === "_moyai/attach_prepared_mcp")) break
      await delay(10)
    }
    const turnStartedAt = performance.now()
    await turn(bridge, req, root)
    assert.ok(performance.now() - turnStartedAt < 8_000,
      "the turn must fall back within earlyAttachTurnWaitMs, not the 10s early attach disposal deadline")
    assert.deepEqual(await early, { attached: false, servers: [] })
    const active = (await messages()).slice(start + idle.length)
    assert.ok(!active.some(line => line.pid === prepared.pid && line.method === "session/prompt"),
      "prewarmed process must not receive prompt while its attach is stalled")
    assert.ok(active.some(line => line.pid !== prepared.pid && line.method === "session/prompt"),
      "a fresh process should receive the prompt instead")
    await waitForExit(prepared.pid)
  })

  for (const [rejection, cleanup] of [["early_attach_timeout", "clear"], ["early_attach_mismatch", "close"]] as const) {
    it(`${rejection} falls back with background disposal and ${cleanup} waits for it`, { timeout: 15_000 }, async t => {
      const bridge = new AcpBridge({ maxProcesses: 1 })
      const exporter = new InMemorySpanExporter()
      const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
      provider.register()
      let markInitialized!: () => void
      let markCleanupStarted!: () => void
      let releaseCleanup!: () => void
      const upstreamInitialized = new Promise<void>(resolve => { markInitialized = resolve })
      const cleanupStarted = new Promise<void>(resolve => { markCleanupStarted = resolve })
      const cleanupReleased = new Promise<void>(resolve => { releaseCleanup = resolve })
      let cleanupFinished = false
      const upstream = createServer(async (request, response) => {
        if (request.method === "DELETE") {
          response.once("close", () => { cleanupFinished = true })
          markCleanupStarted()
          await cleanupReleased
          response.writeHead(204).end()
          return
        }
        request.resume()
        response.writeHead(200, { "mcp-session-id": "slack", "content-type": "application/json" }).end("{}")
        markInitialized()
      })
      const previous = process.env.ACP_TEST_LOG
      process.env.ACP_TEST_LOG = log
      t.after(async () => {
        releaseCleanup()
        upstream.closeAllConnections()
        upstream.close()
        await bridge.close()
        await provider.shutdown()
        trace.disable()
        if (previous === undefined) delete process.env.ACP_TEST_LOG
        else process.env.ACP_TEST_LOG = previous
      })
      const workspace = await mkdtemp(join(root, "stalled-attach-"))
      await writeFile(join(workspace, "attach-mcp"), "gated-cleanup")
      await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
      const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
      const start = (await messages()).length
      assert.equal(await bridge.prewarm(workspace, false, t.signal), true)
      const prepared = (await messages()).slice(start).find(line => line.method === "session/new")!
      const slack = { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" }
      let turnStartedAt = 0
      let setupMs: number | undefined
      let cleanupFinishedAtPrompt: boolean | undefined
      const req = {
        ...request(), gatewayBaseUrl: origin + "/api/internal/gateway/v1", additionalServers: { slack },
        ...(rejection === "early_attach_mismatch" && {
          history: [{ role: "user" as const, content: "Earlier request" }], priorContext: "handoff" as const,
        }),
        onPromptStart: () => {
          setupMs = Math.round(performance.now() - turnStartedAt)
          cleanupFinishedAtPrompt = cleanupFinished
        },
      }
      const early = bridge.earlyAttachPreparedMcp({
        runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch, gatewayBaseUrl: req.gatewayBaseUrl, slack,
      })
      await upstreamInitialized
      turnStartedAt = performance.now()
      const native = await turn(bridge, req, workspace)
      t.diagnostic(`${rejection}: harness setup ${setupMs} ms; MCP DELETE finished at prompt: ${cleanupFinishedAtPrompt}`)
      assert.ok(native && native !== `native-${prepared.pid}`, "a fresh process must receive the prompt")
      assert.equal(cleanupFinishedAtPrompt, false, "the prompt must not wait for MCP DELETE")
      // Neither fallback waits on the stalled attach: a fresh adapter is ready sooner.
      assert.ok(setupMs !== undefined && setupMs < 2_000)
      const acp = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.acp")
      assert.equal(acp?.attributes["moyai.acp.prewarm.rejection"], rejection)
      await cleanupStarted
      let cleaned = false
      const cleaning = bridge[cleanup]().then(() => { cleaned = true })
      await delay(20)
      assert.equal(cleaned, false, `${cleanup} must wait for the background disposal`)
      releaseCleanup()
      await cleaning
      assert.deepEqual(await early, { attached: false, servers: [] })
      await waitForExit(prepared.pid)
    })
  }

  it("awaits a detached restored adapter and skips preparation until disposal finishes", async t => {
    const bridge = new AcpBridge({ maxProcesses: 1 })
    const workspace = await mkdtemp(join(root, "disposing-restore-"))
    const req = {
      ...request(), nativeSessionId: "restored-native", gatewayBaseUrl: "http://127.0.0.1:1/api/internal/gateway/v1",
    }
    let releaseCleanup!: () => void
    const cleanup = new Promise<void>(resolve => { releaseCleanup = resolve })
    let markCleanupStarted!: () => void
    const cleanupStarted = new Promise<void>(resolve => { markCleanupStarted = resolve })
    const closeRelay = AcpRelaySession.prototype.close
    t.mock.method(AcpRelaySession.prototype, "close", async function (this: AcpRelaySession) {
      markCleanupStarted()
      await cleanup
      await closeRelay.call(this)
    })
    t.after(async () => {
      releaseCleanup()
      await bridge.close()
    })
    const start = (await messages()).length
    await bridge.prepareRestoredResume(req, workspace, false, t.signal)
    assert.equal((await messages()).slice(start).filter(line => line.method === "initialize").length, 1)
    const disposing = bridge.discardRestoredResume(req.runId)
    await cleanupStarted
    let discarded = false
    const discardAgain = bridge.discardRestoredResume(req.runId).then(() => { discarded = true })
    const next = { ...req, runId: "next" }
    await bridge.discardRestoredResume(next.runId)
    assert.equal(discarded, false)

    await bridge.prepareRestoredResume(next, workspace, false, t.signal)
    assert.equal(await bridge.prewarm(workspace, false, t.signal), false)
    assert.equal((await messages()).slice(start).filter(line => line.method === "initialize").length, 1)
    releaseCleanup()
    await Promise.all([disposing, discardAgain])
    assert.equal(discarded, true)
    await bridge.prepareRestoredResume(next, workspace, false, t.signal)
    assert.equal((await messages()).slice(start).filter(line => line.method === "initialize").length, 2)
  })

  it("falls back to a fresh Slack turn with live slack_files while early attach is stalled", async t => {
    const env = { ACP_TEST_LOG: log, MOYAI_ACP_PREWARM: "true", MOYAI_ACP_EARLY_ATTACH_TURN_WAIT_MS: "200",
      MOYAI_INTERNAL_URL: "http://127.0.0.1:1" }
    const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]))
    Object.assign(process.env, env)
    t.after(() => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })
    const workspaceDir = await mkdtemp(join(root, "slack-workspace-"))
    await writeFile(join(workspaceDir, "attach-mcp"), "gated")
    await writeFile(join(workspaceDir, "list-attached-tools"), "slack-files")
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    await app.listen({ host: "127.0.0.1", port: 0 })
    const start = (await messages()).length
    assert.deepEqual((await app.inject({ method: "POST", url: "/acp/prewarm" })).json(), { prewarmed: true })
    const admissionScope = (await app.inject("/activity")).json().turnAdmissionScope
    const req = { ...request(), modelId: "anthropic/claude-fable-5",
      prompt: "Continue the Slack turn", slackToken: randomUUID(),
      gatewayBaseUrl: env.MOYAI_INTERNAL_URL + "/api/internal/gateway/v1" }
    const early = app.inject({ method: "POST", url: "/acp/prepared-mcp-attach", payload: {
      runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch, admissionScope,
      slackToken: req.slackToken, gatewayBaseUrl: req.gatewayBaseUrl,
    } }).then(response => response)
    const earlyAttachCall = async () => (await messages()).slice(start).find(line => line.method === "_moyai/attach_prepared_mcp")
    for (let attempt = 0; attempt < 100 && !await earlyAttachCall(); attempt++) await delay(10)
    const stalled = await earlyAttachCall()
    assert.ok(stalled)
    assert.deepEqual(stalled.mcpNames, ["slack", "slack_files"])

    const turnStartedAt = performance.now()
    const response = await app.inject({ method: "POST", url: "/turns", payload: req,
      headers: { [RUNNER_TURN_SCOPE_HEADER]: admissionScope, "content-type": RUNNER_SCOPED_TURN_CONTENT_TYPE } })
    const elapsedMs = Math.round(performance.now() - turnStartedAt)
    assert.ok(elapsedMs < 8_000, `Slack turn took ${elapsedMs}ms instead of falling back before the 10s attach deadline`)
    assert.deepEqual((await early).json(), { attached: false, servers: [] })
    assert.equal(response.statusCode, 200)
    const events = response.body.trim().split("\n").map(line => RunnerStreamEventSchema.parse(JSON.parse(line)))
    assert.ok(events.some(event => event.type === "prepared_mcp_prompt"))
    assert.equal(events.at(-1)?.type, "complete")
    assert.equal(events.find(event => event.type === "complete")?.text, "download_file,download_profile_picture,send_file")
    const prompts = (await messages()).slice(start).filter(line => line.method === "session/prompt")
    assert.equal(prompts.length, 1)
    assert.notEqual(prompts[0]?.pid, stalled.pid)
    await waitForExit(stalled.pid)
  })

  it("emits prepared_mcp_prompt on the fresh ACP fallback when early-attach is rejected (runId mismatch)", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, "attach")
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
    })
    const upstream = createServer(async (request, response) => {
      if (request.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    const req = request()
    await bridge.earlyAttachPreparedMcp({
      runId: "abandoned-turn",
      sessionId: req.sessionId,
      writerEpoch: req.writerEpoch,
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" },
    })
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
    assert.ok(events.some(event => event.type === "prepared_mcp_prompt"),
      "fresh ACP fallback must emit prepared_mcp_prompt at prompt dispatch")
    assert.deepEqual(events.at(-1), { type: "complete", text: req.prompt, blankFinal: false, usage: undefined })
    const active = (await messages()).slice(start + idle.length)
    assert.ok(!active.some(line => line.pid === prepared.pid && line.method === "session/prompt"),
      "prewarmed process must not receive prompt after runId mismatch")
    assert.ok(active.some(line => line.pid !== prepared.pid && line.method === "session/prompt"),
      "a fresh process must receive the prompt on the fallback path")
    await waitForExit(prepared.pid)
  })

  it("disposes the early-attached prepared entry when authorization inputs differ from the arriving turn", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, "attach")
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
    })
    const upstream = createServer(async (request, response) => {
      if (request.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    const req = { ...request(), modelId: "anthropic/claude-fable-5",
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      additionalServers: { slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT_B>" } } }
    // Early attach uses token A; the arriving turn presents token B (same runId/session/epoch, different auth).
    await bridge.earlyAttachPreparedMcp({
      runId: req.runId,
      sessionId: req.sessionId,
      writerEpoch: req.writerEpoch,
      gatewayBaseUrl: req.gatewayBaseUrl,
      slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT_A>" },
    })
    await turn(bridge, req, root)
    const active = (await messages()).slice(start + idle.length)
    assert.ok(!active.some(line => line.pid === prepared.pid && line.method === "session/prompt"),
      "prewarmed process must not receive prompt when slack authorization differs")
    assert.ok(active.some(line => line.pid !== prepared.pid && line.method === "session/prompt"),
      "a fresh process should receive the prompt instead")
    await waitForExit(prepared.pid)
  })

  it("disposes the early-attached prepared entry when writer epoch differs (rejection cleanup)", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, "attach")
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
    })
    const upstream = createServer(async (request, response) => {
      if (request.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    const req = { ...request(), modelId: "anthropic/claude-fable-5",
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      additionalServers: { slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" } } }
    // Simulate: early attach bound to writerEpoch 1, but the admitted turn has writerEpoch 2.
    // This models a run being rejected server-side and resubmitted with a rotated epoch.
    await bridge.earlyAttachPreparedMcp({
      runId: req.runId,
      sessionId: req.sessionId,
      writerEpoch: req.writerEpoch + 1,  // epoch mismatch
      gatewayBaseUrl: req.gatewayBaseUrl,
      slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" },
    })
    await turn(bridge, req, root)
    const active = (await messages()).slice(start + idle.length)
    assert.ok(!active.some(line => line.pid === prepared.pid && line.method === "session/prompt"),
      "prewarmed process must not receive prompt when writer epoch differs")
    assert.ok(active.some(line => line.pid !== prepared.pid && line.method === "session/prompt"),
      "a fresh process should receive the prompt after disposing the tainted entry")
    await waitForExit(prepared.pid)
  })

  it("cancelEarlyAttach disposes the prepared entry and reports disposed:true; a subsequent turn spawns fresh", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, "attach")
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
    })
    const upstream = createServer(async (request, response) => {
      if (request.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    const req = { ...request(), modelId: "anthropic/claude-fable-5",
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      additionalServers: { slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" } } }
    // Fire early attach so the prepared entry is tainted, then cancel (simulating server-side failure).
    const attached = await bridge.earlyAttachPreparedMcp({
      runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch,
      gatewayBaseUrl: req.gatewayBaseUrl,
      slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" },
    })
    assert.ok(attached.attached, "early attach should succeed on the prepared entry")
    const cancelled = await bridge.cancelEarlyAttach({
      runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch,
    })
    assert.ok(cancelled.disposed, "cancelEarlyAttach must dispose the prepared entry")
    // A second cancel with the same params must be a no-op (entry already gone).
    const second = await bridge.cancelEarlyAttach({
      runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch,
    })
    assert.ok(!second.disposed, "second cancel is a no-op after the entry is gone")
    // The prewarmed process should exit after dispose.
    await waitForExit(prepared.pid)
    // A subsequent turn spawns a fresh process and receives the prompt.
    await turn(bridge, req, root)
    const active = (await messages()).slice(start + idle.length)
    assert.ok(!active.some(line => line.pid === prepared.pid && line.method === "session/prompt"),
      "disposed prepared process must not receive a prompt")
    assert.ok(active.some(line => line.pid !== prepared.pid && line.method === "session/prompt"),
      "fresh process must receive the prompt after cancel")
  })

  // In production the attach is a serial gateway MCP handshake (initialize, initialized,
  // tools/list and follow-up lists) that takes about 6s at the median when nothing cuts it short.
  for (const [name, heldMs, attached] of [
    ["keeps the prepared process when the early attach takes as long as a slow gateway handshake", 6_000, true],
    ["disposes the prepared process when the adapter hangs through the early attach deadline", 10_000, false],
  ] as const) it(name, { timeout: 30_000 }, async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    const release = join(root, "release-attach")
    await writeFile(flag, "gated")
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
      await rm(release, { force: true })
    })
    const upstream = createServer(async (request, response) => {
      if (request.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const req = request()
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const pending = bridge.earlyAttachPreparedMcp({
      runId: req.runId,
      sessionId: req.sessionId,
      writerEpoch: req.writerEpoch,
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" },
    })
    t.mock.timers.tick(heldMs)
    await writeFile(release, "")
    const result = await pending
    assert.equal(result.attached, attached)
    assert.deepEqual(result.servers, attached ? ["slack"] : [])
  })

  it("cancelEarlyAttach before earlyAttachPreparedMcp blocks the attach but leaves the prepared entry alive", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, "attach")
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await rm(flag)
    })
    const upstream = createServer(async (req, response) => {
      if (req.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    const req = { ...request(), modelId: "anthropic/claude-fable-5",
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      additionalServers: { slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" } } }
    // Cancel BEFORE early attach fires (simulates DELETE arriving before POST at the runner).
    const preCancel = await bridge.cancelEarlyAttach({
      runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch,
    })
    assert.ok(!preCancel.disposed, "pre-cancel must not dispose entry when no earlyAttach is set yet")
    // Now fire the early attach — the cancellation set must block it.
    const attached = await bridge.earlyAttachPreparedMcp({
      runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch,
      gatewayBaseUrl: req.gatewayBaseUrl,
      slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" },
    })
    assert.ok(!attached.attached, "earlyAttachPreparedMcp must return not-attached after pre-cancel")
    // The prepared entry must still be alive (pre-cancel does not dispose an untainted entry).
    // A subsequent turn uses it normally via the in-turn attach path.
    await turn(bridge, req, root)
    const active = (await messages()).slice(start + idle.length)
    assert.ok(active.some(line => line.pid === prepared.pid && line.method === "session/prompt"),
      "prepared process must still receive prompt after pre-cancel blocked only the early attach")
  })

  it("cancelEarlyAttach during in-flight ACP call disposes the prepared entry after the call completes", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const flag = join(root, "attach-mcp")
    await writeFile(flag, "gated")
    const release = join(root, "release-attach")
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await Promise.all([rm(flag), rm(release, { force: true })])
    })
    const upstream = createServer(async (req, response) => {
      if (req.method === "DELETE") { response.writeHead(204).end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const { method } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === "initialize") response.setHeader("mcp-session-id", "slack")
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const start = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    const req = { ...request(), modelId: "anthropic/claude-fable-5",
      gatewayBaseUrl: origin + "/api/internal/gateway/v1",
      additionalServers: { slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" } } }
    const attachPromise = bridge.earlyAttachPreparedMcp({
      runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch,
      gatewayBaseUrl: req.gatewayBaseUrl,
      slack: { url: origin + "/slack/mcp", token: "<SLACK_GRANT>" },
    })
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await messages()).slice(start).some(line => line.method === "_moyai/attach_prepared_mcp")) break
      await delay(10)
    }
    assert.ok((await messages()).slice(start).some(line => line.method === "_moyai/attach_prepared_mcp"))
    let acknowledged = false
    const cancellation = bridge.cancelEarlyAttach({
      runId: req.runId, sessionId: req.sessionId, writerEpoch: req.writerEpoch,
    }).then(result => { acknowledged = true; return result })
    await new Promise(resolve => setImmediate(resolve))
    const acknowledgedBeforeAttach = acknowledged
    await writeFile(release, "")
    assert.equal(acknowledgedBeforeAttach, false, "cancel must not acknowledge while the adapter is attaching")
    assert.deepEqual(await cancellation, { disposed: true })
    assert.throws(() => process.kill(prepared.pid, 0), { code: "ESRCH" })
    const attached = await attachPromise
    assert.ok(!attached.attached, "earlyAttachPreparedMcp must return not-attached after in-flight cancel")
    // Prepared process exits because the post-ACP check disposed it.
    await waitForExit(prepared.pid)
    // A subsequent turn spawns a fresh process.
    await turn(bridge, req, root)
    const active = (await messages()).slice(start + idle.length)
    assert.ok(!active.some(line => line.pid === prepared.pid && line.method === "session/prompt"),
      "disposed prepared process must not receive a prompt")
    assert.ok(active.some(line => line.pid !== prepared.pid && line.method === "session/prompt"),
      "fresh process must receive the prompt after in-flight cancel")
  })

  it("creates an MCP session on the already warm Hermes process instead of resuming the idle session", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const hermes = DEFAULT_HARNESSES.find(harness => harness.id === "hermes")!
    const executable = join(root, hermes.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const oldLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    const start = (await messages()).length
    try {
      assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    } finally {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
    }
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === hermes.command && line.method === "session/new")
    assert.ok(prepared)
    assert.deepEqual(prepared.mcpNames, [])
    await turn(bridge, { ...request(), harness: hermes, modelId: "gpt-5.4",
      gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1", gatewayMcpToken: "<MCP_TOKEN>" })
    const active = (await messages()).slice(start + idle.length)
    const setup = active.find(line => line.method === "session/new")
    assert.ok(setup, "Hermes needs a new session to receive MCP servers")
    assert.deepEqual(setup.mcpNames, ["litellm"])
    assert.ok(active.every(line => line.pid === prepared.pid))
    assert.ok(!active.some(line => ["initialize", "session/resume", "session/load"].includes(line.method)))
    assert.ok(active.some(line => line.method === "session/prompt"))
  })

  it("claims a prepared Hermes process and leases GitHub credentials for the turn", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const hermes = DEFAULT_HARNESSES.find(harness => harness.id === "hermes")!
    const executable = join(root, hermes.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const start = (await messages()).length
    const oldLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    try {
      assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    } finally {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
    }
    const idle = (await messages()).slice(start)
    const prepared = idle.find(line => line.command === hermes.command && line.method === "session/new")
    assert.ok(prepared)
    const req = request()
    await turn(bridge, { ...req, harness: hermes, modelId: "gpt-5.4", gatewayModelMetadata: { nonChat: [] },
      env: { ...req.env, GH_TOKEN: "<GITHUB_TOKEN>" } })
    const prompt = (await messages()).slice(start + idle.length).find(line => line.method === "session/prompt")
    assert.ok(prompt)
    assert.equal(prompt.pid, prepared.pid)
    assert.ok("hasGitCredentials" in prompt && prompt.hasGitCredentials === true)
    assert.ok("usesGatewayRelay" in prompt && prompt.usesGatewayRelay === true)
  })

  it("separates ACP phases without splitting a word around a tool result", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    const req = { ...request(), prompt: "segmented", env: { ACP_TEST_LOG: join(root, "phases.log") } }
    await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.filter(e => e.type === "delta").map(e => e.text), ["Running tests.", "Ren", "amed the file."])
    const complete = events.at(-1)
    assert.deepEqual(complete, {
      type: "complete", text: "Running tests.\n\nRenamed the file.",
      segments: ["Running tests.", "Renamed the file."], blankFinal: false, usage: undefined,
    })
    assert.deepEqual(RunnerStreamEventSchema.parse(complete), complete)
  })

  it("does not store an empty ACP phase as an answer", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    const req = { ...request(), prompt: "tool only", env: { ACP_TEST_LOG: join(root, "phases.log") } }
    await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.at(-1), { type: "complete", text: "", blankFinal: false, usage: undefined })
  })

  it("keeps Claude Code notices out of the streamed answer", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    for (const [prompt, answer] of [["notice then answer", "The check passed."], ["notice only", ""]]) {
      const events: RunnerStreamEvent[] = []
      const req = { ...request(), prompt, streamMessages: true }
      await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
      const textEvents = events.filter(e => e.type === "delta" || e.type === "message" || e.type === "complete")
      assert.deepEqual(textEvents, [
        ...(answer ? [{ type: "delta", text: answer }, { type: "message", text: answer }] : []),
        { type: "complete", text: answer, blankFinal: false, usage: undefined },
      ])
    }
  })

  it("marks a dropped invisible reply after a progress message as blank", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    const req = { ...request(), prompt: "silent answer", streamMessages: true, env: { ACP_TEST_LOG: join(root, "phases.log") } }
    await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.filter(e => e.type === "message").map(e => e.text), ["Checking."])
    assert.deepEqual(events.at(-1), { type: "complete", text: "Checking.", blankFinal: true, usage: undefined })
  })

  it("treats Claude Code's blank-reply placeholder as a blank answer", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const run = async (chunks: [string | null, string][], harness = claude) => {
      const events: RunnerStreamEvent[] = []
      const req = { ...request(), harness, prompt: "chunks:" + JSON.stringify(chunks), streamMessages: true, env: { ACP_TEST_LOG: join(root, "placeholder.log") } }
      await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
      const complete = events.at(-1)
      assert.ok(complete?.type === "complete")
      return {
        deltas: events.filter(e => e.type === "delta").map(e => e.text),
        messages: events.filter(e => e.type === "message").map(e => e.text),
        text: complete.text, blankFinal: complete.blankFinal,
      }
    }
    assert.deepEqual(await run([["\nNo resp", "a"], ["onse requested.", "a"]]),
      { deltas: [], messages: [], text: "", blankFinal: true })
    assert.deepEqual(await run([["Checking.", "a"], ["No response requested.", "b"]]),
      { deltas: ["Checking."], messages: ["Checking."], text: "Checking.", blankFinal: true })
    // A trailing tool call does not turn the earlier note into the answer.
    assert.deepEqual(await run([["Checking.", "a"], ["No response requested.", "b"], [null, "tool"]]),
      { deltas: ["Checking."], messages: ["Checking."], text: "Checking.", blankFinal: true })
    // Real answers that share the opening words are kept whole.
    assert.deepEqual(await run([["No", "a"], [" response requested.", "a"], [" CI is green.", "a"]]),
      { deltas: ["No response requested. CI is green."], messages: ["No response requested. CI is green."],
        text: "No response requested. CI is green.", blankFinal: false })
    assert.deepEqual(await run([["No", "a"]]), { deltas: ["No"], messages: ["No"], text: "No", blankFinal: false })
    // A failed or stopped turn still streams a held short answer once, but not the placeholder.
    for (const exit of ["fail", "cancel"]) {
      for (const [prompt, deltas] of [["No", ["No"]], ["No response requested.", []]] as const) {
        const events: RunnerStreamEvent[] = []
        const controller = new AbortController()
        const req = { ...request(), prompt: `chunk-then-${exit}:${prompt}`, env: { ACP_TEST_LOG: join(root, "placeholder.log") } }
        await assert.rejects(bridge.runTurn(req, root, controller.signal, event => {
          events.push(event)
          if (event.type === "plan") controller.abort()
        }), exit === "cancel" ? { name: "AbortError" } : /fixture failed/)
        assert.deepEqual(events.filter(e => e.type === "delta").map(e => e.text), deltas)
      }
    }
    // Only Claude Code writes the placeholder.
    assert.equal((await run([["No response requested.", "a"]], codex)).text, "No response requested.")
  })

  it("completes Codex turns with only the final message, with or without a tool boundary", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    for (const [prompt, segments] of [
      ["segmented", ["Running tests.", "Renamed the file."]],
      ["codex messages", ["Checking.", "CLONE_PROBE_OK"]],
      ["codex trailing tool", ["Checking.", "CLONE_PROBE_OK"]],
      ["progress only", ["Step 1.", "Step 2."]],
    ] as const) {
      const events: RunnerStreamEvent[] = []
      const req = { ...request(), harness: codex, prompt, env: { ACP_TEST_LOG: join(root, "codex-phases.log") } }
      await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
      assert.equal(events.filter(e => e.type === "delta").map(e => e.text).join(""), segments.join(""))
      assert.deepEqual(events.at(-1), { type: "complete", text: segments.at(-1), segments, blankFinal: false, usage: undefined })
    }
  })

  it("joins multiple pre-tool notes without marking the last note as a final segment", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    const req = { ...request(), prompt: "progress only", env: { ACP_TEST_LOG: join(root, "phases.log") } }
    await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.at(-1), { type: "complete", text: "Step 1.\n\nStep 2.", blankFinal: false, usage: undefined })
  })

  it("probes before a warm prompt and replaces the adapter for model, credentials and harness changes", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const req = request()
    const before = (await messages()).length
    const nativeSessionId = await turn(bridge, req)
    const initial = (await messages()).slice(before)
    assert.deepEqual(initial.map(line => line.method), ["initialize", "session/new", "session/set_model", "session/prompt"])
    const resumed = { ...req, runId: "follow-up", nativeSessionId }
    await turn(bridge, resumed)
    assert.deepEqual((await messages()).slice(before + initial.length).map(line => [line.method, line.pid]), [
      ["moyai/health", initial[0].pid], ["session/prompt", initial[0].pid],
    ])
    for (const change of [
      { modelId: "other" },
      { gatewayApiKey: "<ROTATED_API_KEY>" },
      { harness: codex, nativeSessionId: null },
    ]) {
      const priorPid = (await messages()).at(-1)!.pid
      await turn(bridge, { ...resumed, ...change })
      assert.notEqual((await messages()).at(-1)!.pid, priorPid)
      await waitForExit(priorPid)
    }
  })

  it("adopts a credential-free idle adapter even when the first turn does not have a computer grant", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const oldLog = process.env.ACP_TEST_LOG
    const oldTimeout = process.env.MCP_TOOL_TIMEOUT
    process.env.ACP_TEST_LOG = log
    process.env.MCP_TOOL_TIMEOUT = "180000"
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
      if (oldTimeout === undefined) delete process.env.MCP_TOOL_TIMEOUT
      else process.env.MCP_TOOL_TIMEOUT = oldTimeout
    })
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, true, t.signal), true)
    assert.equal(await bridge.prewarm(root, true, t.signal), false)
    const idle = (await messages()).slice(before)
    const preparedClaude = idle.filter(line => line.command === claude.command)
    assert.deepEqual(preparedClaude.map(line => line.method), ["initialize", "_providers/models", "session/new"])
    const preparedCodex = idle.filter(line => line.command === codex.command)
    assert.deepEqual(preparedCodex.map(line => line.method), ["initialize", "session/new"])
    const nativeSessionId = await turn(bridge, req)
    await turn(bridge, { ...req, runId: "follow-up", nativeSessionId })
    const active = (await messages()).slice(before + idle.length)
    assert.deepEqual(active.map(line => line.method), ["moyai/health", "session/set_model",
      "session/prompt", "moyai/health", "session/prompt"])
    assert.ok(active.every(line => line.pid === preparedClaude[0].pid))
    await waitForExit(preparedCodex[0].pid)
  })

  it("dispatches the default Claude model on its prepared session without a model switch", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const env = { ACP_TEST_LOG: log, MOCK_CONFIG_OPTIONS: "1" }
    for (const [key, value] of Object.entries(env)) {
      const previous = process.env[key]
      process.env[key] = value
      t.after(() => {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      })
    }
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = await messages()
    const prepared = idle.filter(line => line.command === claude.command && line.method === "session/new").at(-1)!
    const base = request()
    await turn(bridge, { ...base, modelId: "anthropic/claude-fable-5", env,
      gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" })
    const active = (await messages()).slice(idle.length)
    assert.deepEqual(active.map(line => line.method), ["moyai/health", "session/prompt"])
    assert.ok(active.every(line => line.pid === prepared.pid))
  })

  it("defaults Claude effort on prewarm and claim without overriding caller or runner settings", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const oldLog = process.env.ACP_TEST_LOG
    const oldEffort = process.env.CLAUDE_CODE_EFFORT_LEVEL
    process.env.ACP_TEST_LOG = log
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
      if (oldEffort === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL
      else process.env.CLAUDE_CODE_EFFORT_LEVEL = oldEffort
    })

    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(before)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    assert.equal(prepared.claudeEffort, "medium")
    assert.equal(idle.find(line => line.command === codex.command && line.method === "session/new")?.claudeEffort, undefined)
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    await turn(bridge, req)
    const claimed = (await messages()).at(-1)!
    assert.equal(claimed.pid, prepared.pid)
    assert.equal(claimed.claudeEffort, "medium")

    process.env.CLAUDE_CODE_EFFORT_LEVEL = "low"
    await turn(bridge, request())
    assert.equal((await messages()).at(-1)?.claudeEffort, "low")
    const explicit = request()
    await turn(bridge, { ...explicit, env: { ...explicit.env, CLAUDE_CODE_EFFORT_LEVEL: "high" } })
    assert.equal((await messages()).at(-1)?.claudeEffort, "high")
  })

  it("disables Claude auto-memory on prewarm and claim without overriding turn or runner settings", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const key = "CLAUDE_CODE_DISABLE_AUTO_MEMORY"
    const oldLog = process.env.ACP_TEST_LOG
    const oldAutoMemory = process.env[key]
    process.env.ACP_TEST_LOG = log
    delete process.env[key]
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
      if (oldAutoMemory === undefined) delete process.env[key]
      else process.env[key] = oldAutoMemory
    })

    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(before)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")!
    assert.equal(prepared.claudeAutoMemoryDisabled, "1")
    assert.equal(idle.find(line => line.command === codex.command && line.method === "session/new")?.claudeAutoMemoryDisabled, undefined)
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    await turn(bridge, req)
    const claimed = (await messages()).at(-1)!
    assert.equal(claimed.pid, prepared.pid)
    assert.equal(claimed.claudeAutoMemoryDisabled, "1")

    process.env[key] = "0"
    await turn(bridge, request())
    assert.equal((await messages()).at(-1)?.claudeAutoMemoryDisabled, "0")

    process.env[key] = "1"
    const explicit = request()
    await turn(bridge, { ...explicit, env: { ...explicit.env, [key]: "0" } })
    assert.equal((await messages()).at(-1)?.claudeAutoMemoryDisabled, "0")
  })

  it("adopts prepared adapter for a no-grant turn under the uniform 900 s Claude default", async t => {
    // Before fix: prewarm(computer=true) → prepared env has MCP_TOOL_TIMEOUT="900000".
    // A no-grant turn spawned with computer=false → no MCP_TOOL_TIMEOUT in expected env.
    // prewarmEnvironmentMismatch returned "mcp_timeout_mismatch" → cold start.
    // After fix: uniform Claude default injects MCP_TOOL_TIMEOUT="900000" for all claude-code
    // turns regardless of computer grant, so prewarm and claim envs match → prewarmed.
    const bridge = new AcpBridge({ maxProcesses: 2 })
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const oldLog = process.env.ACP_TEST_LOG
    const oldTimeout = process.env.MCP_TOOL_TIMEOUT
    process.env.ACP_TEST_LOG = log
    delete process.env.MCP_TOOL_TIMEOUT
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
      if (oldTimeout !== undefined) process.env.MCP_TOOL_TIMEOUT = oldTimeout
    })
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    assert.equal(await bridge.prewarm(root, true, t.signal), true)
    const idle = await messages()
    const prepared = idle.filter(line => line.command === claude.command).at(-1)!
    assert.equal(prepared.mcpToolTimeout, "900000")
    await turn(bridge, req)
    const active = (await messages()).slice(idle.length)
    const acp = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.acp")!
    assert.equal(acp.attributes["moyai.acp.cache.outcome"], "prewarmed",
      "no-grant turn must adopt the prepared adapter under the uniform 900 s Claude default")
    assert.equal(acp.attributes["moyai.acp.prewarm.rejection"], undefined)
    assert.ok(active.every(line => line.pid === prepared.pid && line.mcpToolTimeout === "900000"),
      "adopted turn must carry the uniform 900 s spawn default on the running stub")
  })

  it("adopts a prepared adapter when a computer turn wants the automatic 900 s MCP timeout", async t => {
    // Before fix: prewarm(computer=false) → prepared env has no MCP_TOOL_TIMEOUT.
    // A computer turn would add MCP_TOOL_TIMEOUT="900000" → prewarmEnvironmentMismatch
    // returned "mcp_timeout_mismatch" → cold start (miss). After fix: prewarmed.
    const bridge = new AcpBridge({ maxProcesses: 2 })
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const oldLog = process.env.ACP_TEST_LOG
    const oldTimeout = process.env.MCP_TOOL_TIMEOUT
    process.env.ACP_TEST_LOG = log
    delete process.env.MCP_TOOL_TIMEOUT
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
      if (oldTimeout !== undefined) process.env.MCP_TOOL_TIMEOUT = oldTimeout
    })
    // Prewarm without computer grant — prepared adapter now carries MCP_TOOL_TIMEOUT="900000"
    // from the uniform Claude spawn default applied to all claude-code turns.
    assert.equal(await bridge.prewarm(root, false, t.signal), true)
    const idle = await messages()
    const prepared = idle.filter(line => line.command === claude.command).at(-1)!
    assert.equal(prepared.mcpToolTimeout, "900000")
    // Turn with computer (additionalServers.images) — expected env also gets "900000" via the
    // uniform default; envs now match by exact equality without a special comparator case.
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(
      { ...req, additionalServers: { images: { url: "http://images.test", token: "img-token" } } },
      root, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.at(-1), { type: "complete", text: req.prompt, blankFinal: false, usage: undefined })
    const active = (await messages()).slice(idle.length)
    assert.ok(active.every(line => line.mcpToolTimeout === "900000"),
      "adopted turn must carry the uniform 900 s spawn default on the running stub")
    const acp = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.acp")!
    assert.equal(acp.attributes["moyai.acp.cache.outcome"], "prewarmed",
      "prepared adapter must be adoptable by computer turns that only add the default 900 s timeout")
    assert.equal(acp.attributes["moyai.acp.prewarm.rejection"], undefined)
  })

  it("starts cold when a turn carries an explicit non-default MCP timeout", async t => {
    // Explicit-override control: when req.env sets a non-default MCP_TOOL_TIMEOUT, the
    // prepared adapter (which has no timeout) must still be rejected with mcp_timeout_mismatch.
    const bridge = new AcpBridge({ maxProcesses: 2 })
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const oldLog = process.env.ACP_TEST_LOG
    const oldTimeout = process.env.MCP_TOOL_TIMEOUT
    process.env.ACP_TEST_LOG = log
    delete process.env.MCP_TOOL_TIMEOUT
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
      if (oldTimeout !== undefined) process.env.MCP_TOOL_TIMEOUT = oldTimeout
    })
    assert.equal(await bridge.prewarm(root, false, t.signal), true)
    const idle = await messages()
    const prepared = idle.filter(line => line.command === claude.command).at(-1)!
    // Uniform default: prepared adapter carries MCP_TOOL_TIMEOUT="900000".
    assert.equal(prepared.mcpToolTimeout, "900000")
    // Turn with explicit non-default timeout via env override (900000≠180000) — must not be adopted.
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1",
      env: { ACP_TEST_LOG: log, MCP_TOOL_TIMEOUT: "180000" } }
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(
      { ...req, additionalServers: { images: { url: "http://images.test", token: "img-token" } } },
      root, new AbortController().signal, event => events.push(event))
    const acp = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.acp")
    assert.equal(acp?.attributes["moyai.acp.prewarm.rejection"], "mcp_timeout_mismatch")
    await waitForExit(prepared.pid)
  })

  it("waits for a prepared child to exit before spawning at process capacity", async t => {
    const bridge = new AcpBridge({ maxProcesses: 1 })
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
    })
    const flag = join(root, "slow-exit")
    await writeFile(flag, "")
    try {
      assert.equal(await bridge.prewarm(root, false, t.signal), true)
    } finally {
      await rm(flag)
    }
    const pid = (await messages()).at(-1)!.pid
    let exitedBeforeNewSession = false
    const req = { ...request(), harness: codex }
    await bridge.runTurn(req, root, new AbortController().signal, event => {
      if (event.type !== "native_session") return
      try { process.kill(pid, 0) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
        exitedBeforeNewSession = true
      }
    })
    assert.equal(exitedBeforeNewSession, true)
  })

  it("publishes prewarm readiness after Claude and Codex without waiting for Hermes", { timeout: 25000 }, async t => {
    const hermes = DEFAULT_HARNESSES.find(harness => harness.id === "hermes")!
    const executable = join(root, hermes.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const barrier = await hermesInitializeBarrier(t)
    const env = { ACP_TEST_LOG: log, MOYAI_ACP_PREWARM: "true", ACP_TEST_HERMES_INIT_BARRIER: barrier.url }
    for (const [key, value] of Object.entries(env)) {
      const previous = process.env[key]
      process.env[key] = value
      t.after(() => {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      })
    }
    const app = createRunnerApp({ workspaceDir: await mkdtemp(join(root, "workspace-")) })
    t.after(() => app.close())
    const before = (await messages()).length
    const response = await app.inject({ method: "POST", url: "/acp/prewarm" })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.json().prewarmed, true)
    await barrier.reached
    const idle = (await messages()).slice(before)
    assert.equal(idle.filter(line => line.method === "session/new" && line.command !== "hermes").length, 2)
    assert.ok(!idle.some(line => line.method === "session/new" && line.command === "hermes"))

    const starting = idle.find(line => line.command === hermes.command && line.method === "initialize")
    assert.ok(starting, "Hermes is still initializing")
    const req = { ...request(), harness: hermes, modelId: "gpt-5.4",
      gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const turn = app.inject({ method: "POST", url: "/turns", payload: req })
    barrier.release()
    const result = await turn
    assert.equal(result.statusCode, 200, result.body)
    assert.match(result.body, /"type":"complete"/)
    assert.ok(result.body.includes(`native-${starting.pid}`))
    const active = (await messages()).slice(before + idle.length).filter(line => line.command === hermes.command)
    assert.deepEqual(active.map(line => line.method), ["session/new", "moyai/health", "session/set_model", "session/prompt"])
    assert.ok(active.every(line => line.pid === starting.pid))
  })

  it("adopts Hermes when background preparation outlives the prewarm request", { timeout: 25000 }, async t => {
    const hermes = DEFAULT_HARNESSES.find(harness => harness.id === "hermes")!
    const executable = join(root, hermes.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const barrier = await hermesInitializeBarrier(t)
    for (const [key, value] of Object.entries({ ACP_TEST_LOG: log, ACP_TEST_HERMES_INIT_BARRIER: barrier.url })) {
      const previous = process.env[key]
      process.env[key] = value
      t.after(() => {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      })
    }
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const before = (await messages()).length
    const caller = new AbortController()
    assert.equal(await bridge.prewarm(root, false, caller.signal, ["claude-code", "codex"]), true)
    await barrier.reached
    const idle = (await messages()).slice(before)
    const starting = idle.find(line => line.command === hermes.command && line.method === "initialize")
    assert.ok(starting)
    assert.ok(!idle.some(line => line.command === hermes.command && line.method === "session/new"))
    const pendingTurn = turn(bridge, { ...request(), harness: hermes, modelId: "gpt-5.4",
      gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" })
    caller.abort(new DOMException("Prewarm request timed out", "TimeoutError"))
    barrier.release()
    assert.equal(await pendingTurn, `native-${starting.pid}`)
  })

  it("adopts the prepared Claude PID on a computer-capable runner without computer or image grants", async t => {
    const env = { ACP_TEST_LOG: log, MOCK_CONFIG_OPTIONS: "1", MOYAI_ACP_PREWARM: "true" }
    const previous = { ACP_TEST_LOG: process.env.ACP_TEST_LOG, MOCK_CONFIG_OPTIONS: process.env.MOCK_CONFIG_OPTIONS,
      MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT, MOYAI_ACP_PREWARM: process.env.MOYAI_ACP_PREWARM }
    Object.assign(process.env, env)
    delete process.env.MCP_TOOL_TIMEOUT
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    const app = createRunnerApp({ workspaceDir: await mkdtemp(join(root, "workspace-")), computer: true })
    t.after(async () => { await app.close(); await provider.shutdown(); trace.disable() })
    const req = { ...request(), env: { ACP_TEST_LOG: log, MOCK_CONFIG_OPTIONS: "1" }, modelId: "claude-requested",
      gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const prewarm = await app.inject({ method: "POST", url: "/acp/prewarm" })
    assert.equal(prewarm.statusCode, 200, prewarm.body)
    assert.equal(prewarm.json().prewarmed, true)
    const idle = await messages()
    const prepared = idle.findLast(line => line.command === claude.command)!
    assert.ok(idle.some(line => line.command === claude.command && line.method === "_providers/models"))
    assert.equal(prepared.method, "session/new")
    exporter.reset()

    const response = await app.inject({ method: "POST", url: "/turns", payload: req })
    assert.equal(response.statusCode, 200, response.body)
    assert.match(response.body, /"type":"complete"/)
    const active = (await messages()).slice(idle.length).filter(line => line.command === claude.command)
    const spans = exporter.getFinishedSpans()
    const acp = spans.find(span => span.name === "moyai.runner.acp")!
    const outcome = acp.attributes["moyai.acp.cache.outcome"]
    const turnTraceId = acp.spanContext().traceId
    const initializes = spans.filter(span => span.name === "moyai.runner.acp.initialize"
      && span.spanContext().traceId === turnTraceId).length
    t.diagnostic(JSON.stringify({ traceId: turnTraceId, preparedPid: prepared.pid,
      turnPid: active.at(-1)?.pid, outcome, initializes, spans: spans.map(span => span.name) }))
    assert.equal(outcome, "prewarmed")
    assert.equal(initializes, 0)
    assert.deepEqual(active.map(line => line.method),
      ["moyai/health", "session/set_config_option", "session/prompt"])
    assert.ok(active.every(line => line.pid === prepared.pid && line.mcpToolTimeout === "900000"),
      "adopted turn must carry the uniform 900 s Claude spawn default on the running stub")
    assert.equal(prepared.mcpToolTimeout, "900000")
    assert.equal(active[1].model, req.modelId)
  })

  it("configures a different first-turn model on the same prepared Claude adapter before prompting", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const env = { ACP_TEST_LOG: log, MOCK_CONFIG_OPTIONS: "1" }
    const previous = { ACP_TEST_LOG: process.env.ACP_TEST_LOG, MOCK_CONFIG_OPTIONS: process.env.MOCK_CONFIG_OPTIONS }
    Object.assign(process.env, env)
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const req = { ...request(), env, modelId: "claude-requested", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    assert.equal(await bridge.prewarm(root, false, t.signal), true)
    const idle = await messages()
    await turn(bridge, req)
    const active = (await messages()).slice(idle.length)
    assert.deepEqual(active.map(line => line.method),
      ["moyai/health", "session/set_config_option", "session/prompt"])
    assert.equal(active[1].model, req.modelId)
    assert.ok(active.every(line => line.pid === idle.filter(line => line.command === claude.command).at(-1)!.pid))
  })

  it("defaults relayed Claude startup to a bounded MCP wait and honors an explicit override", async t => {
    const bridge = new AcpBridge({ maxProcesses: 1 })
    t.after(() => bridge.close())
    const key = "CLAUDE_CODE_MCP_STARTUP_WAIT_MS"
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    delete process.env[key]
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    await turn(bridge, req)
    assert.equal((await messages()).at(-1)!.mcpStartupWait, "500")
    await turn(bridge, { ...req, env: { ...req.env, [key]: "2000" } })
    assert.equal((await messages()).at(-1)!.mcpStartupWait, "2000")
    // A run with personal secrets gets its own process without the gateway relay.
    await turn(bridge, { ...req, personalSecrets: { TOKEN: "value" } })
    assert.equal((await messages()).at(-1)!.mcpStartupWait, "500")
    await turn(bridge, { ...req, gatewayBaseUrl: "http://127.0.0.1/v1" })
    assert.equal((await messages()).at(-1)!.mcpStartupWait, undefined)
  })

  it("strips the runner's NODE_ENV from directly launched adapters unless the turn overrides it", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.NODE_ENV
    process.env.NODE_ENV = "production"
    t.after(() => {
      if (previous === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previous
    })
    const req = request()
    await turn(bridge, req)
    const direct = (await messages()).slice(-4)
    assert.deepEqual(direct.map(line => line.method), ["initialize", "session/new", "session/set_model", "session/prompt"])
    assert.ok(direct.every(line => line.nodeEnv === undefined))
    await turn(bridge, { ...req, runId: "override", env: { ...req.env, NODE_ENV: "development" } })
    const overridden = (await messages()).at(-1)!
    assert.equal(overridden.method, "session/prompt")
    assert.equal(overridden.nodeEnv, "development")
  })

  it("strips the runner's NODE_ENV from prepared adapters adopted by a warm launch", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const previous = { NODE_ENV: process.env.NODE_ENV, ACP_TEST_LOG: process.env.ACP_TEST_LOG }
    process.env.NODE_ENV = "production"
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, t.signal), true)
    const idle = (await messages()).slice(before)
    assert.ok(idle.length > 0)
    assert.ok(idle.every(line => line.nodeEnv === undefined))
    const prepared = idle.filter(line => line.command === claude.command).at(-1)!
    assert.ok(idle.some(line => line.pid === prepared.pid && line.method === "session/new"))
    await turn(bridge, req)
    const active = (await messages()).slice(before + idle.length)
    assert.deepEqual(active.map(line => line.method), ["moyai/health", "session/set_model", "session/prompt"])
    assert.ok(active.every(line => line.pid === prepared.pid))
    assert.ok(active.every(line => line.nodeEnv === undefined))
  })

  it("adopts the prepared Codex adapter and configures its provider with the first turn grant", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const requests: { url: string | undefined; authorization: string | undefined }[] = []
    const upstream = createServer((req, res) => {
      requests.push({ url: req.url, authorization: req.headers.authorization })
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ data: [{ id: "codex-model" }] }))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const gatewayBaseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/internal/gateway/v1`
    const env = { ACP_TEST_LOG: log, ACP_TEST_PROVIDERS: "1" }
    const previous = Object.entries(env).map(([key, value]) => {
      const saved = process.env[key]
      process.env[key] = value
      return [key, saved] as const
    })
    t.after(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const req = { ...request(), env, harness: codex, modelId: "codex-model", gatewayBaseUrl, gatewayApiKey: randomUUID() }
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, t.signal), true)
    assert.deepEqual(requests, [])
    const idle = (await messages()).slice(before)
    const preparedCodex = idle.filter(line => line.command === codex.command)
    assert.deepEqual(preparedCodex.map(line => line.method), ["initialize", "providers/set", "session/new"])
    const preparedClaude = idle.filter(line => line.command === claude.command)
    assert.deepEqual(preparedClaude.map(line => line.method), ["initialize", "_providers/models", "session/new"])

    assert.equal(await turn(bridge, req), `native-${preparedCodex[0].pid}`)
    const active = (await messages()).slice(before + idle.length)
    assert.deepEqual(active.map(line => line.method),
      ["moyai/health", "providers/set", "session/set_model", "session/prompt"])
    assert.ok(active.every(line => line.pid === preparedCodex[0].pid))
    await waitForExit(preparedClaude[0].pid)
    assert.deepEqual(requests, [{
      url: "/api/internal/gateway/v1/models",
      authorization: `Bearer ${req.gatewayApiKey}`,
    }])
  })

  it("starts Codex with Anthropic context limits instead of claiming a prewarm without them", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const oldLog = process.env.ACP_TEST_LOG
    const oldConfig = process.env.CODEX_CONFIG
    process.env.ACP_TEST_LOG = log
    process.env.CODEX_CONFIG = "{}"
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
      if (oldConfig === undefined) delete process.env.CODEX_CONFIG
      else process.env.CODEX_CONFIG = oldConfig
    })
    const base = { ...request(), harness: codex, gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, t.signal), true)
    const idle = (await messages()).slice(before).find(line => line.command === codex.command && line.method === "initialize")!
    assert.deepEqual(idle.codexLimits, {})

    const modelId = "anthropic/claude-opus-5-5"
    await turn(bridge, { ...base, modelId })
    const started = (await messages()).findLast(line => line.command === codex.command && line.method === "initialize")!
    assert.notEqual(started.pid, idle.pid)
    assert.deepEqual(started.codexLimits, { model_context_window: 200_000, model_auto_compact_token_limit: 170_000 })

    const custom = { model_context_window: 100_000, model_auto_compact_token_limit: 75_000 }
    await turn(bridge, { ...base, runId: "custom-limits", modelId, env: { ...base.env, CODEX_CONFIG: JSON.stringify(custom) } })
    assert.deepEqual((await messages()).findLast(line => line.command === codex.command && line.method === "initialize")?.codexLimits, custom)
  })

  it("switches the prepared Codex session to an exact model ID from the authenticated gateway catalog", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const modelId = "openai/gpt-5.4"
    const requests: { url?: string; authorization?: string }[] = []
    const upstream = createServer((req, res) => {
      requests.push({ url: req.url, authorization: req.headers.authorization })
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ object: "list", data: [{ id: modelId, object: "model" }] }))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const gatewayBaseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/internal/gateway/v1`
    const env = { ACP_TEST_LOG: log, ACP_TEST_PROVIDERS: "1", ACP_TEST_CODEX_CATALOG: "1", MOYAI_CODEX_BUILTIN_CATALOG: join(root, "bundled.json") }
    const previous = Object.entries(env).map(([key, value]) => {
      const saved = process.env[key]
      process.env[key] = value
      return [key, saved] as const
    })
    t.after(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const req = { ...request(), env, harness: codex, modelId, gatewayBaseUrl, gatewayApiKey: randomUUID() }
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, t.signal), true)
    assert.deepEqual(requests, [])
    const idle = await messages()
    const prepared = idle.slice(before).find(line => line.command === codex.command && line.method === "session/new")!

    assert.equal(await turn(bridge, req), `native-${prepared.pid}`)
    const active = (await messages()).slice(idle.length)
    assert.deepEqual(active.map(line => [line.method, line.model]), [
      ["moyai/health", undefined], ["providers/set", undefined],
      ["session/set_config_option", modelId], ["session/prompt", undefined],
    ])
    assert.ok(active.every(line => line.pid === prepared.pid))
    assert.deepEqual(requests, [{
      url: "/api/internal/gateway/v1/models", authorization: `Bearer ${req.gatewayApiKey}`,
    }])
  })

  it("disposes a dead idle adapter without losing the other harness", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const oldLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
    })
    for (const selectDead of [true, false]) {
      const req = { ...request(), modelId: selectDead ? "claude-model" : "gpt-5.4",
        gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
      const before = (await messages()).length
      assert.equal(await bridge.prewarm(root, false, t.signal), true)
      const idle = (await messages()).slice(before)
      const claudePid = idle.find(line => line.command === claude.command)!.pid
      const codexPid = idle.find(line => line.command === codex.command)!.pid
      process.kill(claudePid)
      await waitForExit(claudePid)
      await turn(bridge, { ...req, harness: selectDead ? claude : codex })
      const pid = (await messages()).at(-1)!.pid
      if (selectDead) {
        assert.notEqual(pid, claudePid)
        await waitForExit(codexPid)
      } else {
        assert.equal(pid, codexPid)
      }
      await bridge.clear()
    }
  })

  // The fake adapter removes the fault flag when it receives the request.
  // Only expire that request, never a healthy adapter that is still starting.
  async function expireHang(t: TestContext, flag: string) {
    while (existsSync(join(root, flag))) await delay(10, undefined, { signal: t.signal })
    t.mock.timers.tick(500)
  }

  it("resumes after an idle crash and retries one crash or hang during setup", { timeout: 30_000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const bridge = new AcpBridge({ setupTimeoutMs: 500 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    assert.ok(nativeSessionId)
    for (const fault of ["crash", "hang"]) {
      const initialPid = (await messages()).at(-1)!.pid
      process.kill(initialPid, "SIGKILL")
      await waitForExit(initialPid)
      await writeFile(join(root, "fault"), fault)
      const pending = turn(bridge, { ...req, runId: fault, nativeSessionId })
      if (fault === "hang") await Promise.all([pending, expireHang(t, "fault")])
      else await pending
      const recent = (await messages()).slice(-5)
      assert.deepEqual(recent.map(line => line.method), ["initialize", "initialize", "session/resume", "session/set_model", "session/prompt"])
      assert.notEqual(recent[0].pid, recent[1].pid)
      assert.equal(recent[2].nativeId, nativeSessionId)
    }
  })

  it("replaces an idle adapter that hangs without sending it the prompt", { timeout: 30_000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const bridge = new AcpBridge({ setupTimeoutMs: 500 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const initial = await messages()
    const pid = initial.at(-1)!.pid
    await writeFile(join(root, "hang-when-probed"), "")
    await Promise.all([turn(bridge, { ...req, runId: "after-idle-hang", nativeSessionId }), expireHang(t, "hang-when-probed")])
    const recent = (await messages()).slice(initial.length)
    assert.deepEqual(recent.map(line => line.method), ["moyai/health", "initialize", "session/resume", "session/set_model", "session/prompt"])
    assert.equal(recent[0].pid, pid)
    assert.notEqual(recent.at(-1)!.pid, pid)
    assert.equal(recent[2].nativeId, nativeSessionId)
    await waitForExit(pid)
  })

  it("auto-approves every permission request with a one-time grant by default (yolo)", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...request(), prompt: "approve-twice" }, root, new AbortController().signal, event => events.push(event))
    assert.ok(!events.some(event => event.type === "approval_request"))
    assert.equal(events.at(-1)?.type, "complete")
    const results = (await messages()).filter(line => line.method === "permission_result")
    assert.deepEqual(results.at(-1)?.result, { outcome: { outcome: "selected", optionId: "yes" } })
  })

  it("asks in ask mode and stops asking for the rest of the turn after Always allow", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...request(), prompt: "approve-twice", permissionMode: "ask" }, root, new AbortController().signal, event => {
      events.push(event)
      if (event.type === "approval_request") assert.ok(bridge.resolveApproval(event.approvalId, true, undefined, true))
    })
    assert.equal(events.filter(event => event.type === "approval_request").length, 1)
    assert.equal(events.at(-1)?.type, "complete")
    // The adapter still gets a one-time grant, never a persistent rule.
    assert.deepEqual((await messages()).filter(line => line.method === "permission_result").at(-1)?.result,
      { outcome: { outcome: "selected", optionId: "yes" } })
  })

  it("runs Claude Code in bypass mode for yolo and default mode for ask", async t => {
    const bridge = new AcpBridge()
    const reject = join(root, "reject-mode")
    t.after(async () => { await rm(reject, { force: true }); await bridge.close() })
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const modes = async () => (await readFile(`${log}.modes`, "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as [string, string]).filter(([id]) => id === nativeSessionId).map(([, mode]) => mode)
    const start = (await modes()).length - 2
    // The same live process switches before each prompt.
    await turn(bridge, { ...req, runId: "ask", nativeSessionId, permissionMode: "ask" })
    await turn(bridge, { ...req, runId: "yolo", nativeSessionId, permissionMode: "yolo" })
    assert.deepEqual((await modes()).slice(start), ["bypassPermissions", "prompt", "default", "prompt", "bypassPermissions", "prompt"])

    // Without bypass (root, or disabled in settings) yolo keeps Claude's own mode. Ask must never run unasked.
    await writeFile(reject, "")
    await turn(bridge, { ...req, runId: "no-bypass", nativeSessionId, permissionMode: "yolo" })
    const before = (await modes()).filter(mode => mode === "prompt").length
    await assert.rejects(turn(bridge, { ...req, runId: "no-ask", nativeSessionId, permissionMode: "ask" }))
    assert.equal((await modes()).filter(mode => mode === "prompt").length, before)
  })

  it("starts OpenCode with approval rules only when the turn must ask", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const harness = DEFAULT_HARNESSES.find(harness => harness.id === "opencode")!
    const executable = join(root, harness.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const log = join(root, "opencode-ask.log")
    const req = { ...request(), harness, env: { ACP_TEST_LOG: log } }
    const nativeSessionId = await turn(bridge, req)
    await turn(bridge, { ...req, runId: randomUUID(), nativeSessionId, permissionMode: "ask" })
    const starts = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
      .filter(line => line.method === "initialize").map(line => JSON.parse(line.openCodeConfig).permissions)
    assert.equal(starts.length, 2)
    assert.equal(starts[0], undefined)
    assert.deepEqual(starts[1][0], { action: "*", resource: "*", effect: "ask" })
    assert.ok(!starts[1].some((rule: { action: string; effect: string }) =>
      ["*", "shell", "edit"].includes(rule.action) && rule.effect === "allow"))

    // A supplied config keeps its settings and stricter rules, but cannot skip approval.
    const deny = { action: "shell", resource: "git push *", effect: "deny" }
    const permissions = [deny, { action: "shell", resource: "*", effect: "allow" }]
    const supplied = JSON.stringify({ model: "custom/model", permissions, agents: { reviewer: { mode: "primary", permissions } } })
    const custom = { ...request(), harness, env: { ACP_TEST_LOG: log, OPENCODE_CONFIG_CONTENT: supplied } }
    await turn(bridge, custom)
    await turn(bridge, { ...custom, runId: randomUUID(), sessionId: randomUUID(), permissionMode: "ask" })
    const configs = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
      .filter(line => line.method === "initialize").slice(2).map(line => line.openCodeConfig)
    assert.equal(configs[0], supplied)
    const asking = JSON.parse(configs[1])
    assert.equal(asking.model, "custom/model")
    assert.deepEqual(asking.permissions, [...starts[1], deny])
    assert.equal(asking.default_agent, "build")
    assert.deepEqual(asking.agents.build.permissions, starts[1])
    assert.deepEqual(asking.agents.reviewer, { mode: "primary", permissions: [...starts[1], deny] })
  })

  it("previews a sparse Codex shell approval using the matching redacted tool call", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const req = request()
    const secret = randomUUID()
    for (const command of [`printf %s ${secret}`, ""]) {
      const events: RunnerStreamEvent[] = []
      await withRedactedSecrets([secret], () => bridge.runTurn({
        ...req, harness: codex, runId: randomUUID(), prompt: "approve-shell:" + command, permissionMode: "ask",
      }, root, new AbortController().signal, event => {
        events.push(event)
        if (event.type === "approval_request") assert.ok(bridge.resolveApproval(event.approvalId, true))
      }))
      const approval = events.find(event => event.type === "approval_request")
      assert.equal(approval?.toolName, "Shell command requires approval")
      assert.deepEqual(approval?.input.rawInput, command ? { command: "printf %s [REDACTED]" } : null)
    }
  })

  it("selects the reject option when a person denies a permission request", { timeout: 10_000 }, async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const mark = (await messages()).length
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...request(), prompt: "approve:deny", permissionMode: "ask" }, root, new AbortController().signal, event => {
      events.push(event)
      if (event.type === "approval_request") assert.ok(bridge.resolveApproval(event.approvalId, false))
    })
    assert.deepEqual(await permissionAnswer(mark), { outcome: "selected", optionId: "no" })
    assert.equal(events.at(-1)?.type, "complete")
  })

  for (const [name, prompt, deny] of [
    ["the turn is aborted", "approve:abort", false],
    ["a denied request has no reject option", "approve:no-reject", true],
  ] as const) {
    it(`cancels the permission request when ${name}`, { timeout: 10_000 }, async t => {
      const bridge = new AcpBridge()
      t.after(() => bridge.close())
      const mark = (await messages()).length
      const abort = new AbortController()
      const running = bridge.runTurn({ ...request(), prompt, permissionMode: "ask" }, root, abort.signal, event => {
        if (event.type !== "approval_request") return
        if (deny) assert.ok(bridge.resolveApproval(event.approvalId, false))
        else abort.abort()
      }).catch(() => {})
      assert.deepEqual(await permissionAnswer(mark), { outcome: "cancelled" })
      abort.abort()
      await running
    })
  }

  it("redacts the current turn's rotated credential from approval spans on a reused adapter", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const req = request()
    const nativeSessionId = await withRedactedSecrets([randomUUID()], () => turn(bridge, req))
    const pid = (await messages()).at(-1)!.pid
    const rotated = randomUUID()
    await withRedactedSecrets([rotated], () => bridge.runTurn({
      ...req, runId: "approve", nativeSessionId, prompt: "approve:" + rotated, permissionMode: "ask",
    }, root, new AbortController().signal, event => {
      if (event.type === "approval_request") assert.ok(bridge.resolveApproval(event.approvalId, true))
    }))
    assert.equal((await messages()).at(-1)!.pid, pid)
    const approval = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.approval")
    assert.equal(approval?.attributes["moyai.tool.name"], "[REDACTED]")
    await turn(bridge, { ...req, runId: "new-model", nativeSessionId, modelId: "other" })
    const cacheOutcomes = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.acp")
      .map(span => span.attributes["moyai.acp.cache.outcome"])
    assert.deepEqual(cacheOutcomes, ["miss", "hit", "config_changed"])
  })

  it("restarts the cached adapter when slackScope changes and reuses it across wake turns", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const firstPid = (await messages()).at(-1)!.pid
    await turn(bridge, { ...req, runId: "wake-1", nativeSessionId, slackScope: "wake" })
    const wakePid = (await messages()).at(-1)!.pid
    assert.notEqual(wakePid, firstPid)
    await turn(bridge, { ...req, runId: "wake-2", nativeSessionId, slackScope: "wake" })
    assert.equal((await messages()).at(-1)!.pid, wakePid)
    const cacheOutcomes = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.acp")
      .map(span => span.attributes["moyai.acp.cache.outcome"])
    assert.deepEqual(cacheOutcomes, ["miss", "config_changed", "hit"])
    await waitForExit(firstPid)
  })

  it("starts and resumes in the sole checkout, falling back to the workspace when ambiguous", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "workspace-"))
    const repo = join(workspace, "repositories", "example", "project")
    const other = join(workspace, "repositories", "example", "other-project")
    await mkdir(repo, { recursive: true })
    await mkdir(other)

    const req = request()
    const nativeSessionId = await turn(bridge, req, workspace)
    let setup = (await messages()).findLast(line => line.method === "session/new")
    assert.equal(setup?.processCwd, workspace)
    assert.equal(setup?.setupCwd, workspace)

    execFileSync("git", ["init", "--quiet", repo])
    const resumed = { ...req, nativeSessionId, runId: "after-clone" }
    const repoPrompt = [
      `Moyai workspace root: ${workspace} (separate from the repository working directory).`,
      `Resolve Moyai workspace-relative paths against this root, not the current repository. Use absolute paths for workspace metadata, prior harness state, and checkout destinations (for example, ${join(workspace, ".moyai/handoff-context.md")}, ${join(workspace, ".moyai/repositories.json")}, and ${join(workspace, "repositories/<owner>/<name>")}).`,
      "Keep the current working directory for commands within the checked-out repository.",
    ].join("\n") + `\n\n${req.prompt}`
    await turn(bridge, resumed, workspace, repoPrompt)
    setup = (await messages()).findLast(line => line.method === "session/resume")
    assert.equal(setup?.processCwd, repo)
    assert.equal(setup?.setupCwd, repo)
    await turn(bridge, { ...resumed, runId: "warm-repo" }, workspace, repoPrompt)
    assert.equal((await messages()).at(-1)?.pid, setup?.pid)

    await turn(bridge, request(), workspace, repoPrompt)
    setup = (await messages()).findLast(line => line.method === "session/new")
    assert.equal(setup?.processCwd, repo)
    assert.equal(setup?.setupCwd, repo)

    execFileSync("git", ["init", "--quiet", other])
    await turn(bridge, request(), workspace)
    setup = (await messages()).findLast(line => line.method === "session/new")
    assert.equal(setup?.processCwd, workspace)
    assert.equal(setup?.setupCwd, workspace)
  })

  it("resumes where the conversation started when the harness refuses it in the new checkout", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "workspace-"))
    const repo = join(workspace, "repositories", "example", "project")
    await mkdir(repo, { recursive: true })
    const req = { ...request(), env: { ACP_TEST_LOG: log, ACP_TEST_SESSION_DIRECTORY: workspace } }
    const nativeSessionId = await turn(bridge, req, workspace)
    assert.ok(nativeSessionId)

    execFileSync("git", ["init", "--quiet", repo])
    const offset = (await messages()).length
    // The conversation stays in the workspace root, so the prompt carries no separate-checkout note.
    await turn(bridge, { ...req, runId: "after-clone", nativeSessionId }, workspace)
    const calls = (await messages()).slice(offset)
    const resumes = calls.filter(line => line.method === "session/resume")
    assert.deepEqual(resumes.map(line => line.setupCwd), [repo, workspace])
    assert.deepEqual(resumes.map(line => line.nativeId), [nativeSessionId, nativeSessionId])
    assert.equal(calls.filter(line => line.method === "session/new").length, 0)
    const prompts = calls.filter(line => line.method === "session/prompt")
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].nativeId, nativeSessionId)

    await turn(bridge, { ...req, runId: "warm", nativeSessionId }, workspace)
    assert.equal((await messages()).at(-1)?.pid, prompts[0].pid)
  })

  it("resumes in the original checkout when a second checkout moves the turn to the workspace root", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "workspace-"))
    const repo = join(workspace, "repositories", "example", "project")
    const other = join(workspace, "repositories", "example", "other-project")
    await mkdir(other, { recursive: true })
    execFileSync("git", ["init", "--quiet", repo])
    const req = { ...request(), env: { ACP_TEST_LOG: log, ACP_TEST_SESSION_DIRECTORY: repo } }
    const repoPrompt = [
      `Moyai workspace root: ${workspace} (separate from the repository working directory).`,
      `Resolve Moyai workspace-relative paths against this root, not the current repository. Use absolute paths for workspace metadata, prior harness state, and checkout destinations (for example, ${join(workspace, ".moyai/handoff-context.md")}, ${join(workspace, ".moyai/repositories.json")}, and ${join(workspace, "repositories/<owner>/<name>")}).`,
      "Keep the current working directory for commands within the checked-out repository.",
    ].join("\n") + `\n\n${req.prompt}`
    const nativeSessionId = await turn(bridge, req, workspace, repoPrompt)
    assert.equal((await messages()).findLast(line => line.method === "session/new")?.setupCwd, repo)

    execFileSync("git", ["init", "--quiet", other])
    const offset = (await messages()).length
    // The conversation stays in its checkout, so the prompt keeps the workspace root note.
    await turn(bridge, { ...req, runId: "second-clone", nativeSessionId }, workspace, repoPrompt)
    const calls = (await messages()).slice(offset)
    const resumes = calls.filter(line => line.method === "session/resume")
    assert.deepEqual(resumes.map(line => line.setupCwd), [workspace, repo])
    assert.deepEqual(resumes.map(line => line.nativeId), [nativeSessionId, nativeSessionId])
    assert.equal(calls.filter(line => line.method === "session/new").length, 0)
    assert.equal(calls.filter(line => line.method === "session/prompt").length, 1)
  })

  it("does not resume in a directory outside the workspace that a refusal names", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "workspace-"))
    const repo = join(workspace, "repositories", "example", "project")
    await mkdir(repo, { recursive: true })
    const req = { ...request(), env: { ACP_TEST_LOG: log, ACP_TEST_SESSION_DIRECTORY: root } }
    const nativeSessionId = await turn(bridge, req, workspace)

    execFileSync("git", ["init", "--quiet", repo])
    const offset = (await messages()).length
    const events: RunnerStreamEvent[] = []
    await assert.rejects(bridge.runTurn({ ...req, runId: "after-clone", nativeSessionId }, workspace,
      new AbortController().signal, event => events.push(event)), /does not belong to cwd/)
    const resumes = (await messages()).slice(offset).filter(line => line.method === "session/resume")
    assert.deepEqual(resumes.map(line => line.setupCwd), [repo])
  })

  it("rebinds a gateway-relayed Claude conversation to the sole checkout without reinitializing", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "workspace-"))
    const repo = join(workspace, "repositories", "example", "project")
    await mkdir(repo, { recursive: true })
    const req = { ...request(), gatewayBaseUrl: "https://gateway.example/api/internal/gateway/v1",
      workspaceInstructions: "Follow project instructions." }
    const nativeSessionId = await turn(bridge, req, workspace, "Follow project instructions.\n\nhello")
    const initial = (await messages()).at(-1)!
    assert.ok(nativeSessionId)

    execFileSync("git", ["init", "--quiet", repo])
    const offset = (await messages()).length
    const events: RunnerStreamEvent[] = []
    const resumed = { ...req, runId: "after-clone", nativeSessionId }
    await bridge.runTurn(resumed, workspace, new AbortController().signal, event => events.push(event))
    assert.equal(events.at(-1)?.type, "complete")
    const calls = (await messages()).slice(offset)
    const setup = calls.find(line => line.method === "session/resume")
    assert.equal(setup?.pid, initial.pid)
    assert.equal(setup?.nativeId, nativeSessionId)
    assert.equal(setup?.setupCwd, repo)
    assert.equal(setup?.processCwd, workspace)
    assert.equal(calls.some(line => line.method === "initialize"), false)
    assert.equal(calls.at(-1)?.pid, initial.pid)
  })

  it("preserves prewarmed Claude capabilities when the workspace path uses a different spelling", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previousLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      if (previousLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previousLog
    })
    const workspace = await mkdtemp(join(root, "workspace-"))
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(workspace + "/.", false, AbortSignal.timeout(3000)), true)
    const prepared = (await messages()).slice(before).find(line => line.command === claude.command && line.method === "session/new")!
    const req = { ...request(), gatewayBaseUrl: "https://gateway.example/api/internal/gateway/v1" }
    const nativeSessionId = await turn(bridge, req, workspace)
    assert.equal(nativeSessionId, `native-${prepared.pid}`)

    const repo = join(workspace, "repositories", "example", "project")
    await mkdir(repo, { recursive: true })
    execFileSync("git", ["init", "--quiet", repo])
    const offset = (await messages()).length
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...req, runId: "after-clone", nativeSessionId }, workspace,
      new AbortController().signal, event => events.push(event))
    assert.equal(events.at(-1)?.type, "complete")
    const calls = (await messages()).slice(offset)
    const resume = calls.find(line => line.method === "session/resume")
    assert.equal(resume?.pid, prepared.pid)
    assert.equal(resume?.setupCwd, repo)
    assert.equal(calls.some(line => line.method === "initialize"), false)
  })

  it("restarts Claude in the checkout when the warm adapter rejects the rebound resume", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "workspace-"))
    const repo = join(workspace, "repositories", "example", "project")
    await mkdir(repo, { recursive: true })
    const req = { ...request(), gatewayBaseUrl: "https://gateway.example/api/internal/gateway/v1" }
    const nativeSessionId = await turn(bridge, req, workspace)
    assert.ok(nativeSessionId)
    const initial = (await messages()).at(-1)!

    execFileSync("git", ["init", "--quiet", repo])
    await writeFile(join(workspace, "reject-rebound-resume"), "")
    const offset = (await messages()).length
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...req, runId: "after-clone", nativeSessionId }, workspace,
      new AbortController().signal, event => events.push(event))
    assert.equal(events.at(-1)?.type, "complete")

    const calls = (await messages()).slice(offset)
    const [warm, restarted] = calls.filter(line => line.method === "session/resume")
    assert.equal(calls.filter(line => line.method === "session/resume").length, 2)
    assert.equal(warm.pid, initial.pid)
    assert.equal(warm.processCwd, workspace)
    assert.notEqual(restarted.pid, initial.pid)
    assert.equal(restarted.processCwd, repo)
    for (const resume of [warm, restarted]) {
      assert.equal(resume.nativeId, nativeSessionId)
      assert.equal(resume.setupCwd, repo)
    }
    const prompts = calls.filter(line => line.method === "session/prompt")
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].pid, restarted.pid)
    assert.equal(prompts[0].nativeId, nativeSessionId)
  })

  it("starts a new adapter after a clone when Claude supports only session load", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "workspace-"))
    const repo = join(workspace, "repositories", "example", "project")
    await mkdir(repo, { recursive: true })
    const req = { ...request(), gatewayBaseUrl: "https://gateway.example/api/internal/gateway/v1",
      env: { ACP_TEST_LOG: log, ACP_TEST_LOAD_ONLY: "1" } }
    const nativeSessionId = await turn(bridge, req, workspace)
    const initial = (await messages()).at(-1)!

    execFileSync("git", ["init", "--quiet", repo])
    const offset = (await messages()).length
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...req, runId: "after-clone", nativeSessionId }, workspace,
      new AbortController().signal, event => events.push(event))
    assert.equal(events.at(-1)?.type, "complete")
    const setup = (await messages()).slice(offset).find(line => line.method === "session/load")
    assert.notEqual(setup?.pid, initial.pid)
    assert.equal(setup?.nativeId, nativeSessionId)
    assert.equal(setup?.setupCwd, repo)
    assert.equal(setup?.processCwd, repo)
  })

  it("runs from the workspace when an owner directory is unreadable", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "workspace-"))
    const repo = join(workspace, "repositories", "example", "project")
    const unreadable = join(workspace, "repositories", "unreadable")
    await mkdir(join(repo, ".git"), { recursive: true })
    await mkdir(unreadable)
    await chmod(unreadable, 0o000)
    t.after(() => chmod(unreadable, 0o700))

    assert.ok(await turn(bridge, request(), workspace))
    const setup = (await messages()).findLast(line => line.method === "session/new")
    assert.equal(setup?.processCwd, workspace)
    assert.equal(setup?.setupCwd, workspace)
  })

  it("streams a bounded, redacted Claude Code MCP denial as a failed tool result, not an approval", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const secret = randomUUID()
    const req = request()
    const events: RunnerStreamEvent[] = []
    await withRedactedSecrets([secret], () => bridge.runTurn(
      { ...req, prompt: "permission-denial", env: { ...req.env, ACP_TEST_SECRET: secret } },
      root, new AbortController().signal, event => events.push(RunnerStreamEventSchema.parse(event)),
    ))
    assert.ok(!events.some(e => e.type === "approval_request"))
    assert.equal(events.at(-1)?.type, "complete")
    const failure = events.find(e => e.type === "tool_result" && e.callId === "denied-pr")
    assert.ok(failure?.type === "tool_result" && failure.isError)
    const output = failure.details?.output
    assert.ok(output && output.startsWith("Permission denied: Deception or Mistreatment of Humans [REDACTED]"))
    assert.ok(output.endsWith("[… truncated]"))
    assert.ok(Buffer.byteLength(output) <= TOOL_ACTIVITY_LIMITS.output)
    assert.ok(!JSON.stringify(events).includes(secret))
    assert.deepEqual(events.flatMap(e => e.type === "tool_result" && e.callId === "denied-pr" && e.details?.output ? [e.details.output] : []), [output])
    const spans = exporter.getFinishedSpans().filter(span =>
      span.name === "moyai.runner.tool_call" && span.attributes["moyai.tool.call_id"] === "denied-pr")
    assert.equal(spans.length, 1)
    assert.equal(spans[0]?.attributes["moyai.tool.permission.decision_reason_type"], "classifier")
    assert.equal(spans[0]?.attributes["moyai.tool.permission.non_execution_kind"], "automode-blocked")
  })

  it("surfaces a Claude Code non-execution refusal without replacing ordinary command output", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...request(), prompt: "permission-refusal" }, root, new AbortController().signal, event => events.push(event))
    const refusal = events.find(e => e.type === "tool_result" && e.callId === "refused-pr")
    const command = events.find(e => e.type === "tool_result" && e.callId === "failed-command")
    assert.ok(refusal?.type === "tool_result" && refusal.isError)
    assert.equal(refusal.details?.output, "The auto-mode classifier blocked this tool call.")
    assert.ok(command?.type === "tool_result" && command.isError)
    assert.equal(command.details?.output, "Earlier command output")
    assert.ok(!events.some(e => e.type === "approval_request"))
  })

  it("preserves failed pull request MCP results from Claude Code without changing successful results", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const secret = randomUUID()
    const req = request()
    const events: RunnerStreamEvent[] = []
    await withRedactedSecrets([secret], () => bridge.runTurn(
      { ...req, prompt: "pull-request-results", env: { ...req.env, ACP_TEST_SECRET: secret } },
      root, new AbortController().signal, event => events.push(RunnerStreamEventSchema.parse(event)),
    ))
    const results = events.flatMap(event => event.type === "tool_result"
      ? [[event.callId, event.isError, event.details?.output]] : [])
    assert.deepEqual(results, [
      ["prepare-rejection", true, "Create a feature branch and commit your changes before opening a pull request."],
      ["push-conflict", true, "The checkout changed. Refresh the Git status and try again. [REDACTED]"],
      ["published", false, undefined],
    ])
    assert.ok(!JSON.stringify(events).includes(secret))
  })

  it("exports an approval start before a decision is made", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })

    const req = request()
    const secret = randomUUID()
    let approvalId: string | undefined
    let inFlight: ReturnType<InMemorySpanExporter["getFinishedSpans"]> | undefined
    await withRedactedSecrets([secret], () => bridge.runTurn(
      { ...req, prompt: "approve:" + secret, permissionMode: "ask" }, root, new AbortController().signal, event => {
        if (event.type !== "approval_request") return
        approvalId = event.approvalId
        inFlight = exporter.getFinishedSpans().slice()
        assert.ok(bridge.resolveApproval(event.approvalId, true))
      },
    ))

    const start = inFlight?.find(span => span.name === "moyai.runner.approval.start")
    assert.ok(start, "approval start should already be visible while the decision is pending")
    assert.deepEqual(start.attributes, {
      "moyai.session_id": req.sessionId,
      "moyai.run_id": req.runId,
      "moyai.approval_id": approvalId,
      "moyai.tool.name": "[REDACTED]",
    })
    assert.ok(!inFlight?.some(span => span.name === "moyai.runner.approval"))
    const approval = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.approval")
    assert.equal(approval?.attributes["moyai.approval.approved"], true)
    assert.equal(approval?.parentSpanId, start.parentSpanId)
  })

  it("exports a stalled tool's start before the ACP prompt times out", async t => {
    const bridge = new AcpBridge({ promptTimeoutMs: 500 })
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })

    const req = { ...request(), harness: DEFAULT_HARNESSES.find(harness => harness.command === "codex-acp")! }
    let inFlight: ReturnType<InMemorySpanExporter["getFinishedSpans"]> | undefined
    await assert.rejects(bridge.runTurn({ ...req, prompt: "stalled-tool" }, root, new AbortController().signal, event => {
      if (event.type === "tool_call") inFlight = exporter.getFinishedSpans().slice()
    }), /timed out during prompt \(no activity\)/)

    const start = inFlight?.find(span => span.name === "moyai.runner.tool_call.start")
    assert.ok(start, "tool start should already be visible while the ACP prompt is pending")
    assert.equal(start.attributes["moyai.run_id"], req.runId)
    assert.equal(start.attributes["moyai.session_id"], req.sessionId)
    assert.equal(start.attributes["moyai.tool.call_id"], "stalled")
    assert.equal(start.attributes["moyai.tool.name"], "Bash")
    assert.ok(!inFlight?.some(span => span.name === "moyai.runner.tool_call"))
    const tool = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.tool_call")
    assert.equal(tool?.status.code, SpanStatusCode.ERROR)
    assert.equal(tool?.parentSpanId, start.parentSpanId)
  })

  it("returns artifact sharing visibility denials to the harness without an error span", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })

    const denial = "Public links are disabled on this gateway"
    const cases = [
      { name: "litellm_share_artifact", sse: true, text: denial },
      { name: "artifacts-litellm_share_artifact", sse: false, text: denial },
      { name: "litellm_share_artifact", sse: true, text: "Artifact not found", errorClass: "artifact.not_found_or_inaccessible" },
      { name: "litellm_publish_artifact", sse: false, text: denial, errorClass: "artifact.visibility_denied" },
    ]
    let current = cases[0]
    const upstream = createServer(async (request, reply) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const { id } = JSON.parse(Buffer.concat(chunks).toString())
      const message = JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: current.text }] } })
      if (current.sse) {
        reply.writeHead(200, { "content-type": "text/event-stream" }).end(`: keepalive\n\nevent: message\ndata: ${message}\n\n`)
      } else {
        reply.writeHead(200, { "content-type": "application/json" }).end(message)
      }
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const port = (upstream.address() as { port: number }).port
    for (current of cases) {
      exporter.reset()
      const events: RunnerStreamEvent[] = []
      await bridge.runTurn({ ...request(), prompt: "artifact-outcome:" + current.name,
        gatewayBaseUrl: `http://127.0.0.1:${port}/api/internal/gateway/v1`, gatewayMcpToken: randomUUID(),
      }, root, AbortSignal.timeout(5000), event => events.push(event))

      const span = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.tool_call")
      assert.ok(span)
      assert.equal(span.attributes["moyai.tool.name"], "mcp__litellm__" + current.name)
      assert.deepEqual(span.status, current.errorClass
        ? { code: SpanStatusCode.ERROR, message: current.errorClass } : { code: SpanStatusCode.OK })
      assert.equal(span.attributes["moyai.tool.error.type"], current.errorClass)
      assert.deepEqual(span.events.map(event => event.name), current.errorClass ? ["exception"] : [])
      const result = events.find(event => event.type === "tool_result")
      assert.equal(result?.isError, !!current.errorClass)
      const complete = events.find(event => event.type === "complete")
      assert.ok(complete)
      const outcome = JSON.parse(complete.text)
      assert.equal(outcome.isError, !!current.errorClass)
      if (current.errorClass) {
        assert.equal(outcome.content[0].text, current.text)
      } else {
        assert.match(outcome.content[0].text, /\[visibility_denied\] The artifact was not shared\./)
        assert.ok(outcome.content[0].text.includes(denial))
        assert.match(outcome.content[0].text, /Do not retry the same request\. Ask the user/)
      }
    }
  })

  it("exports safe failure reasons for tool calls and leaves successful spans unchanged", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })

    const secrets = ["sk", "session", "token", "env"].map(prefix => [prefix, randomUUID()].join("-"))
    const sensitive = [
      `Authorization: Bearer ${secrets[0]}`,
      `Cookie: auth=${secrets[1]}`,
      `token=${secrets[2]}`,
      `MY_PRIVATE_ENV=${secrets[3]}`,
    ]
    const output = (message: string) => [message, ...sensitive].join("\n")
    const content = (text: string) => [{ type: "content", content: { type: "text", text } }]
    const cases = [
      { name: "mcp__litellm__litellm_publish_files", reason: "artifact.upload_missing", errorClass: "artifact.upload_missing",
        terminal: { rawOutput: { content: [{ type: "text", text: output("Upload missing, expired, or already used.") }] } } },
      { name: "litellm: litellm_share_artifact", reason: "artifact.not_found_or_inaccessible", errorClass: "artifact.not_found_or_inaccessible",
        terminal: { rawOutput: { result: { content: [{ type: "text", text: "Artifact not found" }] } } } },
      { name: "mcp__orchestration__create_session", reason: "invalid arguments", errorClass: "mcp.invalid_arguments",
        terminal: { content: content(output('{"error":"Invalid arguments for child session"}')) } },
      { name: "mcp__moyai__open_pull_request", reason: "invalid arguments", errorClass: "mcp.invalid_arguments",
        terminal: { content: content(output("MCP error -32602: Invalid arguments for tool open_pull_request: commit: Missing commit SHA")) } },
      { name: "Computer · browser", reason: "invalid arguments", errorClass: "mcp.invalid_arguments",
        terminal: { content: content(output("MCP error -32602: Invalid arguments for tool browser: action: Required")) } },
      { name: "mcp__orchestration__record_metric", reason: "invalid arguments", errorClass: "mcp.invalid_arguments",
        detail: "points[0].value: expected number, received string",
        terminal: { content: content(output("MCP error -32602: Input validation error: Invalid arguments for tool record_metric: Expected number, received string at points[0].value")) } },
      { name: "orchestration: record_metric", reason: "invalid arguments", errorClass: "mcp.invalid_arguments", detail: "points: required",
        terminal: { rawOutput: { result: { content: [{ type: "text", text: output("MCP error -32602: Input validation error: Invalid arguments for tool record_metric: Required at points") }] } } } },
      { name: "mcp__moyai__github_view_pr", reason: "invalid arguments", errorClass: "mcp.invalid_arguments",
        detail: "repository: invalid format; prNumber: expected integer",
        terminal: { content: content(output('Validation failed for tool "mcp__moyai__github_view_pr":\n' +
          '  - repository: expected to match owner/repo\n  - prNumber: expected integer, got string\n\nReceived arguments:\n{"repository":"HTTP 403"}')) } },
      { name: "mcp__moyai__github_list_prs", reason: "invalid arguments", errorClass: "mcp.invalid_arguments",
        detail: "arguments: invalid JSON",
        terminal: { content: content(output('Invalid arguments for tool "mcp__moyai__github_list_prs": Unexpected end of JSON input\n\nReceived arguments:\n{')) } },
      { name: "Computer", reason: "invalid arguments", errorClass: "mcp.invalid_arguments",
        terminal: { content: content(output("MCP error -32602: Invalid arguments for tool desktop: action: Required")) } },
      // Claude Code appends the input schema to a call made before that schema was loaded. The schema's own
      // wording ("On timeout", "not found") is not the failure.
      { name: "mcp__wait__wait_for_task", reason: "invalid arguments", errorClass: "mcp.invalid_arguments", detail: "status_file: required",
        terminal: { content: content(output("MCP error -32602: Input validation error: Invalid arguments for tool wait_for_task: Required at status_file" +
          "\n\nThis tool's input schema was not in your prompt when you called it. " +
          'The input schema is: {"type":"object","properties":{"status_file":{"type":"string"},"timeout_seconds":{"type":"integer",' +
          '"description":"Total time to wait, up to 600 seconds. On timeout the task keeps running."},' +
          '"watch_id":{"type":"string","description":"Resume a pending watch. If it expired or was not found, start a fresh wait."}}}\n' +
          "If your input does not match this schema, correct it and call the tool again.")) } },
      // A schema longer than the retained error tail leaves a fragment without the note's opening sentence.
      { name: "mcp__wait__wait_for_task", reason: "tool call failed", errorClass: "mcp.tool_failed", detail: "The call was refused.",
        terminal: { rawOutput: { error: "The call was refused.\n\nThis tool's input schema was not in your prompt when you called it. " +
          'The input schema is: {"type":"object","properties":{"pad":{"description":"' + "x".repeat(6000) + '"},"timeout_seconds":{"type":"integer",' +
          '"description":"On timeout the task keeps running."}}}\n' +
          "If your input does not match this schema, correct it and call the tool again." } } },
      // A tool the turn's server never registered is not a schema rejection.
      { name: "mcp__orchestration__update_automation", reason: "tool unavailable in this turn", errorClass: "mcp.tool_unavailable",
        terminal: { content: content(output("MCP error -32602: MCP error -32602: Tool update_automation not found")) } },
      { name: "orchestration: delete_automation", reason: "tool unavailable in this turn", errorClass: "mcp.tool_unavailable",
        terminal: { rawOutput: { result: { isError: true, content: [{ type: "text", text: output("Moyai tool error: mcp.tool_unavailable\ndelete_automation is unavailable in this turn. A turn can call only the tools in its own tool list.") }] } } } },
      { name: "mcp__orchestration__moyai_api_routes", reason: "tool unavailable in this turn", errorClass: "mcp.tool_unavailable",
        terminal: { content: content(output("Error: No such tool available: mcp__orchestration__moyai_api_routes")) } },
      { name: "mcp__skills__load_skill", reason: "skills.not_found", errorClass: "skills.not_found",
        terminal: { content: content(output("Moyai tool error: skills.not_found\nThis skill is no longer available.")) } },
      { name: "skills: search_skills", reason: "skills.hub_unavailable", errorClass: "skills.hub_unavailable",
        terminal: { content: content(output("Moyai tool error: skills.hub_unavailable\nSkills Hub timed out. Try again shortly.")) } },
      { name: "orchestration: read_session", reason: "orchestration.not_found_or_inaccessible", errorClass: "orchestration.not_found_or_inaccessible",
        terminal: { content: [...content(output('{"error":"Session not found."}')), ...content("Moyai tool error: orchestration.not_found_or_inaccessible\n")] } },
      { name: "mcp__orchestration__moyai_api", reason: "orchestration.moyai_api.get.sessions_id.502", errorClass: "orchestration.moyai_api.get.sessions_id.502",
        terminal: { content: content(output("Moyai tool error: orchestration.moyai_api.get.sessions_id.502\nGET /api/sessions/:id returned HTTP 502.")) } },
      { name: "mcp__orchestration__moyai_api", reason: "orchestration.moyai_api.post.bots_id_slack_channels.slack_channel_not_allowed.403",
        errorClass: "orchestration.moyai_api.post.bots_id_slack_channels.slack_channel_not_allowed.403", httpStatus: 403,
        terminal: { content: content(output("Moyai tool error: orchestration.moyai_api.post.bots_id_slack_channels.slack_channel_not_allowed.403\nAllow this channel before joining.")) } },
      { name: "mcp__orchestration__read_feed", reason: "orchestration.not_found_or_inaccessible", errorClass: "orchestration.not_found_or_inaccessible",
        terminal: { content: content(output("Moyai tool error: orchestration.not_found_or_inaccessible\nOutcome not found or inaccessible.")) } },
      { name: "orchestration: moyai_api", reason: "orchestration.moyai_api.post.bots.failed", errorClass: "orchestration.moyai_api.post.bots.failed",
        terminal: { content: content(output("Moyai tool error: orchestration.moyai_api.post.bots.failed\nPOST /api/bots failed without an HTTP response: socket hang up")) } },
      { name: "mcp__moyai__open_pull_request", reason: "permission denied",
        nonExecutionKind: "automode-blocked", decisionReasonType: "classifier",
        terminal: { content: content(output("The classifier blocked this request.")),
          _meta: { claudeCode: { nonExecutionKind: "automode-blocked",
            toolResponse: { decisionReasonType: "classifier", decisionReason: output("The classifier explanation.") } } } } },
      { name: "mcp__litellm__litellm_publish_artifact", reason: "permission denied",
        nonExecutionKind: "permission-rule",
        terminal: { content: content(output("Permission denied.")),
          _meta: { claudeCode: { nonExecutionKind: "permission-rule",
            toolResponse: { decisionReasonType: secrets[0], decisionReason: output("The rule explanation.") } } } } },
      ...["automode-unavailable", "automode-parsing-error"].map(nonExecutionKind => ({
        name: nonExecutionKind, reason: "permission denied", nonExecutionKind, decisionReasonType: undefined, errorClass: undefined,
        terminal: { content: content(output("Permission denied.")), _meta: { claudeCode: { nonExecutionKind } } },
      })),
      { name: "unstructured-denial", reason: "permission denied",
        terminal: { content: content(output("Permission denied.")) } },
      { name: "mcp__slack__read_thread", reason: "HTTP 429: rate_limited", errorClass: "mcp.rate_limited",
        terminal: { rawOutput: { error: { message: output("Slack returned HTTP 429") } } } },
      { name: "slack: read_thread", reason: "slack.access_denied", errorClass: "slack.access_denied",
        terminal: { rawOutput: { result: { content: [{ type: "text", text: output("Moyai tool error: slack.access_denied\nSlack access unavailable") }] } } } },
      { name: "mcp__slack__start_thread", reason: "slack.access_denied", errorClass: "slack.access_denied",
        terminal: { content: content(output("Moyai tool error: slack.access_denied\nSlack access unavailable")) },
      },
      { name: "slack: start_thread", reason: "slack.access_denied", errorClass: "slack.access_denied",
        terminal: { content: content(output("Moyai tool error: slack.access_denied\nSlack access unavailable")) },
      },
      { name: "mcp__skills__manage_skills", reason: "HTTP 503: Security scanning is not configured", errorClass: "skills.management_network_error",
        terminal: { content: content("HTTP 503: Security scanning is not configured") } },
      { name: "Manage Skills", reason: "HTTP 503: Security scanning is not configured", errorClass: "skills.management_network_error",
        terminal: { _meta: { claudeCode: { toolName: "mcp__skills__manage_skills" } },
          content: content("HTTP 503: Security scanning is not configured") } },
      { name: "skills: manage_skills", reason: "HTTP 503: Security scanning is not configured", errorClass: "skills.management_network_error",
        start: { _meta: { is_mcp_tool_call: true }, rawInput: { server: "skills", tool: "manage_skills", arguments: {} } },
        terminal: { status: "completed", rawOutput: { result: { isError: true, content: [
          { type: "text", text: "HTTP 503: Security scanning is not configured" },
        ] }, error: null } } },
      { name: "skills: manage_skills", reason: "HTTP 503", errorClass: "skills.management_network_error",
        terminal: { status: "completed", rawOutput: { result: { isError: true, content: [
          { type: "text", text: "Gateway returned HTTP 503. Check the current gateway state before retrying." },
        ] } } } },
      { name: "mcp__skills__manage_skills", reason: "network error", errorClass: "skills.management_network_error",
        terminal: { rawOutput: { result: { content: [
          { type: "text", text: "Could not verify the outcome due to a network error. Check gateway state before retrying." },
        ] } } } },
      { name: "mcp__skills__manage_mcp", reason: "network error", errorClass: "skills.management_network_error",
        terminal: { content: content("Could not check gateway management permissions due to a network error. Check gateway state before retrying.\nUse already-connected MCP tools, or ask a gateway admin for management access.") } },
      ...([
        [429, "rate_limited", "Skills Hub allows 10 uploads or imports per minute per user"],
        [422, "invalid_request", "Unable to download the repository at the requested ref. If it is private, provide a read-only access token."],
        [409, "conflict", "A skill named notes already exists. Update the existing skill instead."],
        [400, "invalid_request"], [401, "access_denied"], [403, "access_denied"], [404, "not_found"], [500, "failed"],
      ] as const).flatMap(([httpStatus, code, detail]) => {
        const errorClass = "skills.management_" + code
        const reason = detail ? `HTTP ${httpStatus}: ${detail}` : `HTTP ${httpStatus}`
        const line = detail ? reason : `Gateway returned HTTP ${httpStatus}. Check the current gateway state before retrying.`
        return [
          { name: "mcp__skills__manage_skills", reason, errorClass, httpStatus, terminal: { content: content(line) } },
          { name: "mcp__skills__manage_skills", reason, errorClass, httpStatus,
            terminal: { content: content(`\`\`\`\nMoyai tool error: ${errorClass}\n${line}\n\`\`\``) } },
        ]
      }),
      { name: "skills: manage_skills", reason: "skills.management_failed", errorClass: "skills.management_failed",
        terminal: { content: content("Moyai tool error: skills.management_failed\nCould not verify the outcome. Check gateway state before retrying.") } },
      { name: "skills: manage_skills", reason: "network error", errorClass: "skills.management_network_error",
        terminal: { content: content("Moyai tool error: skills.management_network_error\nCould not verify the outcome due to a network error. Check gateway state before retrying.") } },
      { name: "Computer · browser", reason: "HTTP 504", errorClass: "computer.browser_navigation_network_error",
        action: "navigate", route: "grafana.example", operation: "page.goto", browserCause: "HTTP 504",
        start: { rawInput: { action: "navigate" } },
        terminal: { status: "completed", rawInput: { action: "navigate", url: "https://grafana.example/d/abc?auth=" + secrets[0] },
          rawOutput: { result: { isError: true, content: [
            { type: "text", text: output("Moyai tool error: computer.browser_navigation_network_error\nBrowser network error (HTTP 504).\nBrowser failure: page.goto (HTTP 504)") },
          ] } } } },
      { name: "Computer · browser", reason: "computer.browser_timeout", errorClass: "computer.browser_timeout",
        action: "click",
        start: { rawInput: { server: "computer", tool: "browser", arguments: { action: "click", ref: "e1" } } },
        terminal: { rawOutput: { result: { isError: true, content: [
          { type: "text", text: "Moyai tool error: computer.browser_timeout\nBrowser operation timed out." },
        ] } } } },
      { name: "Computer · browser", reason: "computer.browser_navigation_network_error", errorClass: "computer.browser_navigation_network_error",
        operation: "page.goto", browserCause: "net::ERR_CONNECTION_REFUSED",
        terminal: { content: content("```\nMoyai tool error: computer.browser_navigation_network_error\nBrowser operation failed.\nBrowser failure: page.goto (net::ERR_CONNECTION_REFUSED)\n```") } },
      { name: "Computer · browser", reason: "computer.browser_action_failed", errorClass: "computer.browser_action_failed",
        terminal: { content: content("Moyai tool error: computer.browser_action_failed\nBrowser operation failed.\nBrowser failure: page.goto (" + sensitive[0] + ")") } },
      { name: "Computer · browser", reason: "computer.browser_action_failed", errorClass: "computer.browser_action_failed",
        terminal: { content: content("Moyai tool error: computer.browser_action_failed\nBrowser operation failed.\nBrowser failure: locator." + secrets[0] + " (TimeoutError)") } },
      { name: "Computer · browser",
        terminal: { status: "completed", content: content("Request a private sign-in.") } },
      { name: "timeout", reason: "request timed out", errorClass: "TimeoutError", progress: output("Deadline exceeded") },
      { name: "streamed-stderr", reason: "network error",
        progress: { stdout: "Source not found", stderr: output("connect ECONNREFUSED") } },
      { name: "terminal-content", reason: "invalid arguments", progress: "Source not found",
        terminal: { content: content(output("Invalid arguments")) } },
      { name: "malformed-content", reason: "tool call failed",
        terminal: { content: [{ type: "content", content: { type: "text", text: 42 } }] } },
      { name: "long-output", reason: "request timed out",
        terminal: { rawOutput: "x".repeat(9000) + "\n" + output("Deadline exceeded") } },
      { name: "stderr-tail", reason: "network error",
        progress: [{ stderr: "x".repeat(65_536) + "\nconnect ECONN" }, { stderr: output("REFUSED") }],
        terminal: { rawOutput: { stdout: "Source not found" } } },
      { name: "cancelled", reason: "request cancelled", terminal: { rawOutput: output("Request aborted") } },
      { name: "mcp__litellm__litellm_share_artifact", reason: "request cancelled", errorClass: "mcp.cancelled",
        terminal: { rawOutput: output("Request aborted") } },
      { name: "mcp__litellm__litellm_publish_artifact", reason: "request timed out", errorClass: "mcp.upstream_timeout",
        terminal: { rawOutput: output("Deadline exceeded") } },
      { name: "limit", reason: "rate or quota limit exceeded",
        terminal: { content: content(output("This bot has reached its background task limit.")) } },
      { name: "connection", reason: "network error", terminal: { rawOutput: output("connect ECONNREFUSED") } },
      { name: "mcp__images__generate_image", errorClass: "image.reference_unreadable", reason: "image.reference_unreadable",
        terminal: { content: content("```\n" + output("Moyai tool error: image.reference_unreadable\nUnreadable file") + "\n```") } },
      { name: "mcp__moyai__github_pr_checks", errorClass: "github.checks_access_denied", reason: "github.checks_access_denied",
        terminal: { content: content("```\n" + output("Moyai tool error: github.checks_access_denied\nGitHub API error (403): Forbidden") + "\n```") } },
      { name: "mcp__moyai__github_pr_checks", reason: "request timed out", errorClass: "mcp.upstream_timeout",
        terminal: { content: content(output("Moyai tool error: github.checks_unknown\nGitHub request timed out")) } },
      { name: "mcp__moyai__github_pr_checks", reason: "permission denied", nonExecutionKind: "automode-blocked",
        terminal: { content: content(output("Moyai tool error: github.checks_unavailable\nGitHub request timed out")),
          _meta: { claudeCode: { nonExecutionKind: "automode-blocked" } } } },
      { name: "mcp__slack_files__send_file", errorClass: "slack.file_unreadable", reason: "slack.file_unreadable",
        terminal: { rawOutput: { content: [{ type: "text", text: output("Moyai tool error: slack.file_unreadable\nChoose a regular file.") }] } } },
      { name: "mcp__wait__wait_for_task", reason: "wait.watch_file_rejected", errorClass: "wait.watch_file_rejected",
        detail: "status_file: unreadable",
        terminal: { content: content(output("Moyai tool error: wait.watch_file_rejected\nWatch regular, non-hidden files inside the workspace. " +
          "Rejected status_file: the file is not readable. Create the log and status files inside the Moyai workspace (/workspace).")) } },
      { name: "wait: wait_for_task", reason: "wait.watch_file_rejected", errorClass: "wait.watch_file_rejected",
        terminal: { content: content(output("Moyai tool error: wait.watch_file_rejected\nWatch regular, non-hidden files inside the workspace.")) } },
      { name: "mcp__onepassword__list_onepassword", reason: "onepassword.no_match", errorClass: "onepassword.no_match", httpStatus: 404,
        terminal: { content: content(output("Moyai tool error: onepassword.no_match\nNo unique match. List names and use the exact IDs.")) } },
      { name: "onepassword: use_onepassword_field", reason: "onepassword.access_denied", errorClass: "onepassword.access_denied", httpStatus: 403,
        terminal: { content: content(output("Moyai tool error: onepassword.access_denied\n1Password access was denied for this turn (HTTP 403).")) } },
      { name: "mcp__onepassword__list_onepassword", reason: "onepassword.lookup_failed", errorClass: "onepassword.lookup_failed", httpStatus: undefined,
        terminal: { content: content(output("Moyai tool error: onepassword.lookup_failed\nCould not retrieve the requested 1Password data.")) } },
      { name: "mcp__litellm__litellm_publish_artifact", reason: "artifact.upstream_error", errorClass: "artifact.upstream_error", httpStatus: 504,
        terminal: { content: content(output("Moyai tool error: artifact.upstream_error\nLiteLLM could not complete this MCP request (HTTP 504). " +
          "The publish may or may not have completed, and it was not retried.")) } },
      { name: "litellm: litellm_publish_files", reason: "artifact.rate_limited", errorClass: "artifact.rate_limited", httpStatus: 429,
        terminal: { content: content("```\n" + output("Moyai tool error: artifact.rate_limited\nLiteLLM could not complete this MCP request (HTTP 429).") + "\n```") } },
      { name: "mcp__litellm__litellm_publish_artifact", reason: "artifact.upstream_error", errorClass: "artifact.upstream_error", httpStatus: undefined,
        terminal: { content: content(output("The page could not be stored. Ask the gateway admin to check artifact storage.")) } },
      { name: "slack_files: send_file", reason: "tool call failed", errorClass: "mcp.tool_failed",
        detail: "Connector did not provide a safe error detail",
        terminal: { content: content(output("Moyai tool error: github.checks_not_found\nNot available.")) } },
      { name: "mcp__litellm__grafana-query_tempo_metrics", reason: "HTTP 404: not_found", errorClass: "mcp.not_found",
        detail: "Issue #13777 was deleted on Dec 21.",
        terminal: { rawOutput: { result: { isError: true, content: [{ type: "text", text: JSON.stringify({
          error: { code: "not_found", message: output("Issue #13777 was deleted on Dec 21."), status: 404, tool: "get_issue", request_id: randomUUID() },
        }) }] } } } },
      { name: "litellm: grafana-query_prometheus", reason: "request timed out", errorClass: "mcp.upstream_timeout",
        terminal: { rawOutput: { result: { content: [{ type: "text", text: output("MCP error -32001: request timed out after 10000ms") }] } } } },
      { name: "mcp__litellm__grafana-query_tempo_metrics", reason: "tool call failed", errorClass: "mcp.tool_failed",
        detail: "Connector did not provide a safe error detail",
        terminal: { rawOutput: { stdout: "Fetched page one", result: { content: [{ type: "text", text: output("Moyai tool error: github.checks_not_found\nNot available.") }] } } } },
      { name: "mcp__litellm__grafana-query_tempo_metrics", reason: "tool call failed", errorClass: "mcp.tool_failed",
        detail: "cursor expired",
        terminal: { rawOutput: { stdout: "Fetched page one", result: { content: [{ type: "text", text: "Error:" }, { type: "text", text: output("cursor expired") }] } } } },
      { name: "mcp__litellm__grafana-query_tempo_metrics", reason: "tool call failed", errorClass: "mcp.tool_failed",
        detail: "Unexpected response",
        terminal: { rawOutput: { result: { content: [{ type: "text", text: output("Unexpected response") }] } } } },
      { name: "mcp__litellm__grafana-query_loki_logs", reason: "HTTP 502: upstream_error", errorClass: "mcp.upstream_error",
        detail: "Loki query failed.",
        terminal: { status: "completed", rawOutput: { result: { isError: true, content: [{ type: "text", text: JSON.stringify({
          error: { code: "upstream_error", message: output("Loki query failed."), status: 502 },
        }) }] } } } },
      { name: "images: generate_image", reason: "HTTP 400", errorClass: "mcp.http_error",
        terminal: { content: content(output("Moyai tool error: " + secrets[0] + "\nHTTP 400")) } },
      { name: "another tool", reason: "HTTP 400",
        terminal: { content: content(output("Moyai tool error: image.denied\nHTTP 400")) } },
      { name: "mcp-invalid-params", reason: "invalid arguments",
        terminal: { content: content(output("MCP error -32602: schema mismatch")) } },
      { name: "mcp-method-not-found", reason: "not found",
        terminal: { content: content(output("MCP error -32601: unknown method")) } },
      { name: "mcp-timeout", reason: "request timed out",
        terminal: { content: content(output("MCP error -32001: upstream failure")) } },
      { name: "mcp-handoff-required", reason: "credential handoff required",
        terminal: { content: content(output("The original requester must start a fresh turn before this operation can continue.")) } },
      { name: "unknown", reason: "tool call failed", terminal: { rawOutput: output("Unexpected response") } },
      { name: "empty", reason: "tool call failed" },
      { name: "success", terminal: { status: "completed", rawOutput: output("HTTP 500") } },
    ]
    const req = request()
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...req, prompt: "tool-span-outcomes",
      env: { ...req.env, ACP_TEST_TOOL_OUTCOMES: JSON.stringify(cases.map(({ reason, errorClass, nonExecutionKind, decisionReasonType, httpStatus, operation, browserCause, ...outcome }) => outcome)) } },
    root, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.at(-1), { type: "complete", text: "tool-span-outcomes", blankFinal: false, usage: undefined })

    const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.tool_call")
    assert.equal(spans.length, cases.length)
    for (const [i, outcome] of cases.entries()) {
      const { name, reason, errorClass, nonExecutionKind, decisionReasonType, action, route, operation, browserCause } = outcome
      const span = spans.find(item => item.attributes["moyai.tool.call_id"] === "outcome-" + i)
      assert.ok(span, name)
      assert.equal(span.attributes["moyai.tool.name"], "progress" in outcome && outcome.progress ? "Bash" : name)
      assert.equal(span.attributes["moyai.tool.error.type"], errorClass, JSON.stringify({ name, status: span.status }))
      assert.equal(span.attributes["moyai.tool.error.detail"], "detail" in outcome ? outcome.detail : undefined, name)
      if (name === "mcp__moyai__github_view_pr" || name === "mcp__moyai__github_list_prs") {
        const result = events.find(event => event.type === "tool_result" && event.callId === "outcome-" + i)
        assert.ok(result?.type === "tool_result" && result.isError, name)
        assert.equal(result.details?.output, "Invalid arguments: " + outcome.detail, name)
      }
      const mcpServer = /^mcp__([\w-]{1,64})__./.exec(name)?.[1] ?? /^([\w-]{1,64}): \S/.exec(name)?.[1]
      assert.equal(span.attributes["moyai.tool.mcp.server"], reason ? mcpServer : undefined, name)
      assert.equal(span.attributes["moyai.tool.action"], action, name)
      assert.equal(span.attributes["moyai.tool.route"], route, name)
      assert.equal(span.attributes["moyai.tool.error.operation"], operation, name)
      assert.equal(span.attributes["moyai.tool.error.reason"], browserCause, name)
      if (errorClass?.startsWith("mcp.") && reason?.startsWith("HTTP ")) {
        assert.equal(span.attributes["http.response.status_code"], Number(reason.slice(5, 8)), name)
      }
      if ("httpStatus" in outcome) assert.equal(span.attributes["http.response.status_code"], outcome.httpStatus, name)
      assert.equal(span.attributes["moyai.tool.permission.non_execution_kind"], nonExecutionKind, name)
      assert.equal(span.attributes["moyai.tool.permission.decision_reason_type"], decisionReasonType, name)
      if (errorClass?.endsWith("_network_error") && reason?.startsWith("HTTP ")) {
        assert.equal(span.attributes["http.response.status_code"], Number(reason.slice(5, 8)))
      }
      if (errorClass?.startsWith("orchestration.moyai_api.")) {
        const status = Number(errorClass.slice(errorClass.lastIndexOf(".") + 1))
        assert.equal(span.attributes["http.response.status_code"], Number.isNaN(status) ? undefined : status, name)
      }
      if (reason) {
        assert.deepEqual(span.status, { code: SpanStatusCode.ERROR, message: reason }, name)
        assert.deepEqual(span.events.map(event => [event.name, event.attributes?.["exception.message"]]),
          [["exception", reason]], name)
      } else {
        assert.deepEqual(span.status, { code: SpanStatusCode.OK }, name)
        assert.deepEqual(span.events, [], name)
      }
      const exported = JSON.stringify({ status: span.status, attributes: span.attributes, events: span.events })
      for (const value of [...secrets, ...sensitive, "Authorization", "Cookie", "MY_PRIVATE_ENV"]) {
        assert.ok(!exported.includes(value), `${name} exported sensitive output`)
      }
    }
  })

  it("classifies plain-text MCP tool failures without exporting their details", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })

    const privateDetail = randomUUID()
    const laterStatusLine = "500: ".padEnd(4096 - privateDetail.length - 1, "x")
    const cases = [
      ["PostComment", "401: MCP server 'linear' requires authorization before tool 'linear-PostComment' can be called (upstream HTTP 401)", "upstream_auth", "HTTP 401: upstream_auth", 401],
      ["ListIssues", "MCP server 'linear' requires authorization before tool 'linear-ListIssues' can be called", "upstream_auth", "upstream_auth"],
      ["ListIssues", "403: MCP server 'linear' requires authorization before tool 'linear-ListIssues' can be called", "upstream_auth", "HTTP 403: upstream_auth", 403],
      // GitHub words a single sign-on denial without a status any other pattern reads.
      ["Search", "failed to get pull request: GET https://api.github.com/repos/acme/widgets/pulls/7: 403 Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.", "upstream_auth", "HTTP 403: upstream_auth", 403],
      ["Search", "Search timed out", "upstream_timeout", "request timed out"],
      ["Search", "Search timed out", "upstream_timeout", "request timed out", undefined, "HTTP 500 Internal Server Error"],
      ["Search", "HTTP 504 Gateway Timeout", "upstream_timeout", "request timed out", 504],
      ["RetrieveEntities", "Invalid arguments for linear-RetrieveEntities", "invalid_arguments", "invalid arguments"],
      ["RetrieveEntities", "Invalid arguments for linear-RetrieveEntities", "invalid_arguments", "invalid arguments", undefined, "HTTP 500 Internal Server Error"],
      ["Search", "HTTP 502 Bad Gateway", "upstream_error", "HTTP 502: upstream_error", 502],
      ["Search", "HTTP 429 Too Many Requests", "rate_limited", "HTTP 429: rate_limited", 429],
      ["Search", "HTTP 404 Not Found", "http_error", "HTTP 404", 404],
      ["grafana-query_tempo_metrics", "query failed with status 400: parse error", "http_error", "HTTP 400", 400],
      ["grafana-query_loki_logs", "request returned status code 502", "upstream_error", "HTTP 502: upstream_error", 502],
      ["grafana-query_prometheus", "request failed: status=500", "upstream_error", "HTTP 500: upstream_error", 500],
      ["grafana-query_prometheus", "request failed: status: 403", "upstream_auth", "HTTP 403: upstream_auth", 403],
      ["grafana-query_loki_logs", "request failed: 500 Internal Server Error", "upstream_error", "HTTP 500: upstream_error", 500],
      ["grafana-query_tempo_metrics", "504 Gateway Timeout", "upstream_timeout", "request timed out", 504],
      ["grafana-query_tempo_metrics", "400 Bad Request", "http_error", "HTTP 400", 400],
      ["grafana-search_tempo_traces", "query parse error. Consult TraceQL docs tools: parse error at line 1, col 10: syntax error: unexpected }", "invalid_arguments", "invalid arguments"],
      ["grafana-search_tempo_traces", "could not parse response: syntax error", "tool_failed", "tool call failed"],
      // A connector that could not decode one named argument rejected the call's input.
      ["Search", "failed to search issues: failed to parse filter_json: Client error: Invalid filter JSON: could not decode the public filter format: json: unknown field \"not\"", "invalid_arguments", "invalid arguments"],
      ["Search", "Search failed\nfailed to parse filter_json: Client error: unknown field", "tool_failed", "tool call failed"],
      ["Search", "failed to parse filter_json: unexpected end of JSON input", "tool_failed", "tool call failed"],
      ["Search", "failed to parse response_body: unexpected end of JSON input", "tool_failed", "tool call failed"],
      ["grafana-get_tempo_trace", "querying Tempo: reading response body: response body exceeds maximum size of 10485760 bytes; try narrowing your query", "response_too_large", "response too large"],
      ["grafana-query_tempo_metrics", "Query failed\n400 Bad Request", "tool_failed", "tool call failed"],
      ["grafana-query_tempo_metrics", "Query failed: 400 Internal Server Error", "tool_failed", "tool call failed"],
      ["Search", "Search failed\n500: result identifier", "tool_failed", "tool call failed"],
      ["Search", "Search timed out\n404: result identifier", "upstream_timeout", "request timed out"],
      ["Search", "Search failed\n".repeat(400) + laterStatusLine, "tool_failed", "tool call failed"],
      ["Search", "Permission denied by tool policy", "permission_denied", "permission denied"],
      ["Search", "fetch failed", "upstream_connection_error", "network error"],
      // The harness strips the reply body from a failed MCP transport POST, so no status survives.
      ["Search", "Streamable HTTP error: Error POSTing to endpoint: ", "upstream_connection_error", "MCP endpoint request failed"],
      ["Search", "Error POSTing to endpoint (HTTP 503): ", "upstream_error", "HTTP 503: upstream_error", 503],
      ["Search", "Error POSTing to endpoint: request timed out", "upstream_timeout", "request timed out"],
      ["Search", "Error POSTing to endpoint: " + "x".repeat(20_000), "upstream_connection_error", "MCP endpoint request failed"],
      ["Search", "MCP error -32601", "not_found", "not found"],
      // Only a whole first line names an unavailable tool; a mention inside another failure does not.
      ["Search", "MCP error -32602: Tool Search not found", "tool_unavailable", "tool unavailable in this turn"],
      ["Search", "<tool_use_error>Error: No such tool available: mcp__litellm__linear-Search. It exists but is not enabled in this context.</tool_use_error>", "tool_unavailable", "tool unavailable in this turn"],
      ["Search", "HTTP 502 Bad Gateway: No such tool available: Search", "upstream_error", "HTTP 502: upstream_error", 502],
      ["Search", "Search timed out after the index said MCP error -32602: Tool Search not found", "upstream_timeout", "request timed out"],
      ["Search", "Invalid arguments: No such tool available: Search", "invalid_arguments", "invalid arguments"],
      ["Search", "Request aborted", "cancelled", "request cancelled"],
      ["Search", "", "tool_failed", "tool call failed"],
      // A 400 keeps the sanitized first-line detail so the caller can change
      // the arguments instead of retrying the same call.
      // A status found below the first line leaves that line out of the detail.
      ["grafana-query_prometheus", "datasource proxy said no\nHTTP 400", "http_error", "HTTP 400", 400],
      ["grafana-query_prometheus", "400: start must come before end", "http_error", "HTTP 400", 400],
    ] as const
    const outcomes = cases.map(([tool, text, , , , laterText]) => ({
      name: "mcp__litellm__" + (tool.startsWith("grafana-") ? tool : "linear-" + tool),
      terminal: { status: "completed", rawOutput: { result: { isError: true, content: text
        ? [{ type: "text", text: text + "\n" + privateDetail }, ...(laterText ? [{ type: "text", text: laterText }] : [])] : [] } } },
    }))
    const req = request()
    await turn(bridge, { ...req, prompt: "tool-span-outcomes",
      env: { ...req.env, ACP_TEST_TOOL_OUTCOMES: JSON.stringify(outcomes) } })

    const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.tool_call")
    assert.equal(spans.length, cases.length)
    for (const [i, [, text, code, message, status]] of cases.entries()) {
      const span = spans.find(item => item.attributes["moyai.tool.call_id"] === "outcome-" + i)
      assert.ok(span, text)
      assert.equal(span.attributes["moyai.tool.error.type"], "mcp." + code, text)
      assert.equal(span.attributes["http.response.status_code"], status, text)
      assert.deepEqual(span.status, { code: SpanStatusCode.ERROR, message }, text)
    }
    const rejection = spans.find(item => item.attributes["moyai.tool.call_id"] === "outcome-" + (cases.length - 1))
    assert.equal(rejection?.attributes["moyai.tool.error.detail"], "start must come before end")
    const unrelated = spans.find(item => item.attributes["moyai.tool.call_id"] === "outcome-" + (cases.length - 2))
    assert.ok(unrelated)
    assert.equal(unrelated.attributes["moyai.tool.error.detail"], undefined)
    assert.ok(!JSON.stringify(spans.map(({ attributes, status, events }) => ({ attributes, status, events }))).includes(privateDetail))
  })

  it("classifies Grafana MCP transport and structured failures without exposing details", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })

    const privateDetail = randomUUID()
    const error = { code: "upstream_error", status: 503, message: privateDetail }
    const textResult = (text: string) => ({ result: { isError: true, content: [{ type: "text", text }] } })
    const cases = [
      ["query_tempo_metrics", textResult('Error POSTing to endpoint: {"error":"LiteLLM could not complete this MCP request. (HTTP 503: upstream_error)"}'), "upstream_error", 503],
      ["query_prometheus", textResult("MCP error -32000: Connection closed"), "upstream_connection_error"],
      ["search_tempo_traces", textResult('MCP server "litellm" is not connected'), "upstream_connection_error"],
      ["query_tempo_metrics", textResult("Failed to reconnect to litellm"), "upstream_connection_error"],
      ["query_prometheus", textResult("Streamable HTTP error: Error POSTing to endpoint"), "upstream_connection_error"],
      ["search_tempo_traces", { result: { isError: true, structuredContent: { error } } }, "upstream_error", 503, "completed"],
      ["query_tempo_metrics", { isError: true, structuredContent: { error } }, "upstream_error", 503, "completed"],
      ["query_prometheus", { result: { isError: true, structuredContent: {} } }, "tool_failed"],
      ["search_tempo_traces", textResult("Query result contains the words not connected"), "tool_failed"],
      ["query_tempo_metrics", textResult("MCP error -32000: query rejected"), "tool_failed"],
    ] as const
    const outcomes = cases.map(([tool, rawOutput, , , status = "failed"]) => ({
      name: "mcp__litellm__grafana-" + tool,
      terminal: { status, rawOutput },
    }))
    const req = request()
    await turn(bridge, { ...req, prompt: "tool-span-outcomes",
      env: { ...req.env, ACP_TEST_TOOL_OUTCOMES: JSON.stringify(outcomes) } })

    const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.tool_call")
    assert.equal(spans.length, cases.length)
    assert.deepEqual(cases.map((_, i) => {
      const span = spans.find(item => item.attributes["moyai.tool.call_id"] === "outcome-" + i)
      assert.ok(span)
      return [span.attributes["moyai.tool.error.type"], span.attributes["http.response.status_code"]]
    }), cases.map(([, , code, status]) => ["mcp." + code, status]))
    assert.ok(!JSON.stringify(spans.map(({ attributes, status, events }) => ({ attributes, status, events }))).includes(privateDetail))
  })

  it("records bounded connector error details for structured and fallback failures", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const secret = "sk-" + randomUUID()
    const textResult = (text: string) => ({ result: { isError: true, content: [{ type: "text", text }] } })
    const structured = (error: object) => textResult(JSON.stringify({ error }))
    const cases = [
      ["invalid_arguments", structured({ code: "invalid_arguments", message: "Invalid filter_json", retryable: false }), /filter_json/],
      ["tool_failed", structured({ code: "tool_failed", detail: "Cursor expired. Authorization: Bearer " + secret,
        message: "unused", retryable: false }), /Cursor expired/],
      ["tool_failed", textResult("\nfailed to search issues: cursor expired\n" + secret), /cursor expired/],
      ["tool_failed", textResult("cursor expired. " + "try another cursor ".repeat(25)), /cursor expired/],
      ["tool_failed", textResult(""), /\S/],
      ["tool_failed", structured({ code: "tool_failed", message: "Bearer " + secret }), /safe error detail/],
      // Claude Code appends the input schema when the tool was called before its schema was loaded.
      ["invalid_arguments", textResult("```\n" + JSON.stringify({ error: { code: "invalid_arguments", status: 400,
        message: "Unable to fetch issue!", retryable: false } }) + "\n\nThis tool's input schema was not in your prompt when you called it. " +
        'The input schema is: {"type":"object","properties":{"issue_id":{"type":["string","integer"]}},"required":["issue_id"]}\n' +
        "If your input does not match this schema, correct it and call the tool again.\n```"), /^Unable to fetch issue!$/],
      ["rate_limited", structured({ code: "rate_limited", retryable: true, retry_after_seconds: 1,
        message: "Connector rate limit exceeded. Wait 1 second before retrying, and send calls to this connector one at a time." }),
        /Wait 1 second before retrying/],
    ] as const
    const outcomes = cases.map(([, rawOutput]) => ({
      name: "mcp__litellm__pylon-search_issues", terminal: { status: "failed", rawOutput },
    }))
    const req = request()
    await turn(bridge, { ...req, prompt: "tool-span-outcomes",
      env: { ...req.env, ACP_TEST_TOOL_OUTCOMES: JSON.stringify(outcomes) } })
    const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.tool_call")
    assert.equal(spans.length, cases.length)
    for (const [i, [code, , expected]] of cases.entries()) {
      const span = spans.find(item => item.attributes["moyai.tool.call_id"] === "outcome-" + i)
      assert.ok(span)
      assert.equal(span.attributes["moyai.tool.error.type"], "mcp." + code)
      const detail = span.attributes["moyai.tool.error.detail"]
      assert.equal(typeof detail, "string")
      assert.match(String(detail), expected)
      assert.ok(String(detail).length <= 200)
    }
    assert.ok(!JSON.stringify(spans.map(({ attributes, status, events }) => ({ attributes, status, events }))).includes(secret))
  })

  it("records desktop acquisition failures without exposing display details", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    const computer = new Computer()
    const server = computerMcp(computer, new AbortController().signal)
    const client = new Client({ name: "computer-test", version: "1" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    t.after(async () => {
      await bridge.close(); await client.close(); await server.close(); await computer.close()
      await provider.shutdown(); trace.disable()
    })
    t.mock.method(Display, "start", async () => { throw new Error("private display startup details") })
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const result = await client.callTool({ name: "desktop", arguments: { action: "list_apps" } })
    assert.equal(result.isError, true)
    const req = request()
    await turn(bridge, { ...req, prompt: "tool-span-outcomes", env: { ...req.env, ACP_TEST_TOOL_OUTCOMES: JSON.stringify([
      { name: "mcp__computer__desktop", terminal: { rawOutput: { result } } },
    ]) } })
    const span = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.tool_call")
    assert.ok(span)
    assert.equal(span.attributes["moyai.tool.error.type"], "computer.desktop_acquire_failed", JSON.stringify(span.status))
    assert.equal(span.status.code, SpanStatusCode.ERROR)
    assert.doesNotMatch(JSON.stringify({ attributes: span.attributes, events: span.events, status: span.status }), /private display startup details|Could not prepare/)
  })

  it("records safe computer failures when a later ACP update identifies the call", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const req = request()
    const result = { isError: true, content: [{ type: "text", text: "Moyai tool error: computer.cancelled\nPrivate result" }] }
    await turn(bridge, { ...req, prompt: "tool-span-outcomes", env: { ...req.env, ACP_TEST_TOOL_OUTCOMES: JSON.stringify([
      { name: "Tool", terminal: { title: "mcp__computer__request_handoff", rawOutput: { result } } },
      { name: "Tool", terminal: { rawOutput: { result } } },
    ]) } })
    const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.tool_call")
    assert.deepEqual(spans.map(span => [
      span.attributes["moyai.tool.call_id"], span.attributes["moyai.tool.error.type"],
    ]), [["outcome-0", "computer.cancelled"], ["outcome-1", undefined]])
    assert.equal(spans[0].attributes["moyai.tool.name"], "Computer · request_handoff")
    // A cancel is neither a tool failure nor a success: unset status, named outcome, no exception event.
    assert.deepEqual(spans[0].status, { code: SpanStatusCode.UNSET })
    assert.equal(spans[0].attributes["moyai.tool.outcome"], "cancelled")
    assert.deepEqual(spans[0].events, [])
    // The same text from a tool that does not own the class stays a failure.
    assert.equal(spans[1].status.code, SpanStatusCode.ERROR)
    assert.equal(spans[1].attributes["moyai.tool.outcome"], undefined)
  })

  it("records allowlisted MCP and builtin tool failure classes on ACP spans", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })

    const privateInput = randomUUID()
    const text = (message: string) => ({ type: "text", text: message + "\n" + privateInput })
    const raw = (message: string) => ({ rawOutput: { result: { content: [text(message)] } } })
    const content = (message: string) => ({ content: [{ type: "content", content: text(message) }] })
    const exact = (message: string) => ({ content: [{ type: "content", content: { type: "text", text: message } }] })
    const cases = [
      ["mcp__moyai__github_workflow_runs", "github.workflow_runs_rate_limited", raw("Moyai tool error: github.workflow_runs_rate_limited")],
      ["moyai: github_merge_pr", "github.merge_pr_not_mergeable", content("Moyai tool error: github.merge_pr_not_mergeable")],
      ["mcp__moyai__github_close_pr", "github.close_pr_not_found", content("```\nMoyai tool error: github.close_pr_not_found")],
      ["mcp__slack_files__download_profile_picture", "slack.avatar_user_not_found", content("Moyai tool error: slack.avatar_user_not_found")],
      ["slack_files: download_profile_picture", "slack.avatar_interrupted", content("Moyai tool error: slack.avatar_interrupted")],
      ["mcp__computer__browser", "computer.browser_navigation_timeout", content("Moyai tool error: computer.browser_navigation_timeout")],
      ["Computer · browser", "computer.browser_navigation_network_error", raw("Moyai tool error: computer.browser_navigation_network_error")],
      ["mcp__moyai__github_close_pr", "mcp.tool_failed", raw("Moyai tool error: github.merge_pr_not_mergeable")],
      ["moyai: github_workflow_runs", "mcp.tool_failed", raw("Moyai tool error: github.workflow_runs_" + privateInput)],
      ["mcp__computer__desktop", undefined, content("Moyai tool error: computer.browser_navigation_timeout")],
      ["Read", "read.not_found", { rawOutput: "ENOENT: /workspace/" + privateInput }],
      ["Read", "read.is_directory", content("EISDIR: illegal operation on a directory")],
      ["Read", "read.permission_denied", { rawOutput: { error: { message: "EACCES: " + privateInput } } }],
      ["Read", "read.too_large", content("File content exceeds maximum allowed tokens")],
      ["Read", "read.invalid_arguments", content("Invalid offset")],
      ["Read", "read.not_found", {}, { stderr: "ENOENT: /workspace/" + privateInput }],
      ["Read", "read.failed", {}],
      ["Read", undefined, { ...content("ENOENT"), status: "completed" }],
      ["WebSearch", "web_search.rate_limited", content("Received HTTP status 429")],
      ["WebSearch", "web_search.timeout", content("Search timed out")],
      ["WebSearch", "web_search.network_error", content("fetch failed")],
      ["WebSearch", "web_search.invalid_arguments", content("Invalid query")],
      ["WebSearch", "web_search.rate_limited", {}, { output: "Received HTTP status 429 for " + privateInput }],
      ["WebSearch", "web_search.failed", content("Unexpected response")],
      ["WebFetch", "web_fetch.network_error", { rawOutput: "getaddrinfo ENOTFOUND " + privateInput }],
      ["WebFetch", "web_fetch.timeout", content("timeout of 60000ms exceeded")],
      ["WebFetch", "web_fetch.rate_limited", content("Request failed with status code 429")],
      ["WebFetch", "web_fetch.blocked", content("Unable to verify if domain is safe to fetch")],
      ["WebFetch", "web_fetch.invalid_arguments", content("Invalid URL")],
      // Words in the requested host or URL do not choose the class.
      ["WebFetch", "web_fetch.network_error", content("getaddrinfo ENOTFOUND timeout.example")],
      ["WebFetch", "web_fetch.timeout", content("connect ETIMEDOUT rate-limited.example:443")],
      ["WebFetch", "web_fetch.failed", content("Request to https://rate-limited.example/timeout was refused")],
      ["WebFetch", "web_fetch.failed", content("Unexpected response")],
      ["WebFetch", undefined, { ...content("The server returned HTTP 404 Not Found."), status: "completed" }],
      // OpenCode names the same built-in tools in lowercase.
      ["read", "read.not_found", content("File not found: /workspace/missing.jpg")],
      ["read", "read.failed", {}],
      ["websearch", "web_search.network_error", content("fetch failed")],
      ["websearch", "web_search.failed", content("Unexpected response")],
      ["webfetch", "web_fetch.timeout", content("timeout of 60000ms exceeded")],
      ["read", undefined, { ...content("File not found"), status: "completed" }],
      ["TaskStop", "task_stop.not_running", content("Task b1 is not running (status: completed)")],
      ["TaskStop", "task_stop.not_found", { rawOutput: "No task found with ID: " + privateInput }],
      ["TaskStop", "task_stop.failed", content("Unexpected response")],
      ["TaskStop", undefined, { ...content("Task b1 is not running"), status: "completed" }],
      // The Claude ACP adapter's closing line for a call the harness never ran is not a tool failure class.
      ["mcp__moyai__github_comment_on_pr", "harness.tool_not_run", exact("Claude stopped this tool call before it ran.")],
      ["TaskStop", "harness.tool_not_run", exact("Claude stopped this tool call before it ran.")],
      ["mcp__wait__wait_for_task", "harness.tool_no_result", exact("Claude ended the turn without returning a result for this tool.")],
      ["mcp__moyai__github_comment_on_pr", "mcp.tool_failed", content("Claude stopped this tool call before it ran.")],
    ] as const
    const req = request()
    await turn(bridge, { ...req, prompt: "tool-span-outcomes", env: { ...req.env,
      ACP_TEST_TOOL_OUTCOMES: JSON.stringify(cases.map(([name, , terminal, progress]) => ({ name, terminal, progress }))) } })

    const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.tool_call")
    assert.equal(spans.length, cases.length)
    for (const [index, [name, errorClass]] of cases.entries()) {
      const span = spans.find(item => item.attributes["moyai.tool.call_id"] === "outcome-" + index)
      assert.ok(span, name)
      assert.equal(span.attributes["moyai.tool.error.type"], errorClass, name)
      if (errorClass) {
        const message = errorClass === "mcp.tool_failed" ? "tool call failed" : errorClass
        assert.deepEqual(span.status, { code: SpanStatusCode.ERROR, message }, name)
        assert.deepEqual(span.events.map(event => event.attributes?.["exception.message"]), [message], name)
      }
      assert.ok(!JSON.stringify({ status: span.status, attributes: span.attributes, events: span.events }).includes(privateInput), name)
    }
  })

  it("exports canonical Bash tool names and shell failure classes from ACP updates", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })

    const outcomes = [
      { start: { kind: "execute", title: "Run false" },
        terminal: { _meta: { terminal_exit: { terminal_id: "outcome-0", exit_code: 1, signal: null } } } },
      { start: { kind: "execute", title: "Run shell", name: "shell" },
        terminal: { _meta: { terminal_exit: { terminal_id: "outcome-1", exit_code: null, signal: "SIGTERM" } } } },
      { start: { kind: "execute", title: "Run timed command" },
        terminal: { rawOutput: "Command timed out after 5000 ms" } },
      { start: { kind: "execute", title: "Start process" },
        terminal: { rawOutput: { error: { message: "spawn /missing-shell ENOENT" } } } },
      { start: { kind: null, title: "Run another command" },
        terminal: { kind: "execute", rawOutput: "Exit code 2\nUnexpected response" } },
      { start: { kind: "execute", title: "Run true" }, terminal: { status: "completed" } },
      { start: { kind: "execute", title: "Run unknown command" }, terminal: {} },
      { start: { kind: null, title: "Infer shell from input", rawInput: { command: "false" } },
        terminal: { rawOutput: { exitCode: 1 }, _meta: { terminal_exit: { terminal_id: "other", signal: "SIGTERM" } } } },
      { name: "mcp__example__inspect", terminal: { rawOutput: { stderr: "Exit code 3" } } },
    ]
    const req = request()
    await turn(bridge, { ...req, prompt: "tool-span-outcomes",
      env: { ...req.env, ACP_TEST_TOOL_OUTCOMES: JSON.stringify(outcomes) } })

    const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.tool_call")
    const telemetry = spans.map(span => [
      span.attributes["moyai.tool.name"], span.attributes["moyai.tool.error.type"], span.status.message,
    ])
    t.diagnostic(JSON.stringify(telemetry))
    assert.deepEqual(telemetry, [
      ["Bash", "NonZeroExitCode", "command exited with a non-zero code"],
      ["Bash", "Signal", "command terminated by signal"],
      ["Bash", "TimeoutError", "request timed out"],
      ["Bash", "SpawnError", "failed to spawn command"],
      ["Bash", "NonZeroExitCode", "command exited with a non-zero code"],
      ["Bash", undefined, undefined],
      ["Bash", undefined, "tool call failed"],
      ["Bash", "NonZeroExitCode", "command exited with a non-zero code"],
      ["mcp__example__inspect", "mcp.tool_failed", "tool call failed"],
    ])
  })

  it("streams redacted agent_thought_chunk and plan updates", async t => {
    const bridge = new AcpBridge({ toolUpdateIntervalMs: 0 })
    t.after(() => bridge.close())
    const secret = ["tok", randomUUID().replaceAll("-", "")].join("_")
    const events: RunnerStreamEvent[] = []
    await withRedactedSecrets([secret], () => bridge.runTurn(
      { ...request(), runId: "thought-plan", prompt: "thought-plan:" + secret },
      root,
      new AbortController().signal,
      event => events.push(event),
    ))
    const thoughts = events.filter((e): e is Extract<RunnerStreamEvent, { type: "thought_delta" }> => e.type === "thought_delta")
    assert.ok(thoughts.length >= 1)
    const combined = thoughts.map(e => e.text).join("")
    assert.ok(!combined.includes(secret))
    assert.ok(combined.includes("Checking token [REDACTED]"))
    assert.ok(combined.includes("Ready to edit."))
    const plans = events.filter((e): e is Extract<RunnerStreamEvent, { type: "plan" }> => e.type === "plan")
    assert.equal(plans.length, 1)
    assert.deepEqual(plans[0].entries, [
      { content: "Inspect [REDACTED]", status: "completed", priority: "high" },
      { content: "Apply fix", status: "in_progress", priority: "medium" },
    ])
  })

  it("batches thought chunks without newlines while the prompt is still running and holds split secrets", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const secret = randomUUID()
    const events: RunnerStreamEvent[] = []
    await withRedactedSecrets([secret], () => bridge.runTurn(
      { ...request(), prompt: "thought-timer:" + secret }, root, new AbortController().signal, event => events.push(event),
    ))
    const output = events.filter(e => e.type === "thought_delta" || e.type === "delta")
    assert.deepEqual(output, [
      { type: "thought_delta", text: "think ".repeat(50) },
      { type: "thought_delta", text: "[REDACTED] before answering" },
      { type: "delta", text: "Answer" },
    ])
  })

  for (const exit of ["complete", "error", "cancel"]) {
    it(`flushes buffered thought on prompt ${exit}`, async t => {
      const bridge = new AcpBridge()
      t.after(() => bridge.close())
      const controller = new AbortController()
      const events: RunnerStreamEvent[] = []
      const turn = bridge.runTurn({ ...request(), prompt: "thought-exit:" + exit }, root, controller.signal, event => {
        events.push(event)
        if (event.type === "plan") controller.abort()
      })
      if (exit === "complete") await turn
      else await assert.rejects(turn, exit === "cancel" ? { name: "AbortError" } : /fixture failed/)
      assert.deepEqual(events.filter(e => e.type === "thought_delta"), [{ type: "thought_delta", text: "Buffered thought" }])
      if (exit === "complete") assert.equal(events.at(-2)?.type, "thought_delta")
    })
  }

  it("keeps streaming thoughts after overlapping secrets split across updates", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const shortSecret = randomUUID()
    const longSecret = shortSecret + "XYZ"
    const events: RunnerStreamEvent[] = []
    await withRedactedSecrets([shortSecret, longSecret], () => bridge.runTurn(
      { ...request(), prompt: "thought-overlap:" + longSecret }, root, new AbortController().signal, event => events.push(event),
    ))
    assert.deepEqual(events.filter(e => e.type === "thought_delta"), [
      { type: "thought_delta", text: "Checking " },
      { type: "thought_delta", text: "[REDACTED] before answering" },
    ])
  })

  it("emits an uncompleted secret prefix on the terminal flush while still redacting full secrets", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const secret = randomUUID()
    const events: RunnerStreamEvent[] = []
    await withRedactedSecrets([secret], () => bridge.runTurn(
      { ...request(), prompt: "thought-prefix:" + secret }, root, new AbortController().signal, event => events.push(event),
    ))
    assert.deepEqual(events.filter(e => e.type === "thought_delta"), [
      { type: "thought_delta", text: `key [REDACTED] tail ${secret.slice(0, Math.floor(secret.length / 2))}` },
    ])
  })

  it("keeps a thought that fits the stream limit untruncated across the terminal flush", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const text = "x".repeat(THOUGHT_STREAM_LIMITS.maxBytes)
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...request(), prompt: "thought-limit:" + text }, root, new AbortController().signal, event => events.push(event))
    const thoughtText = events.flatMap(e => e.type === "thought_delta" ? [e.text] : []).join("")
    assert.equal(thoughtText, text)
  })

  it("redacts a secret cut short by the thought capture limit", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const secret = randomUUID().repeat(4)
    const prefix = secret.slice(0, secret.length / 2)
    const captureLimit = 2 * THOUGHT_STREAM_LIMITS.maxBytes
    const repeated = `${secret} `.repeat(Math.floor((captureLimit - prefix.length) / (secret.length + 1)))
    const text = repeated.padEnd(captureLimit - prefix.length) + secret
    const events: RunnerStreamEvent[] = []
    await withRedactedSecrets([secret], () => bridge.runTurn(
      { ...request(), prompt: "thought-limit:" + text }, root, new AbortController().signal, event => events.push(event),
    ))
    const thoughtText = events.flatMap(e => e.type === "thought_delta" ? [e.text] : []).join("")
    assert.ok(!thoughtText.includes(prefix))
    assert.ok(thoughtText.endsWith("[REDACTED]\n[… truncated]"))
  })

  it("cancels a prompt, keeps a responsive process, and never replays a dispatched prompt", async t => {
    const bridge = new AcpBridge({ promptTimeoutMs: 500 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const pid = (await messages()).at(-1)!.pid
    const abort = new AbortController()
    const hang = { ...req, runId: "cancel", prompt: "hang", nativeSessionId }
    await assert.rejects(bridge.runTurn(hang, root, abort.signal, event => {
      if (event.type === "delta") abort.abort()
    }), { name: "AbortError" })
    await turn(bridge, { ...req, runId: "after-cancel", nativeSessionId })
    assert.deepEqual((await messages()).slice(-3).map(line => [line.method, line.pid]), [
      ["session/cancel", pid], ["moyai/health", pid], ["session/prompt", pid],
    ])
    const mark = (await messages()).length
    await assert.rejects(bridge.runTurn(hang, root, new AbortController().signal, () => {}), /timed out during prompt \(no activity\)/)
    assert.deepEqual((await messages()).slice(mark).map(line => line.method), ["moyai/health", "session/prompt"])
    await turn(bridge, { ...req, runId: "after-timeout", nativeSessionId })
    assert.notEqual((await messages()).at(-1)!.pid, pid)
  })

  it("expires a pending Hermes approval when its ACP tool update closes it", { timeout: 10_000 }, async t => {
    const bridge = new AcpBridge()
    const hermes = DEFAULT_HARNESSES.find(harness => harness.id === "hermes")!
    const executable = join(root, hermes.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    t.after(() => rm(executable))
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const events: RunnerStreamEvent[] = []
    const mark = (await messages()).length
    await bridge.runTurn({ ...request(), harness: hermes, prompt: "expired-edit-approval", permissionMode: "ask" },
      root, t.signal, event => events.push(event))
    const answer = (await messages()).slice(mark).find(line => line.method === "permission/answer")
    assert.deepEqual(answer?.outcome, { outcome: "cancelled" })
    const requested = events.find(event => event.type === "approval_request")
    assert.ok(requested)
    assert.deepEqual(events.filter(event => event.type !== "approval_request" && "approvalId" in event),
      [{ type: "approval_expired", approvalId: requested.approvalId }])
    const approval = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.approval")
    assert.equal(approval?.status.message, "ACP permission request expired")
  })

  it("asks the owner a runner tool's question and expires it on timeout or a dropped call, but not on a stopped turn", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const ask = (act: (approvalId: string, call: AbortController, turn: AbortController) => void, timeoutMs = 60_000) => {
      const call = new AbortController(), turn = new AbortController()
      const seen: string[] = []
      return bridge.askOwner({ toolName: "Question", summary: "Allow it?" }, {
        sessionId: "session", runId: "run", ownerKey: "owner-key", signal: turn.signal, onExpiry: () => seen.push("tracked"),
        emit: event => {
          seen.push(event.type)
          if (event.type === "approval_request") act(event.approvalId, call, turn)
        },
      }, AbortSignal.any([call.signal, turn.signal]), timeoutMs).then(answer => [answer, ...seen])
    }
    assert.deepEqual(await ask(id => bridge.resolveApproval(id, true)), ["approved", "approval_request"])
    assert.deepEqual(await ask(id => bridge.resolveApproval(id, false)), ["denied", "approval_request"])
    let expired = ""
    assert.deepEqual(await ask(id => { expired = id }, 5), ["expired", "approval_request", "tracked", "approval_expired"])
    assert.equal(bridge.resolveApproval(expired, true), false)
    assert.deepEqual(await ask((_, call) => call.abort()), ["expired", "approval_request", "tracked", "approval_expired"])
    assert.deepEqual(await ask((_, _call, turn) => turn.abort()), ["expired", "approval_request"])
  })

  it("holds the next Hermes model request until expiry is acknowledged", async t => {
    const hermes = DEFAULT_HARNESSES.find(harness => harness.id === "hermes")!
    const executable = join(root, hermes.command)
    await writeFile(executable, adapter, { mode: 0o700 })
    const app = createRunnerApp({ workspaceDir: root })
    const dispatcher = new Agent()
    let committed = false
    const gateway = createServer((_req, res) => {
      res.writeHead(committed ? 200 : 403).end("{}")
    })
    t.after(async () => {
      await dispatcher.destroy()
      await app.close()
      await new Promise<void>(resolve => gateway.close(() => resolve()))
      await rm(executable)
    })
    const runner = await app.listen({ host: "127.0.0.1", port: 0 })
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
    const port = (gateway.address() as { port: number }).port
    const req = { ...request(), harness: hermes, prompt: "resume-after-expiry", permissionMode: "ask" as const,
      gatewayBaseUrl: `http://127.0.0.1:${port}/api/internal/gateway/v1` }
    const forwarded: boolean[] = []
    const fetchOriginal = globalThis.fetch
    t.mock.method(globalThis, "fetch", (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (url === req.gatewayBaseUrl + "/chat/completions") forwarded.push(committed)
      return fetchOriginal(url, { ...init, dispatcher } as RequestInit)
    })
    let received!: () => void
    const relayRequest = new Promise<void>(resolve => { received = resolve })
    const handle = AcpRelaySession.prototype.handle
    t.mock.method(AcpRelaySession.prototype, "handle", function (this: AcpRelaySession, ...args: Parameters<typeof handle>) {
      const result = handle.apply(this, args)
      if (args[0] === "gateway/v1/chat/completions") received()
      return result
    })
    const response = await fetch(runner + "/turns", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req),
      signal: AbortSignal.timeout(10_000),
    })
    assert.equal(response.status, 200)
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ""
    const events: RunnerStreamEvent[] = []
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const lines = (buffer + value).split("\n")
      buffer = lines.pop()!
      for (const line of lines.filter(Boolean)) {
        const event = RunnerStreamEventSchema.parse(JSON.parse(line))
        events.push(event)
        if (event.type !== "approval_expired") continue
        await Promise.race([relayRequest, delay(3000, undefined, { ref: false })
          .then(() => assert.fail("Hermes did not reach the local model relay"))])
        assert.deepEqual(forwarded, [])
        const decided = await app.inject({ method: "POST", url: `/approvals/${event.approvalId}/decide`, payload: { approved: true } })
        assert.equal(decided.statusCode, 404)
        const acknowledge = (runId: string) => app.inject({
          method: "POST", url: `/turns/${runId}/approvals/${event.approvalId}/acknowledge-expiry`,
        })
        assert.equal((await acknowledge("unrelated-run")).statusCode, 404)
        assert.deepEqual(forwarded, [])
        committed = true
        assert.equal((await acknowledge(req.runId)).statusCode, 204)
        assert.equal((await acknowledge(req.runId)).statusCode, 204)
      }
    }
    assert.equal(events.at(-1)?.type, "complete")
    assert.deepEqual(forwarded, [true])
  })

  it("keeps active prompts alive past promptTimeoutMs and pauses during approval", { timeout: 30_000 }, async t => {
    // Node 22's mock Timeout.refresh() is a no-op. Use a clock that reschedules
    // the inactivity deadline while leaving child processes and I/O on real time.
    const clock = install({ toFake: ["setTimeout", "clearTimeout"] })
    t.after(() => clock.uninstall())
    const bridge = new AcpBridge({ promptTimeoutMs: 250 })
    t.after(() => bridge.close())
    const req = request()

    // Active tool/delta updates spaced well below promptTimeoutMs outlast the inactivity window.
    const steadyEvents: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...req, runId: "steady", prompt: "steady-progress" }, root, new AbortController().signal, event => {
      steadyEvents.push(event)
      if (event.type === "delta") clock.tick(120)
    })
    const steadyComplete = steadyEvents.find(event => event.type === "complete")
    assert.equal(steadyComplete?.type, "complete")
    assert.equal(steadyComplete.text, "step-1\n\nstep-2\n\nstep-3\n\nstep-4\n\nstep-5")

    // Waiting on human approval pauses the inactivity timeout.
    const approvalEvents: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...req, runId: "approval-wait", prompt: "approve:slow-human", permissionMode: "ask" }, root, new AbortController().signal, event => {
      approvalEvents.push(event)
      if (event.type === "approval_request") {
        clock.tick(400)
        bridge.resolveApproval(event.approvalId, true)
      }
    })
    assert.ok(approvalEvents.some(event => event.type === "complete"))

    // Gateway relay traffic also refreshes the inactivity window before ACP emits updates.
    // No read-ahead: advance only when the relay asks for its next chunk.
    let count = 0
    t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
      pull(controller) {
        clock.tick(120)
        controller.enqueue(Buffer.from(`chunk-${++count} `))
        if (count === 4) controller.close()
      },
    }, { highWaterMark: 0 })))
    const relayEvents: RunnerStreamEvent[] = []
    await bridge.runTurn(
      { ...req, runId: "relay-stream", prompt: "relay-stream", gatewayBaseUrl: "https://gateway.example/api/internal/gateway/v1" },
      root,
      new AbortController().signal,
      event => relayEvents.push(event),
    )
    const relayComplete = relayEvents.find(event => event.type === "complete")
    assert.equal(relayComplete?.type, "complete")
    assert.equal(relayComplete.text.trim(), "chunk-1 chunk-2 chunk-3 chunk-4")
  })

  it("never stops an active prompt for running long", { timeout: 30_000 }, async t => {
    const clock = install({ toFake: ["setTimeout", "clearTimeout"] })
    t.after(() => clock.uninstall())
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const stop = new AbortController()
    const stepMs = 20 * 60_000
    let elapsedMs = 0
    await assert.rejects(
      bridge.runTurn({ ...request(), runId: "long-task", prompt: "runaway-progress" }, root, stop.signal, event => {
        if (event.type !== "delta" || stop.signal.aborted) return
        elapsedMs += stepMs
        clock.tick(stepMs)
        if (elapsedMs >= 30 * 60 * 60_000) stop.abort(new Error("stopped by the user"))
      }),
      /stopped by the user/,
    )
  })

  it("isolates users and sessions, evicts at capacity, and shuts down all remaining processes", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const firstPid = (await messages()).at(-1)!.pid
    const otherUser = { ...req, attribution: { ...req.attribution, "x-moyai-user-id": "other" } }
    await turn(bridge, otherUser)
    const userPid = (await messages()).at(-1)!.pid
    assert.notEqual(userPid, firstPid)
    await turn(bridge, { ...req, runId: "touch", nativeSessionId })
    assert.equal((await messages()).at(-1)!.pid, firstPid)
    await turn(bridge, request())
    const sessionPid = (await messages()).at(-1)!.pid
    assert.notEqual(sessionPid, firstPid)
    await waitForExit(userPid)
    await bridge.close()
    await Promise.all([waitForExit(firstPid), waitForExit(sessionPid)])
    await assert.rejects(turn(bridge, req), /bridge is closed/)
  })

  it("evicts idle processes and resumes on next use", async t => {
    const bridge = new AcpBridge({ idleMs: 75 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const pid = (await messages()).at(-1)!.pid
    await waitForExit(pid)
    await turn(bridge, { ...req, runId: "after-idle", nativeSessionId })
    assert.notEqual((await messages()).at(-1)!.pid, pid)
  })

  it("retains a relay-backed bound adapter for a reopen before the default sandbox idle window", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const req = {
      ...request(), gatewayBaseUrl: "https://gateway.example/api/internal/gateway/v1",
    }
    const nativeSessionId = await turn(bridge, req)
    const pid = (await messages()).at(-1)!.pid

    t.mock.timers.tick((14 * 60 + 15) * 1000)
    await turn(bridge, { ...req, runId: "reopen", nativeSessionId })
    assert.equal((await messages()).at(-1)!.pid, pid)

    t.mock.timers.tick(15 * 60_000)
    await turn(bridge, { ...req, runId: "after-idle", nativeSessionId })
    assert.notEqual((await messages()).at(-1)!.pid, pid)
  })

  it("keeps a prepared adapter alive past the user-bound idle window until the warm-slot lifetime expires", async t => {
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const bridge = new AcpBridge({ idleMs: 50, preparedIdleMs: 2000, maxProcesses: 1 })
    const prevLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(async () => {
      if (prevLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = prevLog
      await bridge.close()
      await provider.shutdown()
      trace.disable()
    })
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    assert.equal(await bridge.prewarm(root, false, t.signal), true)
    // Claim after the bound idle window, but before the prepared slot expires.
    t.mock.timers.tick(100)
    await turn(bridge, req)
    const acp = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.acp")!
    assert.equal(acp.attributes["moyai.acp.cache.outcome"], "prewarmed",
      "prepared adapter must survive past the user-bound idle window for the full warm-slot lifetime")
    assert.equal(acp.attributes["moyai.acp.prewarm.rejection"], undefined)
  })

  it("retention window starts when each adapter finishes preparation, not at prewarm invocation", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    const bridge = new AcpBridge({ idleMs: 50, preparedIdleMs: 500, maxProcesses: 1 })
    const prevLog = process.env.ACP_TEST_LOG
    const prevBlock = process.env.ACP_TEST_BLOCK_INITIALIZE
    const workspace = await mkdtemp(join(root, "slow-initialize-"))
    process.env.ACP_TEST_LOG = log
    process.env.ACP_TEST_BLOCK_INITIALIZE = claude.command
    t.after(async () => {
      if (prevLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = prevLog
      if (prevBlock === undefined) delete process.env.ACP_TEST_BLOCK_INITIALIZE
      else process.env.ACP_TEST_BLOCK_INITIALIZE = prevBlock
      await bridge.close()
      await provider.shutdown()
      trace.disable()
    })
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const offset = (await messages()).length
    const prewarm = bridge.prewarm(workspace, false, AbortSignal.timeout(10_000))
    try {
      for (let i = 0; i < 100 && (await messages()).length === offset; i++) await delay(20)
      assert.equal((await messages())[offset]?.method, "initialize")
      t.mock.timers.tick(250)
    } finally {
      await writeFile(join(workspace, "initialize-ready"), "")
      assert.equal(await prewarm, true)
    }
    t.mock.timers.tick(250)
    await turn(bridge, req, workspace)
    const acp = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.acp")!
    assert.equal(acp.attributes["moyai.acp.cache.outcome"], "prewarmed",
      "retention window must begin at prepare() completion, not at prewarm() invocation")
    assert.equal(acp.attributes["moyai.acp.prewarm.rejection"], undefined)
  })

  it("expires an unclaimed prepared adapter and cold-starts the next turn", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const preparedIdleMs = 500
    const bridge = new AcpBridge({ idleMs: 50, preparedIdleMs, maxProcesses: 1 })
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(async () => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
      await bridge.close()
    })
    const offset = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(10_000)), true)
    const prepared = (await messages()).slice(offset).find(line => line.method === "session/new")!
    assert.ok(prepared)
    t.mock.timers.tick(preparedIdleMs)
    await waitForExit(prepared.pid)

    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const claimOffset = (await messages()).length
    await turn(bridge, req)
    const claimed = (await messages()).slice(claimOffset)
    assert.equal(claimed[0]?.method, "initialize")
    assert.notEqual(claimed[0]?.pid, prepared.pid)
  })

  it("keeps background Hermes preparation after the prewarm response", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    const workspace = await mkdtemp(join(root, "hermes-"))
    const gate = join(workspace, "initialize-ready")
    const hermes = DEFAULT_HARNESSES.find(h => h.id === "hermes")!
    const hermesExe = join(root, hermes.command)
    const preparedIdleMs = 400
    for (const [key, value] of Object.entries({
      ACP_TEST_LOG: log, ACP_TEST_BLOCK_INITIALIZE: hermes.command, MOYAI_ACP_PREWARM: "true",
      MOYAI_ACP_PREPARED_IDLE_MS: String(preparedIdleMs),
    })) {
      const previous = process.env[key]
      process.env[key] = value
      t.after(() => {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      })
    }
    await writeFile(hermesExe, adapter, { mode: 0o700 })
    const app = createRunnerApp({ workspaceDir: workspace })
    t.after(async () => {
      await app.close()
      await rm(hermesExe, { force: true })
      await provider.shutdown()
      trace.disable()
    })
    const offset = (await messages()).length
    const prewarm = app.inject({ method: "POST", url: "/acp/prewarm" })
    const watchdog = new AbortController()
    try {
      const response = await Promise.race([
        prewarm,
        delay(5000, undefined, { signal: watchdog.signal }),
      ])
      assert.ok(response, "prewarm must respond while Hermes initialize is blocked")
      assert.equal(response.statusCode, 200, response.body)
      assert.equal(response.json().prewarmed, true)
      assert.ok(!(await messages()).slice(offset).some(line => line.command === hermes.command && line.method === "session/new"))
      t.mock.timers.tick(preparedIdleMs)
    } finally {
      watchdog.abort()
      await writeFile(gate, "")
      await prewarm
    }

    const req = { ...request(), harness: hermes, modelId: "gpt-5.4",
      gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const response = await app.inject({ method: "POST", url: "/turns", payload: req })
    assert.equal(response.statusCode, 200, response.body)
    assert.match(response.body, /"type":"complete"/)
    const acp = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.acp")!
    assert.equal(acp.attributes["moyai.acp.cache.outcome"], "prewarmed")
    const hermesCalls = (await messages()).slice(offset).filter(line => line.command === hermes.command)
    assert.equal(hermesCalls.filter(line => line.method === "initialize").length, 1)
    assert.equal(hermesCalls.at(-1)?.pid, hermesCalls[0]?.pid)
  })

  it("reuses the process while gateway, stateful MCP and GitHub grants rotate", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const calls: { auth: string | undefined; trace: string | undefined; method: string }[] = []
    const upstream = createServer(async (request, reply) => {
      const auth = request.headers.authorization
      const trace = typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined
      if (request.url?.endsWith("/models")) {
        calls.push({ auth, trace, method: "models" })
        reply.end(auth)
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const method = request.method === "DELETE" ? "DELETE" : JSON.parse(Buffer.concat(chunks).toString()).method
      const sessionId = "upstream-session:" + auth
      if (method === "initialize") reply.setHeader("mcp-session-id", sessionId)
      else if (request.headers["mcp-session-id"] !== sessionId) {
        reply.writeHead(403).end()
        return
      }
      calls.push({ auth, trace, method })
      if (method === "DELETE") { reply.writeHead(204).end(); return }
      reply.end(auth)
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: origin + "/api/internal/gateway/v1", prompt: "proxy" }
    const oldLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    try {
      assert.equal(await bridge.prewarm(root, false, t.signal), true)
    } finally {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
    }
    const preparedPid = (await messages()).filter(line => line.command === claude.command).at(-1)!.pid
    assert.deepEqual(calls, [])
    async function run(n: number, nativeSessionId: string | null) {
      const events: RunnerStreamEvent[] = []
      const traceparent = `00-${String(n).repeat(32)}-${String(n).repeat(16)}-01`
      const gatewayApiKey = `<GATEWAY_${n}>`
      const gatewayMcpToken = `<MCP_${n}>`
      const git = `<GIT_${n}>`
      await bridge.runTurn({ ...req, nativeSessionId, runId: `run-${n}`, gatewayApiKey, gatewayMcpToken,
        env: { ...req.env, GH_TOKEN: git }, attribution: { ...req.attribution, traceparent },
      }, root, new AbortController().signal, event => events.push(event))
      const complete = events.find(event => event.type === "complete")
      assert.ok(complete)
      const output = JSON.parse(complete.text)
      assert.equal(output.model, `Bearer ${gatewayApiKey}`)
      assert.equal(output.tools, `Bearer ${gatewayMcpToken}`)
      assert.equal(output.git, git)
      assert.match(output.credential, new RegExp("password=" + git))
      assert.equal(output.childEnv, null)
      assert.deepEqual(calls.splice(0), [
        ...["initialize", "notifications/initialized", "tools/list"].map(method => ({
          auth: `Bearer ${gatewayMcpToken}`, trace: traceparent, method,
        })),
        { auth: `Bearer ${gatewayApiKey}`, trace: traceparent, method: "models" },
        { auth: `Bearer ${gatewayMcpToken}`, trace: traceparent, method: "DELETE" },
      ])
      await assert.rejects(readFile(output.gitFile), { code: "ENOENT" })
      assert.equal((await fetch(output.gateway + "/models")).status, 403)
      assert.equal((await fetch(output.mcp)).status, 403)
      return { output, nativeId: events.find(event => event.type === "native_session")?.nativeSessionId }
    }
    const first = await run(1, null)
    assert.equal(first.nativeId, `native-${preparedPid}`)
    const claudeMessages = (await messages()).filter(line => line.pid === preparedPid)
    assert.equal(claudeMessages.filter(line => line.method === "session/new").length, 1)
    assert.equal(claudeMessages.find(line => line.method === "session/resume")?.nativeId, first.nativeId)
    const pid = (await messages()).at(-1)!.pid
    assert.equal(pid, preparedPid)
    const second = await run(2, first.nativeId)
    assert.equal(second.output.gateway, first.output.gateway)
    assert.equal(second.output.mcp, first.output.mcp)
    assert.equal(second.output.gitFile, first.output.gitFile)
    assert.equal((await messages()).at(-1)!.pid, pid)
    await turn(bridge, request())
    await turn(bridge, request())
    assert.equal((await fetch(first.output.gateway + "/models")).status, 404)
  })

  it("leases Git relay credentials to a secret-bearing turn without keeping its adapter warm", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const req = request()
    const token = randomUUID()
    const verify = t.mock.method(GitHubCredentialLease.prototype, "begin")
    const close = t.mock.method(GitHubCredentialLease.prototype, "close")
    await turn(bridge, {
      ...req,
      personalSecrets: { EXAMPLE: randomUUID() },
      env: { ...req.env, MOYAI_GIT_READ_RELAY: JSON.stringify({ baseUrl: "https://gateway.example/api/internal/git/", token }) },
    })
    assert.equal(verify.mock.callCount(), 1)
    assert.match(verify.mock.calls[0]!.arguments[0].MOYAI_GIT_READ_RELAY!, new RegExp(token))
    assert.equal(close.mock.callCount(), 1)
    await waitForExit((await messages()).at(-1)!.pid)
  })

  it("starts a fresh adapter with personal secrets even when a prepared adapter matches", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    try {
      assert.equal(await bridge.prewarm(root, false, t.signal), true)
    } finally {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
    }
    const prepared = (await messages()).filter(line => line.command === claude.command).at(-1)!
    await turn(bridge, {
      ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1",
      personalSecrets: { EXAMPLE: randomUUID() },
    })
    const prompt = (await messages()).at(-1)!
    assert.equal(prompt.method, "session/prompt")
    assert.notEqual(prompt.pid, prepared.pid)
    assert.equal(prompt.hasPersonalSecret, true)
  })

  it("disposes the adapter when GitHub credential cleanup throws", async t => {
    const bridge = new AcpBridge({ maxProcesses: 1 })
    t.after(() => bridge.close())
    const end = GitHubCredentialLease.prototype.end
    const close = GitHubCredentialLease.prototype.close
    let failEnd = false
    t.mock.method(GitHubCredentialLease.prototype, "end", function (this: GitHubCredentialLease) {
      if (failEnd) throw new Error("credential end failed")
      end.call(this)
    })
    const closeMock = t.mock.method(GitHubCredentialLease.prototype, "close", function (this: GitHubCredentialLease) {
      close.call(this)
      if (failEnd) throw new Error("credential close failed")
    })
    const req = request()
    const withCredentials = { ...req, env: { ...req.env, GH_TOKEN: randomUUID() } }
    let nativeSessionId = req.nativeSessionId
    await assert.rejects(bridge.runTurn(withCredentials, root, new AbortController().signal, event => {
      if (event.type === "native_session") nativeSessionId = event.nativeSessionId
      if (event.type === "complete") failEnd = true
    }), /credential end failed/)
    assert.ok(nativeSessionId)
    assert.equal(closeMock.mock.callCount(), 1)
    const pid = (await messages()).at(-1)!.pid
    await waitForExit(pid)
    failEnd = false
    await turn(bridge, { ...withCredentials, nativeSessionId, runId: "after-cleanup-failure" })
    assert.notEqual((await messages()).at(-1)!.pid, pid)
  })

  it("closes the previous writer's idle adapter when a higher epoch starts without a restore", async t => {
    const app = createRunnerApp({ workspaceDir: await mkdtemp(join(root, "workspace-")) })
    t.after(() => app.close())
    const req = request()
    const first = await app.inject({ method: "POST", url: "/turns", payload: req })
    assert.equal(first.statusCode, 200)
    assert.match(first.body, /"type":"complete"/)
    const pid = (await messages()).at(-1)!.pid
    const second = await app.inject({ method: "POST", url: "/turns", payload: {
      ...req, runId: "new-writer", writerEpoch: req.writerEpoch + 1,
    } })
    assert.equal(second.statusCode, 200)
    assert.match(second.body, /"type":"complete"/)
    assert.notEqual((await messages()).at(-1)!.pid, pid)
    await waitForExit(pid)
  })

  it("closes the live adapter before checkpointing and again on runner shutdown", async t => {
    const workspaceDir = await mkdtemp(join(root, "workspace-"))
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    const req = request()
    const first = await app.inject({ method: "POST", url: "/turns", payload: req })
    assert.equal(first.statusCode, 200)
    const initial = first.body.trim().split("\n").map(line => JSON.parse(line) as RunnerStreamEvent)
    const nativeSessionId = initial.find(event => event.type === "native_session")?.nativeSessionId
    assert.ok(nativeSessionId)
    const pid = (await messages()).at(-1)!.pid
    const snapshot = await app.inject({ method: "POST", url: "/checkpoint", payload: {
      sessionId: req.sessionId, writerEpoch: req.writerEpoch, uploadUrl: `file://${join(root, "snapshot.tar.gz")}`,
    } })
    assert.equal(snapshot.statusCode, 200, snapshot.body)
    await waitForExit(pid)
    const second = await app.inject({ method: "POST", url: "/turns", payload: {
      ...req, runId: "after-checkpoint", nativeSessionId, prompt: "background",
    } })
    assert.equal(second.statusCode, 200)
    assert.match(second.body, /"type":"complete"/)
    const secondPid = (await messages()).at(-1)!.pid
    assert.notEqual(secondPid, pid)
    await app.close()
    await waitForExit(secondPid)
    if (process.platform !== "win32") {
      await delay(800)
      await assert.rejects(readFile(join(workspaceDir, "background")), { code: "ENOENT" })
    }
  })
  it("initializes after checkpoint extraction with harness settings while skills load, then resumes on that adapter", async t => {
    const source = await mkdtemp(join(root, "checkpoint-"))
    const workspaceDir = await mkdtemp(join(root, "restore-"))
    await mkdir(join(source, "repositories", "example", "project"), { recursive: true })
    execFileSync("git", ["init", "--quiet", join(source, "repositories", "example", "project")])
    await writeFile(join(source, "checkpoint.txt"), "restored")
    const snapshot = join(root, "resume-checkpoint.tar.gz")
    await createWorkspaceBundle(source, [], async bundle => writeFile(snapshot, await readFile(bundle.path)))
    const offset = (await messages()).length
    let initializedDuringSkills: number | undefined
    const skill = Buffer.from(zipSync({ "SKILL.md": strToU8("Use the restored workspace.") }))
    const relay = createServer(async (_request, reply) => {
      for (let i = 0; i < 50; i++) {
        const initialized = (await messages()).slice(offset).find(line => line.method === "initialize")
        if (initialized) {
          initializedDuringSkills = initialized.pid
          break
        }
        await delay(20)
      }
      reply.writeHead(200, { "content-type": "application/zip" }).end(skill)
    })
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve))
    t.after(() => { relay.closeAllConnections(); relay.close() })
    const server = `http://127.0.0.1:${(relay.address() as { port: number }).port}`
    const oldServer = process.env.MOYAI_INTERNAL_URL
    const oldPrewarm = process.env.MOYAI_ACP_PREWARM
    process.env.MOYAI_INTERNAL_URL = server
    process.env.MOYAI_ACP_PREWARM = "true"
    t.after(() => {
      if (oldServer === undefined) delete process.env.MOYAI_INTERNAL_URL
      else process.env.MOYAI_INTERNAL_URL = oldServer
      if (oldPrewarm === undefined) delete process.env.MOYAI_ACP_PREWARM
      else process.env.MOYAI_ACP_PREWARM = oldPrewarm
    })
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    const nativeSessionId = "restored-native"
    const harnessSettings = { model: "sonnet" }
    const response = await app.inject({ method: "POST", url: "/turns", payload: {
      ...request(), nativeSessionId, restoreUrl: `file://${snapshot}`,
      harnessSettings,
      gatewayBaseUrl: server + "/api/internal/gateway/v1",
      skills: { token: "<SKILL_TOKEN>", selected: [{ name: "handoff", id: "one", version: "1", updatedAt: null }] },
    } })
    assert.match(response.body, /"type":"complete"/)
    assert.equal(await readFile(join(workspaceDir, "checkpoint.txt"), "utf8"), "restored")
    assert.deepEqual(JSON.parse(await readFile(join(workspaceDir, "repositories", "example", "project", ".claude", "settings.json"), "utf8")),
      harnessSettings)
    assert.ok(initializedDuringSkills, "initialize must overlap skills loading")
    const setup = (await messages()).slice(offset).filter(line => line.method === "session/resume" || line.method === "session/new")
    assert.deepEqual(setup.map(line => [line.pid, line.method, line.nativeId, line.processCwd]), [
      [initializedDuringSkills, "session/resume", nativeSessionId, join(workspaceDir, "repositories", "example", "project")],
    ])
  })

  it("skips redundant set_model probe on fresh claude-code sessions and streams incremental tool_call_update progress", async (t) => {
    const bridge = new AcpBridge({ toolUpdateIntervalMs: 0 })
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    const base = request()
    const req = {
      ...base,
      runId: "fresh-claude",
      prompt: "progress",
      modelId: "anthropic/claude-sonnet-4-6",
      env: { ...base.env, MOCK_CONFIG_OPTIONS: "1" },
    }
    await bridge.runTurn(req, root, new AbortController().signal, (event) => events.push(event))
    const initial = (await messages()).slice(-3)
    assert.deepEqual(initial.map(line => line.method), ["initialize", "session/new", "session/prompt"])

    const toolEvents = events.filter(e => e.type === "tool_call" || e.type === "tool_result")
    assert.equal(toolEvents.length, 3)
    assert.equal(toolEvents[0].type, "tool_call")
    assert.equal(toolEvents[0].details?.command, "npm test")
    assert.equal(toolEvents[0].details?.output, undefined)
    assert.equal(toolEvents[1].type, "tool_call")
    assert.equal(toolEvents[1].details?.output, "running suite 1\n")
    assert.equal(toolEvents[2].type, "tool_result")
    assert.equal(toolEvents[2].details?.output, "running suite 1\nall passed\n")

    // Resumed sessions still re-assert the model on a fresh process.
    const resumedBridge = new AcpBridge()
    t.after(() => resumedBridge.close())
    await turn(resumedBridge, { ...req, runId: "resumed-claude", prompt: "ok", nativeSessionId: "native-prev" })
    const resumed = (await messages()).slice(-4)
    assert.deepEqual(resumed.map(line => line.method), ["initialize", "session/resume", "session/set_model", "session/prompt"])
  })

  it("falls back to session/new when session/resume returns Resource not found", async () => {
    const bridge = new AcpBridge({ idleMs: 60_000 })
    try {
      const events: RunnerStreamEvent[] = []
      const req = {
        ...request(),
        nativeSessionId: "missing-native",
        history: [
          { role: "user" as const, content: "earlier question" },
          { role: "assistant" as const, content: "earlier answer" },
        ],
        prompt: "recovered",
      }
      await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
      const nativeEvent = events.find(event => event.type === "native_session")
      assert.ok(nativeEvent && nativeEvent.type === "native_session")
      assert.notEqual(nativeEvent.nativeSessionId, "missing-native")
      const complete = events.at(-1)
      assert.ok(complete && complete.type === "complete")
      assert.match(complete.text, /Prior conversation history:/)
      assert.match(complete.text, /earlier question/)
      assert.match(complete.text, /earlier answer/)
      assert.match(complete.text, /recovered/)
    } finally {
      await bridge.close()
    }
  })

  it("flushes buffered diagnostics before completing a turn with unfinished tools", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...request(), prompt: "unfinished progress" }, root, new AbortController().signal,
      event => events.push(event))
    const update = events.findLast(event => event.type === "tool_call" && event.callId === "prog-1")
    assert.ok(update?.type === "tool_call")
    assert.deepEqual(update.details, {
      kind: "execute", command: "npm test", output: "partial output", stderr: "diagnostic tail",
    })
    assert.equal(events.at(-1)?.type, "complete")
  })

  it("keeps the missing native ID until a recovery prompt succeeds with history", async t => {
    const bridge = new AcpBridge({ idleMs: 60_000 })
    t.after(() => bridge.close())
    const req = {
      ...request(),
      nativeSessionId: "missing-native",
      history: [{ role: "user" as const, content: "earlier question" }],
      prompt: "stop before recovery completes",
    }
    let nativeSessionId: string | null = req.nativeSessionId
    await assert.rejects(bridge.runTurn(req, root, new AbortController().signal, event => {
      if (event.type === "native_session") nativeSessionId = event.nativeSessionId
    }), /ACP stopped with max_tokens/)
    assert.equal(nativeSessionId, req.nativeSessionId)

    const events: RunnerStreamEvent[] = []
    await bridge.runTurn({ ...req, nativeSessionId, runId: "retry", prompt: "retry recovery" }, root,
      new AbortController().signal, event => events.push(event))
    const complete = events.at(-1)
    assert.ok(complete?.type === "complete")
    assert.match(complete.text, /Prior conversation history:[\s\S]*earlier question[\s\S]*retry recovery/)
    const nativeEvent = events.filter(event => event.type !== "message").at(-2)
    assert.ok(nativeEvent?.type === "native_session")
    assert.notEqual(nativeEvent.nativeSessionId, req.nativeSessionId)
  })

  it("replays prior history in a new native session after restoring a checkpoint, including on retry", async t => {
    const bridge = new AcpBridge({ idleMs: 60_000 })
    t.after(() => bridge.close())
    const req = {
      ...request(),
      nativeSessionId: null,
      restoreUrl: "https://checkpoints.example/previous.tar.gz",
      history: [
        { role: "user" as const, content: "earlier question" },
        { role: "assistant" as const, content: "earlier answer" },
      ],
      prompt: "continue after reclaim",
    }
    // A newer server already marks the message.
    const markedByServer = `User request:\n${req.prompt}`
    const events: RunnerStreamEvent[] = []
    await assert.rejects(bridge.runTurn({ ...req, prompt: "stop before recovery completes" }, root,
      new AbortController().signal, event => events.push(event)), /ACP stopped with max_tokens/)
    assert.ok(!events.some(event => event.type === "native_session"))

    for (const { restoreUrl, prompt } of [
      { restoreUrl: null, prompt: req.prompt }, { restoreUrl: req.restoreUrl, prompt: req.prompt },
      { restoreUrl: req.restoreUrl, prompt: markedByServer },
    ]) {
      events.length = 0
      await bridge.runTurn({ ...req, restoreUrl, prompt }, root, new AbortController().signal, event => events.push(event))
      const rpc = (await messages()).slice(-4)
      assert.deepEqual(rpc.map(line => line.method), ["initialize", "session/new", "session/set_model", "session/prompt"])
      const complete = events.at(-1)
      assert.ok(complete?.type === "complete")
      assert.match(complete.text, /Prior conversation history:[\s\S]*earlier question[\s\S]*earlier answer/)
      assert.equal(complete.text.split("earlier answer").at(-1), `\n\nCurrent request:\n\n${prompt}`)
      const nativeEvent = events.filter(event => event.type !== "message").at(-2)
      assert.ok(nativeEvent?.type === "native_session")
      await turn(bridge, { ...req, runId: "after-recovery", nativeSessionId: nativeEvent.nativeSessionId, restoreUrl: null, prompt: "continue normally" })
    }
  })

  it("sends a handoff prompt without a history prefix and publishes its native session before the prompt", async t => {
    const bridge = new AcpBridge({ idleMs: 60_000 })
    t.after(() => bridge.close())
    const req = {
      ...request(),
      nativeSessionId: null,
      priorContext: "handoff" as const,
      history: [
        { role: "user" as const, content: "earlier question" },
        { role: "assistant" as const, content: "earlier answer" },
      ],
      prompt: "[Moyai Harness Handoff] Prior conversation: earlier question, earlier answer. User request: continue after switch",
    }
    const events: RunnerStreamEvent[] = []
    await assert.rejects(bridge.runTurn({ ...req, prompt: "stop before recovery completes" }, root,
      new AbortController().signal, event => events.push(event)), /ACP stopped with max_tokens/)
    const started = events.find(event => event.type === "native_session")
    assert.ok(started?.type === "native_session", "the new native session must be published even when its first prompt fails")

    // The adapter echoes its prompt, so an exact match proves that no history was prepended.
    assert.equal(await turn(bridge, { ...req, runId: "retry", nativeSessionId: started.nativeSessionId }), started.nativeSessionId)
    assert.ok(await turn(bridge, { ...req, runId: "fresh" }), "a new native session must be published")
    const replaced = await turn(bridge, { ...req, runId: "lost", nativeSessionId: "missing-native" })
    assert.ok(replaced)
    assert.notEqual(replaced, "missing-native")
  })

  it("appends the product system prompt on session/new, session/resume and native-session recovery", async t => {
    const expected = { mode: "append", content: [{ type: "text" as const, text: MOYAI_PRODUCT_PROMPT }] }
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const req = request()
    // turn() asserts the adapter echo matches req.prompt exactly, so no second copy rode along in the turn.
    const nativeSessionId = await turn(bridge, req)
    assert.deepEqual((await messages()).findLast(line => line.method === "session/new")?.systemPrompt, expected)

    const resumer = new AcpBridge()
    t.after(() => resumer.close())
    await turn(resumer, { ...req, runId: "resume", nativeSessionId })
    assert.deepEqual((await messages()).findLast(line => line.method === "session/resume")?.systemPrompt, expected)

    const recoverer = new AcpBridge()
    t.after(() => recoverer.close())
    const mark = (await messages()).length
    await turn(recoverer, { ...req, runId: "recover", nativeSessionId: "missing-native" })
    const recovery = (await messages()).slice(mark)
    assert.deepEqual(recovery.map(line => line.method),
      ["initialize", "session/resume", "session/new", "session/set_model", "session/prompt"])
    assert.deepEqual(recovery[1].systemPrompt, expected)
    assert.deepEqual(recovery[2].systemPrompt, expected)
  })

  it("appends the product system prompt when restoring through session/load", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const env = { ACP_TEST_LOG: log, ACP_TEST_LOAD_ONLY: "1" }
    const req = { ...request(), env }
    const nativeSessionId = await turn(bridge, req)
    const loader = new AcpBridge()
    t.after(() => loader.close())
    await turn(loader, { ...req, runId: "load", nativeSessionId })
    const loaded = (await messages()).findLast(line => line.method === "session/load")
    assert.equal(loaded?.nativeId, nativeSessionId)
    assert.deepEqual(loaded?.systemPrompt, { mode: "append", content: [{ type: "text", text: MOYAI_PRODUCT_PROMPT }] })
  })

  it("falls back to turn context for the product prompt when the adapter does not advertise systemPrompt", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const env = { ACP_TEST_LOG: log, ACP_TEST_NO_SYSTEM_PROMPT: "1" }
    const req = { ...request(), env }
    const expected = `${MOYAI_PRODUCT_PROMPT}\n\n${req.prompt}`
    const nativeSessionId = await turn(bridge, req, root, expected)
    assert.equal((await messages()).findLast(line => line.method === "session/new")?.systemPrompt, undefined)
    // Warm reuse keeps delivering the fallback copy with each turn.
    await turn(bridge, { ...req, runId: "warm", nativeSessionId }, root, expected)
  })

  it("appends the product system prompt to the prewarmed session a first turn adopts", async t => {
    const expected = { mode: "append", content: [{ type: "text" as const, text: MOYAI_PRODUCT_PROMPT }] }
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previous = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      if (previous === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previous
    })
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(before)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")
    assert.ok(prepared, "prewarm did not create an idle session")
    assert.deepEqual(prepared.systemPrompt, expected)
    const req = { ...request(), gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    // turn() asserts the adapter echo matches req.prompt exactly, so no prompt copy rode along in the turn.
    assert.equal(await turn(bridge, req), `native-${prepared.pid}`)
    const active = (await messages()).slice(before + idle.length)
    assert.ok(active.some(line => line.method === "session/prompt" && line.pid === prepared.pid))
    assert.ok(!active.some(line => line.method === "session/new" || line.method === "initialize"))
  })

  it("delivers the product prompt as turn context when a first turn adopts a prewarmed session without systemPrompt support", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const previousLog = process.env.ACP_TEST_LOG
    const previousNoSystemPrompt = process.env.ACP_TEST_NO_SYSTEM_PROMPT
    process.env.ACP_TEST_LOG = log
    process.env.ACP_TEST_NO_SYSTEM_PROMPT = "1"
    t.after(() => {
      if (previousLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = previousLog
      if (previousNoSystemPrompt === undefined) delete process.env.ACP_TEST_NO_SYSTEM_PROMPT
      else process.env.ACP_TEST_NO_SYSTEM_PROMPT = previousNoSystemPrompt
    })
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, false, AbortSignal.timeout(3000)), true)
    const idle = (await messages()).slice(before)
    const prepared = idle.find(line => line.command === claude.command && line.method === "session/new")
    assert.ok(prepared, "prewarm did not create an idle session")
    assert.equal(prepared.systemPrompt, undefined)
    const base = request()
    const req = { ...base, gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1",
      env: { ...base.env, ACP_TEST_NO_SYSTEM_PROMPT: "1" } }
    assert.equal(await turn(bridge, req, root, `${MOYAI_PRODUCT_PROMPT}\n\n${req.prompt}`), `native-${prepared.pid}`)
    const active = (await messages()).slice(before + idle.length)
    assert.ok(active.some(line => line.method === "session/prompt" && line.pid === prepared.pid))
    assert.ok(!active.some(line => line.method === "session/new" || line.method === "initialize"))
  })

  it("describes Moyai capabilities and Slack thread commands in MOYAI_PRODUCT_PROMPT", () => {
    for (const token of [
      "isolated coding sandboxes",
      "Claude Code",
      "Codex",
      "Hermes",
      "GitHub",
      "MCP",
      "Skills Hub",
      "Computer use",
      "automations",
      "!model",
      "!agent",
      "!harness",
      "!allow",
      "!revoke",
      "!help",
      "!commands",
      MOYAI_DOCS_URL,
    ]) {
      assert.ok(MOYAI_PRODUCT_PROMPT.includes(token), `MOYAI_PRODUCT_PROMPT missing ${token}`)
    }
  })

  it("instructs agents to verify checks, browser surfaces, and background waits", () => {
    assert.match(MOYAI_PRODUCT_PROMPT, /When create_session is available and a request bundles several independent tasks, start child sessions for the side work so they run in parallel/)
    assert.match(MOYAI_PRODUCT_PROMPT, /Give each child a self-contained prompt with the repo, branch, and goal/)
    assert.match(MOYAI_PRODUCT_PROMPT, /Have each child finish and publish its own part/)
    assert.match(MOYAI_PRODUCT_PROMPT, /a child with publish access pushes its branch or opens its pull request, and a child without it attaches a patch and says so in its result/)
    assert.match(MOYAI_PRODUCT_PROMPT, /report the bundled request as done only after every child has returned/)
    assert.match(MOYAI_PRODUCT_PROMPT, /say what each one delivered instead of continuing their work/)
    assert.match(MOYAI_PRODUCT_PROMPT, /Do not delegate a quick check you can run inline/)
    assert.match(MOYAI_PRODUCT_PROMPT, /When the user names a skill or workflow, load it and follow it\. If it cannot be loaded, say so to the user in text before your next tool call, and do not present the work as having followed it/)
    assert.match(MOYAI_PRODUCT_PROMPT, /Run the steps it marks as required in order, before the step they gate/)
    assert.match(MOYAI_PRODUCT_PROMPT, /If a required step cannot run, report it to the user as a blocker before going past it, not afterwards/)
    assert.match(MOYAI_PRODUCT_PROMPT, /confirm it completed and inspect the command's own exit status and output/)
    assert.match(MOYAI_PRODUCT_PROMPT, /use Moyai's sandbox Computer\/browser tool to open and verify every affected UI surface/)
    assert.match(MOYAI_PRODUCT_PROMPT, /HTTP fetches such as curl do not count as visual verification/)
    assert.match(MOYAI_PRODUCT_PROMPT, /Capture a screenshot or screen recording of the verified surface with Computer capture and attach it to your final reply/)
    assert.match(MOYAI_PRODUCT_PROMPT, /If no browser tool is available, report what remains visually unverified/)
    assert.match(MOYAI_PRODUCT_PROMPT, /If the browser cannot complete a check, report the specific blocker and leave that verification incomplete/)
    assert.match(MOYAI_PRODUCT_PROMPT, /logs and status files inside the workspace and use wait_for_task/)
    assert.match(MOYAI_PRODUCT_PROMPT, /Before ending the turn, use schedule_task or a matching watch for durable monitoring/)
    assert.match(MOYAI_PRODUCT_PROMPT, /For external review bots, use schedule_task, not a PR comment watch/)
    assert.match(MOYAI_PRODUCT_PROMPT, /Promise unattended follow-up only after the wake is confirmed and can access the needed PR data/)
  })

  it("guides artifact publishing and visibility recovery in the product prompt", () => {
    assert.match(MOYAI_PRODUCT_PROMPT, /When someone asks for an artifact, they mean a LiteLLM artifact unless they say otherwise/)
    assert.match(MOYAI_PRODUCT_PROMPT, /This does not change how you deliver build or CI artifacts, or the screenshots, recordings and evidence files/)
    assert.match(MOYAI_PRODUCT_PROMPT, /Publish new artifacts privately by default, then adjust sharing with litellm_share_artifact/)
    assert.match(MOYAI_PRODUCT_PROMPT, /When updating an existing artifact, omit visibility to preserve its current sharing/)
    assert.match(MOYAI_PRODUCT_PROMPT, /non-private visibility is refused.*republish once with private visibility, then use litellm_share_artifact/)
  })

  it("includes the deployment web UI URL in the setup blurb only when MOYAI_PUBLIC_URL is a usable http(s) URL", () => {
    assert.equal(
      moyaiDeploymentBlurb("https://moyai.example.com/"),
      `This deployment's Moyai web UI is at https://moyai.example.com. Moyai setup and admin docs: ${MOYAI_DOCS_URL}`,
    )
    assert.equal(moyaiDeploymentBlurb(""), `Moyai setup and admin docs: ${MOYAI_DOCS_URL}`)
    assert.equal(moyaiDeploymentBlurb("  "), `Moyai setup and admin docs: ${MOYAI_DOCS_URL}`)
    assert.equal(moyaiDeploymentBlurb("ftp://nope"), `Moyai setup and admin docs: ${MOYAI_DOCS_URL}`)
  })

  it("surfaces actionable gateway error and logs bounded redacted stderr on opaque Internal error", async (t) => {
    const upstream = createServer((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "data retention mode 'default' is not available for this model",
        },
      }))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()))
    t.after(() => new Promise<void>(resolve => upstream.close(() => resolve())))
    const { port } = upstream.address() as { port: number }
    const secret = ["diag", "token", "987654"].join("-")
    const logged: string[] = []
    t.mock.method(console, "error", (...args: unknown[]) => {
      logged.push(args.map(String).join(" "))
    })
    const bridge = new AcpBridge({ idleMs: 60_000 })
    try {
      const req = {
        ...request(),
        modelId: "bedrock/us.anthropic.claude-fable-5-2",
        prompt: "gateway-error",
        gatewayBaseUrl: `http://127.0.0.1:${port}/api/internal/gateway/v1`,
        env: { ACP_TEST_LOG: log, ACP_TEST_SECRET: secret },
      }
      await withRedactedSecrets([secret], async () => {
        await assert.rejects(
          () => bridge.runTurn(req, root, new AbortController().signal, () => {}),
          (err: unknown) => {
            assert.ok(err instanceof Error)
            assert.match(err.message, /400/)
            assert.match(err.message, /data retention mode 'default' is not available for this model/)
            assert.ok(!err.message.includes(secret), "error must not leak secrets")
            return true
          },
        )
      })
      const joined = logged.join("\n")
      assert.match(joined, /\[REDACTED\]/)
      assert.ok(!joined.includes(secret), "server-side stderr log must redact secrets")
      const secretSuffix = secret.slice(Math.floor(secret.length / 2))
      assert.ok(!joined.includes(secretSuffix), "clipped secret suffix across 8 KiB boundary must not leak")
    } finally {
      await bridge.close()
    }
  })

  for (const [status, type, detail, summary] of [
    [401, "authentication_error", "Provider rejected the model credential", "was refused by the AI gateway"],
    [429, "all_deployments_in_cooldown", "No healthy deployment", "request failed"],
  ] as const) {
    it(`reports the original HTTP ${status} and cause of a terminal model error`, async t => {
      const upstream = createServer((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify({ type: "error", error: { type, message: detail } }))
      })
      await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
      t.after(() => { upstream.closeAllConnections(); upstream.close() })
      t.mock.method(console, "error", () => {})
      const { port } = upstream.address() as { port: number }
      const bridge = new AcpBridge({ idleMs: 60_000 })
      t.after(() => bridge.close())
      const req = {
        ...request(),
        prompt: "gateway-error",
        gatewayBaseUrl: `http://127.0.0.1:${port}/api/internal/gateway/v1`,
      }
      await assert.rejects(
        () => bridge.runTurn(req, root, AbortSignal.timeout(5000), () => {}),
        { message: `Model '${req.modelId}' ${summary} (HTTP ${status}): ${detail}` },
      )
    })
  }
})

describe("ACP prompt span timing events", () => {
  let timingRoot: string
  let timingLog: string
  let timingCount = 0
  const timingOriginalPath = process.env.PATH
  const [timingClaude] = DEFAULT_HARNESSES
  let timingExporter: InMemorySpanExporter
  let timingProvider: NodeTracerProvider

  before(async () => {
    timingRoot = await mkdtemp(join(tmpdir(), "moyai-acp-timing-"))
    timingLog = join(timingRoot, "timing-rpc.log")
    for (const harness of DEFAULT_HARNESSES) {
      await writeFile(join(timingRoot, harness.command), adapter, { mode: 0o700 })
    }
    process.env.PATH = [timingRoot, timingOriginalPath].filter(Boolean).join(delimiter)
    timingExporter = new InMemorySpanExporter()
    timingProvider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(timingExporter)] })
    timingProvider.register()
  })

  after(async () => {
    if (timingOriginalPath === undefined) delete process.env.PATH
    else process.env.PATH = timingOriginalPath
    await rm(timingRoot, { recursive: true, force: true })
    await timingProvider.shutdown()
    trace.disable()
  })

  function timingRequest(prompt: string) {
    const sessionId = `timing-${++timingCount}`
    return RunnerTurnRequestSchema.parse({
      sessionId, runId: "first", writerEpoch: 1, prompt, harness: timingClaude, modelId: "model",
      gatewayBaseUrl: "https://gateway.example/v1", gatewayApiKey: "<API_KEY>",
      attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": sessionId,
        "x-moyai-run-id": "first", "x-moyai-harness-id": timingClaude.id },
      env: { ACP_TEST_LOG: timingLog },
    })
  }

  it("ends ACP setup before dispatch and distinguishes a reused native session", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    timingExporter.reset()
    const request = timingRequest("setup timing")
    const events: RunnerStreamEvent[] = []
    const dispatched: string[] = []
    const setupEndedAtDispatch = (runId: string, event: RunnerStreamEvent) => {
      if (event.type === "prepared_mcp_prompt") {
        const exported = timingExporter.getFinishedSpans()
        assert.ok(exported.some(span =>
          span.name === "moyai.runner.acp.setup" && span.attributes["moyai.run_id"] === runId))
        assert.ok(!exported.some(span =>
          span.name === "moyai.runner.acp.prompt" && span.attributes["moyai.run_id"] === runId))
        const byId = new Map(exported.map(span => [span.spanContext().spanId, span]))
        let id = trace.getSpanContext(context.active())?.spanId
        assert.ok(id)
        while (id) {
          const parent = byId.get(id)
          assert.ok(parent, "the live prompt's context referenced a span that had not ended")
          id = parent.parentSpanId
        }
        dispatched.push(runId)
      }
    }
    await bridge.runTurn(request, timingRoot, new AbortController().signal, event => {
      setupEndedAtDispatch(request.runId, event)
      events.push(event)
    })
    const native = events.find(event => event.type === "native_session")
    assert.ok(native)
    await bridge.runTurn({ ...request, runId: "second", nativeSessionId: native.nativeSessionId },
      timingRoot, new AbortController().signal, event => setupEndedAtDispatch("second", event))
    assert.deepEqual(dispatched, [request.runId, "second"])

    const spans = timingExporter.getFinishedSpans()
    for (const [runId, resumed] of [[request.runId, false], ["second", true]] as const) {
      const setup = spans.find(s => s.name === "moyai.runner.acp.setup" && s.attributes["moyai.run_id"] === runId)
      const prompt = spans.find(s => s.name === "moyai.runner.acp.prompt" && s.attributes["moyai.run_id"] === runId)
      assert.ok(setup)
      assert.ok(prompt)
      assert.equal(setup.attributes["moyai.acp.resumed_session"], resumed)
      assert.notEqual(prompt.parentSpanId, setup.spanContext().spanId)
      assert.equal(setup.status.code, SpanStatusCode.OK)
    }
    const initialize = spans.find(s => s.name === "moyai.runner.acp.initialize")
    const firstSetup = spans.find(s => s.name === "moyai.runner.acp.setup")
    assert.equal(initialize?.parentSpanId, firstSetup?.spanContext().spanId)
  })

  it("ends a failed setup span before retrying an adapter startup failure", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    timingExporter.reset()
    await writeFile(join(timingRoot, "fault"), "crash")
    await bridge.runTurn(timingRequest("retry setup"), timingRoot, new AbortController().signal, () => {})
    const spans = timingExporter.getFinishedSpans()
    assert.deepEqual(spans.filter(span => span.name === "moyai.runner.acp.setup").map(span => span.status.code),
      [SpanStatusCode.ERROR, SpanStatusCode.OK])
    assert.equal(spans.filter(span => span.name === "moyai.runner.acp.prompt").length, 1)
  })

  it("emits first_thought, first_message, first_token, and first_text in order on a thought+message turn", async () => {
    const bridge = new AcpBridge()
    try {
      timingExporter.reset()
      // thought-plan: sends two agent_thought_chunk updates, then falls through to chunk(prompt)
      await bridge.runTurn(timingRequest("thought-plan:probe"), timingRoot, new AbortController().signal, () => {})
      const spans = timingExporter.getFinishedSpans()
      const prompt = spans.find(s => s.name === "moyai.runner.acp.prompt")
      assert.ok(prompt, "moyai.runner.acp.prompt span must exist")
      const names = prompt.events.map(e => e.name)
      for (const name of ["first_thought", "first_message", "first_token", "first_text"]) {
        assert.ok(names.includes(name), `${name} must appear in prompt span events`)
        assert.equal(names.filter(n => n === name).length, 1, `${name} must fire exactly once`)
      }
      const idx = (name: string) => prompt.events.findIndex(e => e.name === name)
      assert.ok(idx("first_thought") < idx("first_message"), "first_thought must precede first_message")
      assert.ok(idx("first_message") < idx("first_token"), "first_message must precede first_token")
      assert.ok(idx("first_token") < idx("first_text"), "first_token must precede first_text")
    } finally {
      await bridge.close()
    }
  })

  it("emits first_message, first_token, first_text but not first_thought on a plain message turn", async () => {
    const bridge = new AcpBridge()
    try {
      timingExporter.reset()
      await bridge.runTurn(timingRequest("telemetry-plain"), timingRoot, new AbortController().signal, () => {})
      const prompt = timingExporter.getFinishedSpans().find(s => s.name === "moyai.runner.acp.prompt")
      assert.ok(prompt, "moyai.runner.acp.prompt span must exist")
      const names = prompt.events.map(e => e.name)
      assert.ok(names.includes("first_message"), "first_message must fire")
      assert.ok(names.includes("first_token"), "first_token must fire for backward compatibility")
      assert.ok(names.includes("first_text"), "first_text must fire")
      assert.ok(!names.includes("first_thought"), "first_thought must not fire when no thought was sent")
    } finally {
      await bridge.close()
    }
  })

  it("emits only first_thought when turn completes with a thought but no message chunk", async () => {
    const bridge = new AcpBridge()
    try {
      timingExporter.reset()
      // thought-exit:complete sends one thought chunk then immediately replies end_turn, no message chunks
      await bridge.runTurn(timingRequest("thought-exit:complete"), timingRoot, new AbortController().signal, () => {})
      const prompt = timingExporter.getFinishedSpans().find(s => s.name === "moyai.runner.acp.prompt")
      assert.ok(prompt, "moyai.runner.acp.prompt span must exist")
      const names = prompt.events.map(e => e.name)
      assert.ok(names.includes("first_thought"), "first_thought must fire for a thought-only turn")
      assert.ok(!names.includes("first_message"), "first_message must not fire when no message chunk was received")
      assert.ok(!names.includes("first_token"), "first_token must not fire when no message chunk was received")
      assert.ok(!names.includes("first_text"), "first_text must not fire when no message chunk was received")
    } finally {
      await bridge.close()
    }
  })
})

test("normalizes command input and console output split across ACP updates", async () => {
  const secret = ["sensitive", "example"].join("-")
  await withRedactedSecrets([secret], async () => {
    const call = normalizeToolActivity({ toolCallId: "shell", kind: "execute", rawInput: { command: `echo ${secret}`, env: { private: "not shown" } } })
    const output = normalizeToolActivity({ toolCallId: "shell", content: [
      { type: "content", content: { type: "text", text: "```console\n\u001b[31mready\u001b[0m\r\n" + secret + "\n```" } },
    ] }, call)
    const final = normalizeToolActivity({ toolCallId: "shell", status: "completed" }, output)
    assert.deepEqual(final, { kind: "execute", command: "echo [REDACTED]", output: "ready\n[REDACTED]" })
    const event = RunnerStreamEventSchema.parse({ type: "tool_result", callId: "shell", output: "", details: final })
    assert.equal(event.type, "tool_result")
    assert.deepEqual(event.details, final)
  })
})

test("flushes a non-terminal output tail and redacts stderr across ACP updates", async () => {
  const secret = randomUUID()
  await withRedactedSecrets([secret], async () => {
    for (const content of [false, true]) {
      const stderrBuffer = new ToolActivityOutput()
      const inlineOutput = new ToolActivityOutput()
      const started = normalizeToolActivity({
        toolCallId: "shell", kind: "execute", status: "in_progress",
      }, undefined, undefined, stderrBuffer, inlineOutput)
      const output = "first line\nlast line"
      const progress = normalizeToolActivity({
        toolCallId: "shell", status: "in_progress",
        ...(content ? { content: [{ type: "content", content: { type: "text", text: output } }] } : {}),
        rawOutput: content ? undefined : { stdout: output },
      }, started, undefined, stderrBuffer, inlineOutput)
      assert.equal(progress.output, "first line\n")
      const result = normalizeToolActivity(
        { toolCallId: "shell", status: "completed" }, progress, undefined, stderrBuffer, inlineOutput)
      assert.equal(result.output, output)
    }
    const stderrBuffer = new ToolActivityOutput()
    const progress = normalizeToolActivity({
      toolCallId: "shell", kind: "execute", status: "in_progress", rawOutput: { stderr: secret.slice(0, 8) },
    }, undefined, undefined, stderrBuffer)
    assert.equal(progress.stderr, undefined)
    const result = normalizeToolActivity({
      toolCallId: "shell", status: "failed", rawOutput: { stderr: secret.slice(8) + "\n" },
    }, progress, undefined, stderrBuffer)
    assert.equal(result.stderr, "[REDACTED]\n")
  })
})

test("redacts a split stderr credential even when the second chunk repeats the prefix", () => {
  const prefix = "example-"
  const tail = prefix + randomUUID()
  withRedactedSecrets([prefix + tail], () => {
    const buffer = new ToolActivityOutput()
    const progress = normalizeToolActivity({
      toolCallId: "shell", kind: "execute", status: "in_progress", rawOutput: { stderr: prefix },
    }, undefined, undefined, buffer)
    const next = normalizeToolActivity({
      toolCallId: "shell", status: "in_progress", rawOutput: { stderr: tail + "\n" },
    }, progress, undefined, buffer)
    assert.equal(next.stderr, "[REDACTED]\n")
    const final = normalizeToolActivity({
      toolCallId: "shell", status: "failed", rawOutput: { stderr: prefix + tail + "\nfinished" },
    }, next, undefined, buffer)
    assert.equal(final.stderr, "[REDACTED]\nfinished")
  })
})

test("infers shell activity from an omitted kind without exposing other tool output", () => {
  const call = normalizeToolActivity({ toolCallId: "shell", rawInput: { cmd: "cat missing.txt" } })
  const result = normalizeToolActivity({ toolCallId: "shell", status: "failed",
    rawOutput: { stderr: "No such file", exitCode: 1 } }, call)
  assert.deepEqual(result, { kind: "execute", command: "cat missing.txt", stderr: "No such file", exitCode: 1 })
  const content = [{ type: "content" as const, content: { type: "text" as const, text: "```console\nready\n```" } }]
  assert.deepEqual(normalizeToolActivity({ toolCallId: "shell", content }), { kind: "execute", output: "ready" })
  const terminal = new ToolActivityOutput()
  const _meta = { terminal_output_delta: { terminal_id: "shell", data: "ready" } }
  assert.deepEqual(normalizeToolActivity({ toolCallId: "shell", status: "completed", _meta }, undefined, terminal),
    { kind: "execute", output: "ready" })
  assert.deepEqual(normalizeToolActivity({ toolCallId: "other", status: "completed", _meta }, undefined, new ToolActivityOutput()), {})
  assert.deepEqual(normalizeToolActivity({ toolCallId: "read", kind: "read", content, rawInput: { cmd: "private" } }), {})
})

test("keeps kindless failure diagnostics without inferring execute from plain output", () => {
  const failed = { toolCallId: "unknown", status: "failed" as const }
  assert.deepEqual(normalizeToolActivity({ ...failed, rawOutput: { exit_code: 1, output: "partial", error: "failed" } }),
    { kind: "execute", exitCode: 1, output: "partial", stderr: "failed" })
  assert.deepEqual(normalizeToolActivity({ ...failed, rawOutput: { exitCode: 2 } }), { kind: "execute", exitCode: 2 })
  assert.deepEqual(normalizeToolActivity({ ...failed, rawOutput: { output: "partial", error: "failed" } }),
    { output: "partial", stderr: "failed" })
  assert.deepEqual(normalizeToolActivity({ ...failed, rawOutput: "failed" }), { output: "failed" })
  assert.deepEqual(normalizeToolActivity({ toolCallId: "unknown", status: "completed", rawOutput: "file contents" }), {})
  assert.deepEqual(normalizeToolActivity({ ...failed, rawOutput: { output: "file contents" } }, { path: "file.txt" }),
    { path: "file.txt" })
  assert.deepEqual(normalizeToolActivity({ ...failed, rawOutput: { output: "file contents" } }, { kind: "edit" }),
    { kind: "edit" })
})

test("redacts joined ACP content blocks before emitting a bounded preview", async () => {
  const secret = ["sensitive", "content", "fragment"].join("-").repeat(3)
  const first = secret.slice(0, 32)
  const second = secret.slice(first.length)
  const limit = TOOL_ACTIVITY_LIMITS.output
  const text = (value: string) => ({ type: "content" as const, content: { type: "text" as const, text: value } })
  await withRedactedSecrets([secret], async () => {
    const output = (prefix: string) => normalizeToolActivity({ toolCallId: "shell", kind: "execute",
      content: [text(prefix + first), text(second)] }).output!
    assert.equal(output("ready\r"), "ready\n[REDACTED]")
    const bounded = output("a".repeat(limit - first.length - 1))
    assert.match(bounded, /\[REDACTED\]\n\[… truncated\]$/)
    assert.ok(Buffer.byteLength(bounded) <= limit)
  })
})

test("preserves a bounded, sanitized read location when ACP omits the command", async () => {
  const secret = ["private", "path", "component"].join("-")
  await withRedactedSecrets([secret], async () => {
    const terminal = new ToolActivityOutput()
    const read = normalizeToolActivity({
      toolCallId: "read", kind: "read", locations: [{ path: `\u001b[31m/workspace/${secret}/missing.txt\u001b[0m` }],
      rawInput: { path: "/unused.txt", private: "not shown" },
    }, undefined, terminal)
    const failed = normalizeToolActivity({
      toolCallId: "read", status: "failed", rawOutput: { exit_code: 1 },
      _meta: { terminal_output_delta: { terminal_id: "read", data: "No such file" } },
    }, read, terminal)
    const event = RunnerStreamEventSchema.parse({ type: "tool_result", callId: "read", output: "", isError: true, details: failed })
    assert.equal(event.type, "tool_result")
    assert.deepEqual(event.details, { kind: "execute", path: "/workspace/[REDACTED]/missing.txt", exitCode: 1, output: "No such file" })
    const inputPath = normalizeToolActivity({ toolCallId: "read", kind: "read", rawInput: { path: "😀".repeat(500) } }).path!
    assert.ok(Buffer.byteLength(inputPath) <= TOOL_ACTIVITY_LIMITS.path)
    assert.match(inputPath, /… truncated\]$/)
    assert.deepEqual(normalizeToolActivity({ toolCallId: "read", kind: "read", rawInput: { path: 123 } }), {})
    assert.deepEqual(normalizeToolActivity({
      toolCallId: "shell", kind: "execute", locations: [{ path: "file.txt" }], rawInput: { command: "cat file.txt" },
    }), { kind: "execute", command: "cat file.txt" })
  })
})

test("bounds UTF-8 bytes and limits diffs while retaining the latest preview per path", () => {
  const large = "😀".repeat(5000)
  const shell = normalizeToolActivity({ toolCallId: "shell", kind: "execute", rawInput: { command: large }, rawOutput: { stdout: large, stderr: "end" } })
  for (const [value, limit] of [[shell.command!, TOOL_ACTIVITY_LIMITS.command], [shell.output!, TOOL_ACTIVITY_LIMITS.output]] as const) {
    assert.ok(Buffer.byteLength(value) <= limit)
    assert.match(value, /… truncated\]$/)
    assert.equal(value, Buffer.from(value).toString())
  }
  const initial = normalizeToolActivity({ toolCallId: "edit", kind: "edit", content: [
    { type: "diff", path: "greeting.js", oldText: null, newText: "draft" },
  ] })
  const final = normalizeToolActivity({ toolCallId: "edit", content: [
    { type: "diff", path: "greeting.js", oldText: "before", newText: "after" },
    ...Array.from({ length: 10 }, (_, index) => ({ type: "diff" as const, path: `file-${index}.js`, newText: large })),
  ] }, initial)
  assert.deepEqual(final.edits?.[0], { path: "greeting.js", oldText: "before", newText: "after" })
  assert.equal(final.edits?.length, TOOL_ACTIVITY_LIMITS.edits)
  assert.equal(final.editsTruncated, true)
  assert.ok(Buffer.byteLength(final.edits![1].newText) <= TOOL_ACTIVITY_LIMITS.editText)
  assert.match(final.edits![1].newText, /… truncated\]$/)
})

test("windows edit previews around changes past the byte limit", () => {
  const prefix = "unchanged leading line\n".repeat(300) + "context before\n"
  const suffix = "\ncontext after\n" + "unchanged trailing line\n".repeat(300)
  const details = normalizeToolActivity({ toolCallId: "edit", kind: "edit", content: [
    { type: "diff", path: "file.txt", oldText: prefix + "old value" + suffix, newText: prefix + "new value" + suffix },
    { type: "diff", path: "long-line.txt", oldText: "😀".repeat(2049) + "a", newText: "😀".repeat(2049) + "b" },
    { type: "diff", path: "identical.txt", oldText: prefix, newText: prefix },
  ] })
  const event = RunnerStreamEventSchema.parse({ type: "tool_result", callId: "edit", output: "", details })
  assert.equal(event.type, "tool_result")
  const [file, longLine, identical] = event.details!.edits!
  assert.match(file.oldText!, /context before\nold value\ncontext after/)
  assert.match(file.newText, /context before\nnew value\ncontext after/)
  const provisional = normalizeToolActivity({ toolCallId: "edit", kind: "edit",
    rawInput: { file_path: "file.txt", old_string: prefix + "old value" + suffix, new_string: prefix + "new value" + suffix },
  })
  assert.deepEqual(provisional.edits, [file])
  assert.match(longLine.oldText!, /😀a$/)
  assert.match(longLine.newText, /😀b$/)
  assert.equal(identical.oldText, identical.newText)
  for (const edit of [file, longLine, identical]) {
    assert.equal(edit.truncated, true)
    for (const preview of [edit.oldText!, edit.newText]) {
      assert.ok(Buffer.byteLength(preview) <= TOOL_ACTIVITY_LIMITS.editText)
      assert.equal(preview, Buffer.from(preview).toString())
    }
  }
})

test("normalizes Codex terminal output deltas without exposing unrelated metadata or split secrets", async () => {
  const secret = ["sensitive", "example"].join("-")
  const terminal = new ToolActivityOutput()
  await withRedactedSecrets([secret], async () => {
    const call = normalizeToolActivity({
      toolCallId: "shell", kind: "execute", rawInput: { command: "printf ready" },
    }, undefined, terminal)
    const first = normalizeToolActivity({ toolCallId: "shell", _meta: {
      terminal_output_delta: { terminal_id: "shell", data: "ready\r\n" + secret.slice(0, 8) },
    } }, call, terminal)
    assert.equal(first.output, undefined)
    const result = normalizeToolActivity({ toolCallId: "shell", status: "completed", _meta: {
      terminal_output_delta: { terminal_id: "shell", data: secret.slice(8) },
      terminal_input: { terminal_id: "shell", data: "private input" },
    } }, first, terminal)
    assert.deepEqual(result, { kind: "execute", command: "printf ready", output: "ready\n[REDACTED]" })
    const unmatched = normalizeToolActivity({ toolCallId: "shell", status: "completed", _meta: {
      terminal_output_delta: { terminal_id: "other", data: "wrong tool" },
    } }, call, new ToolActivityOutput())
    assert.equal(unmatched.output, undefined)
  })
})

test("bounds terminal deltas and redacts a secret cut off at the buffer boundary", async () => {
  const secret = ["sensitive", "missing", "long", "suffix"].join("-").repeat(3)
  const limit = TOOL_ACTIVITY_LIMITS.output
  const terminal = new ToolActivityOutput()
  await withRedactedSecrets([secret], async () => {
    const call = normalizeToolActivity({ toolCallId: "shell", kind: "execute" }, undefined, terminal)
    const result = normalizeToolActivity({ toolCallId: "shell", status: "completed", _meta: {
      terminal_output_delta: { terminal_id: "shell", data: "a".repeat(limit - 32) + secret },
    } }, call, terminal)
    assert.match(result.output!, /\[REDACTED\]\n\[… truncated\]$/)
    assert.ok(Buffer.byteLength(result.output!) <= limit)
  })
})

test("retains shell diagnostics when later ACP updates change the tool kind", () => {
  const terminal = new ToolActivityOutput()
  const call = normalizeToolActivity({ toolCallId: "shell", kind: "execute" }, undefined, terminal)
  const progress = normalizeToolActivity({
    toolCallId: "shell", kind: "other", rawInput: { command: "cat missing.txt" },
    _meta: { terminal_output_delta: { terminal_id: "shell", data: "cat: " } },
  }, call, terminal)
  const result = normalizeToolActivity({
    toolCallId: "shell", kind: "read", status: "failed", locations: [{ path: "missing.txt" }],
    rawOutput: { stderr: "No such file", exit_code: 1 },
    _meta: { terminal_output_delta: { terminal_id: "shell", data: "missing.txt" } },
  }, progress, terminal)
  assert.deepEqual(result, {
    kind: "execute", command: "cat missing.txt", output: "cat: missing.txt", stderr: "No such file", exitCode: 1,
  })
  assert.equal(normalizeToolActivity({ toolCallId: "shell", kind: "edit" }, result).kind, "execute")
})

test("preserves command, exit code and bounded error output for failed shell calls", async () => {
  const terminal = new ToolActivityOutput()
  const call = normalizeToolActivity({ toolCallId: "shell", kind: "execute", rawInput: { command: "cat missing.txt" } })
  const result = normalizeToolActivity({ toolCallId: "shell", status: "failed", rawOutput: { exit_code: 1 },
    _meta: { terminal_output_delta: { terminal_id: "shell", data: "cat: missing.txt: No such file or directory\n" } },
  }, call, terminal)
  assert.deepEqual(result, { kind: "execute", command: "cat missing.txt", exitCode: 1,
    output: "cat: missing.txt: No such file or directory\n" })
  const event = RunnerStreamEventSchema.parse({ type: "tool_result", callId: "shell", output: "", details: result, isError: true })
  assert.equal(event.type, "tool_result")
  assert.deepEqual(event.details, result)

  const secret = ["private", "example"].join("-")
  await withRedactedSecrets([secret], async () => {
    const split = normalizeToolActivity({ toolCallId: "shell", status: "failed",
      _meta: { terminal_exit: { terminal_id: "shell", exit_code: 2 } },
      rawOutput: { stdout: "partial result", stderr: `\u001b[31m${secret}${"😀".repeat(5000)}` },
    }, call)
    assert.equal(split.exitCode, 2)
    assert.equal(split.output, "partial result")
    assert.match(split.stderr!, /^\[REDACTED\]/)
    assert.doesNotMatch(split.stderr!, /\u001b|private-example/)
    assert.ok(Buffer.byteLength(split.stderr!) <= TOOL_ACTIVITY_LIMITS.output)
  })
  assert.equal(normalizeToolActivity({ toolCallId: "shell", status: "failed",
    _meta: { terminal_exit: { terminal_id: "other", exit_code: 9 } }, rawOutput: { exit_code: "1" },
  }, call).exitCode, undefined)
})

test("buffers unterminated in-progress stderr and flushes it on terminal update", () => {
  const terminal = new ToolActivityOutput()
  const stderrBuffer = new ToolActivityOutput()
  const call = normalizeToolActivity(
    { toolCallId: "shell-err", kind: "execute", rawInput: { command: "cat /root/secret" } },
    undefined,
    terminal,
    stderrBuffer,
  )
  const mid = normalizeToolActivity(
    { toolCallId: "shell-err", status: "in_progress", rawOutput: { stderr: "permission denied" } },
    call,
    terminal,
    stderrBuffer,
  )
  assert.equal(mid.stderr, undefined)
  const done = normalizeToolActivity(
    { toolCallId: "shell-err", status: "failed", rawOutput: { exit_code: 1 } },
    mid,
    terminal,
    stderrBuffer,
  )
  assert.equal(done.exitCode, 1)
  assert.equal(done.stderr, "permission denied")
})

test("redacts secrets split across in-progress inline stdout updates", async () => {
  const secret = ["split", "inline", "token", "98765"].join("-")
  await withRedactedSecrets([secret], async () => {
    const terminal = new ToolActivityOutput()
    const stderrBuffer = new ToolActivityOutput()
    const inlineOutput = new ToolActivityOutput()
    const call = normalizeToolActivity(
      { toolCallId: "shell-split", kind: "execute", rawInput: { command: "echo secret" } },
      undefined,
      terminal,
      stderrBuffer,
      inlineOutput,
    )
    const part1 = normalizeToolActivity(
      { toolCallId: "shell-split", status: "in_progress", rawOutput: { stdout: `val=${secret.slice(0, 12)}` } },
      call,
      terminal,
      stderrBuffer,
      inlineOutput,
    )
    assert.equal(part1.output, undefined)
    const part2 = normalizeToolActivity(
      { toolCallId: "shell-split", status: "in_progress", rawOutput: { stdout: `${secret.slice(12)}\n` } },
      part1,
      terminal,
      stderrBuffer,
      inlineOutput,
    )
    assert.equal(part2.output, "val=[REDACTED]\n")
    assert.doesNotMatch(part2.output!, /98765/)
  })
})

test("ignores malformed, unsupported and arbitrary raw payloads", () => {
  const malformed = { toolCallId: "test", kind: "execute", rawInput: { command: ["ls"] },
    rawOutput: { internal: "not shown" }, content: [null, { type: "content" }, { type: "diff", path: "bad" }] }
  assert.deepEqual(normalizeToolActivity(malformed as ToolCallUpdate), { kind: "execute" })
  assert.deepEqual(normalizeToolActivity({ toolCallId: "test", kind: "read", rawOutput: "private file" }), {})
})

test("extracts live terminal output without leaking split secrets or corrupting split escapes", async () => {
  const secret = ["token", "sample"].join("-")
  await withRedactedSecrets([secret], async () => {
    const start = normalizeToolActivity({ toolCallId: "sh-1", kind: "execute", rawInput: { command: "echo hi" } })
    const delta = new ToolActivityOutput()
    const d1 = normalizeToolActivity({
      toolCallId: "sh-1",
      status: "in_progress",
      _meta: { terminal_output_delta: { terminal_id: "sh-1", data: "line1 " + secret.slice(0, 3) } },
    }, start, delta)
    assert.equal(d1.output, undefined)
    const d2 = normalizeToolActivity({
      toolCallId: "sh-1",
      status: "in_progress",
      _meta: { terminal_output_delta: { terminal_id: "sh-1", data: secret.slice(3) + "\nline2" } },
    }, d1, delta)
    assert.equal(d2.output, "line1 [REDACTED]\n")
    assert.equal(normalizeToolActivity({ toolCallId: "sh-1", status: "completed" }, d2, delta).output,
      "line1 [REDACTED]\nline2")

    const snapshot = new ToolActivityOutput()
    const c1 = normalizeToolActivity({
      toolCallId: "sh-2",
      status: "in_progress",
      _meta: { terminal_output: { terminal_id: "sh-2", data: "ok\r" } },
    }, start, snapshot)
    assert.equal(c1.output, undefined)
    const c2 = normalizeToolActivity({
      toolCallId: "sh-2",
      status: "in_progress",
      _meta: { terminal_output: { terminal_id: "sh-2", data: "\n\u001b[" } },
    }, c1, snapshot)
    assert.equal(c2.output, "ok\n")
    const c3 = normalizeToolActivity({
      toolCallId: "sh-2",
      status: "in_progress",
      _meta: { terminal_output: { terminal_id: "sh-2", data: "32mgreen\u001b[0m\r\n" } },
    }, c2, snapshot)
    assert.equal(c3.output, "ok\ngreen\n")
    const cFinal = normalizeToolActivity({
      toolCallId: "sh-2",
      status: "completed",
      _meta: { terminal_output: { terminal_id: "sh-2", data: "ok\ngreen\ndone\n" } },
    }, c3, snapshot)
    assert.equal(cFinal.output, "ok\ngreen\ndone\n")

    const cr = normalizeToolActivity({
      toolCallId: "sh-3",
      status: "in_progress",
      _meta: { terminal_output_delta: { terminal_id: "sh-3", data: "50%\r60%\r" } },
    }, start, new ToolActivityOutput())
    assert.equal(cr.output, "50%\n")
    const clipped = normalizeToolActivity({
      toolCallId: "sh-4",
      status: "completed",
      _meta: { terminal_output_delta: { terminal_id: "sh-4", data: "\u001b[38;5;196ma\u001b[0m".repeat(1200) + "\n" } },
    }, start, new ToolActivityOutput())
    assert.ok(clipped.output?.endsWith("\n[… truncated]"))
  })
})

test("result snapshot replaces streamed terminal deltas instead of duplicating the output", () => {
  // claude-agent-acp 0.118.0 streams a foreground command's output live as
  // terminal_output_delta chunks, then its tool result re-sends the whole
  // output as a terminal_output replacement snapshot in a status-less update
  // before the completed update. The snapshot is the structured stdout, which
  // the CLI trims, so it is not an extension of the streamed bytes.
  const lines = Array.from({ length: 90 }, (_, i) => `qa-tool-line-${String(i + 1).padStart(3, "0")}`).join("\n")
  const terminal = new ToolActivityOutput()
  const stderrBuffer = new ToolActivityOutput()
  const inlineOutput = new ToolActivityOutput()
  const call = normalizeToolActivity(
    { toolCallId: "sh-live", kind: "execute", rawInput: { command: "sleep 4; seq -f qa-tool-line-%03g 1 90" } },
    undefined, terminal, stderrBuffer, inlineOutput,
  )
  const streamed = normalizeToolActivity({
    toolCallId: "sh-live",
    _meta: { terminal_output_delta: { terminal_id: "sh-live", data: lines + "\n" } },
  }, call, terminal, stderrBuffer, inlineOutput)
  const replaced = normalizeToolActivity({
    toolCallId: "sh-live",
    _meta: { terminal_output: { terminal_id: "sh-live", data: lines } },
  }, streamed, terminal, stderrBuffer, inlineOutput)
  const done = normalizeToolActivity({
    toolCallId: "sh-live",
    status: "completed",
    _meta: { terminal_exit: { terminal_id: "sh-live", exit_code: 0 } },
    content: [{ type: "terminal", terminalId: "sh-live" }],
  }, replaced, terminal, stderrBuffer, inlineOutput)
  assert.equal(done.exitCode, 0)
  assert.equal(done.output, lines)
})

test("normalizePlanEntries bounds entries, validates statuses, and redacts secrets", () => {
  const secret = ["plan", randomUUID().replaceAll("-", "")].join("_")
  withRedactedSecrets([secret], () => {
    const entries = normalizePlanEntries([
      null,
      { content: "   ", status: "pending" },
      { content: `Step ${secret}`, status: "in_progress", priority: "high" },
      { content: "Unknown status falls back", status: "weird" },
      ...Array.from({ length: 40 }, (_, i) => ({ content: `Step ${i}`, status: "pending" })),
    ])
    assert.equal(entries.length, 32)
    assert.deepEqual(entries[0], { content: "Step [REDACTED]", status: "in_progress", priority: "high" })
    assert.deepEqual(entries[1], { content: "Unknown status falls back", status: "pending" })
  })
})

test("extracts redacted rawInput edit previews before diff content arrives", () => {
  const secret = ["edit", randomUUID().replaceAll("-", "")].join("_")
  withRedactedSecrets([secret], () => {
    const started = normalizeToolActivity({
      toolCallId: "edit-1",
      kind: "edit",
      rawInput: { file_path: "src/app.ts", old_string: `const k = "${secret}"`, new_string: "const k = env.KEY" },
    })
    assert.deepEqual(started, {
      kind: "edit",
      edits: [{ path: "src/app.ts", oldText: 'const k = "[REDACTED]"', newText: "const k = env.KEY" }],
    })
    const completed = normalizeToolActivity({
      toolCallId: "edit-1",
      content: [{ type: "diff", path: "src/app.ts", oldText: "old", newText: "final" }],
    }, started)
    assert.deepEqual(completed.edits, [{ path: "src/app.ts", oldText: "old", newText: "final" }])
  })
})

// A Codex app-server test double. The production codex-acp adapter spawns it via
// CODEX_PATH, negotiates the app-server handshake, and sends the effective
// thread/start and turn/start requests to it, which it logs for assertions.
const fakeCodexAppServer = `#!${process.execPath}
const fs = require("node:fs")
const { createInterface } = require("node:readline")
const log = entry => fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(entry) + "\\n")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
const notify = (method, params) => send({ method, params })
let threads = 0
let turns = 0
let imageMcp
let waitMcp
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line)
  if (method === undefined) return
  log({ method, params })
  const reply = result => send({ id, result })
  switch (method) {
    case "initialize":
      return reply({ userAgent: "fake-codex", codexHome: process.env.CODEX_HOME })
    case "config/read":
      return reply({ config: {}, layers: [], origins: {} })
    case "configRequirements/read":
      return reply({ requirements: null })
    case "account/read":
      return reply({ account: { type: "apiKey" }, requiresOpenaiAuth: false })
    case "model/list":
      return reply({ data: [{ id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT 5.4", description: "",
        supportedReasoningEfforts: [], defaultReasoningEffort: "medium", isDefault: true, isRecommended: true }], nextCursor: null })
    case "thread/start": {
      imageMcp = params.config?.mcp_servers?.images
      waitMcp = params.config?.mcp_servers?.wait
      const thread = { id: "thread-" + ++threads, parentThreadId: null, status: { type: "idle" },
        path: null, cwd: params.cwd, preset: null, metadata: null }
      reply({ thread })
      return notify("thread/started", { thread })
    }
    case "thread/read":
      return reply({ thread: { id: params.threadId, parentThreadId: null, status: { type: "notLoaded" },
        path: null, cwd: null, preset: null, metadata: null } })
    case "thread/resume":
      // Carries the permissions Codex persisted for the session, as the real app-server
      // does, so the adapter restores the matching agent mode instead of the default.
      return reply({ thread: { id: params.threadId, parentThreadId: null, status: { type: "idle" },
        path: null, cwd: params.cwd ?? null, preset: null, metadata: null,
        sandbox: { type: "workspaceWrite" }, approvalPolicy: "on-request", approvalsReviewer: "auto_review" } })
    case "turn/start": {
      const turn = { id: "turn-" + ++turns, clientTurnId: null, rootTurnId: null, items: [], itemsView: "notLoaded",
        status: "completed", error: null, startedAt: null, completedAt: null, durationMs: null }
      reply({ turn: { ...turn, status: "inProgress" } })
      notify("turn/started", { threadId: params.threadId, turn: { ...turn, status: "inProgress" } })
      if (waitMcp) {
        const item = { id: "bad-wait", type: "mcpToolCall", server: "wait", tool: "wait_for_task",
          arguments: {}, status: "inProgress", result: null, error: null }
        const update = (method, item) => notify(method, { threadId: params.threadId, turnId: turn.id, item })
        update("item/started", item)
        const response = await fetch(waitMcp.url, {
          method: "POST", headers: { ...waitMcp.http_headers, "content-type": "application/json",
            accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: item.id, method: "tools/call",
            params: { name: item.tool, arguments: item.arguments } }),
        })
        if (!response.ok) throw new Error("Wait MCP returned " + response.status)
        const { result } = await response.json()
        update("item/completed", { ...item, result, status: result.isError ? "failed" : "completed" })
      }
      if (imageMcp) {
        const item = (id, prompt) => ({ id, type: "mcpToolCall", server: "images", tool: "generate_image",
          arguments: { prompt }, status: "inProgress", result: null, error: null })
        const update = (method, item) => notify(method, { threadId: params.threadId, turnId: turn.id, item })
        const items = [item("missing", "missing"), item("timeout", "timeout")]
        for (const pending of items) update("item/started", pending)
        const results = await Promise.all(items.map(async pending => {
          const response = await fetch(imageMcp.url, {
            method: "POST", headers: { ...imageMcp.http_headers, "content-type": "application/json",
              accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: pending.id, method: "tools/call",
              params: { name: pending.tool, arguments: pending.arguments } }),
          })
          if (!response.ok) throw new Error("Image MCP returned " + response.status)
          const { result } = await response.json()
          return { ...pending, result, status: result.isError ? "failed" : "completed" }
        }))
        for (const completed of results.reverse()) update("item/completed", completed)
      }
      notify("item/completed", { threadId: params.threadId, turnId: turn.id,
        item: { id: "item-" + turns, type: "agentMessage", text: "ok", phase: null } })
      return notify("turn/completed", { threadId: params.threadId, turn, usage: null })
    }
    default:
      return reply({})
  }
})
`

describe("Codex workspace-write sandbox network access", () => {
  let root: string
  let adapterDir: string
  let appServerLog: string
  let gatewayBaseUrl: string
  let gateway: ReturnType<typeof createServer>
  let imageRequests: string[]
  const originalPath = process.env.PATH
  // Ambient personal settings change the effective Codex policy: an inherited
  // CODEX_CONFIG makes spawnEnvironment defer to it (deliberate in production),
  // and INITIAL_AGENT_MODE overrides the adapter's mode selection. Isolate both
  // for the suite and restore them afterwards.
  const isolatedEnv = ["CODEX_CONFIG", "INITIAL_AGENT_MODE"] as const
  const ambient = new Map<string, string | undefined>()
  const codexHarness = DEFAULT_HARNESSES.find(harness => harness.command === "codex-acp")!

  before(async () => {
    for (const name of isolatedEnv) {
      ambient.set(name, process.env[name])
      delete process.env[name]
    }
    root = await mkdtemp(join(tmpdir(), "moyai-codex-network-"))
    appServerLog = join(root, "app-server.log")
    // The exact adapter package version the sandbox image installs.
    adapterDir = join(createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp/package.json"), "..")
    const bin = join(root, "bin")
    await mkdir(bin)
    await writeFile(join(bin, "codex-acp"),
      `#!/bin/sh\nexec "${process.execPath}" "${join(adapterDir, "dist", "index.js")}" "$@"\n`, { mode: 0o700 })
    await writeFile(join(root, "codex"), fakeCodexAppServer, { mode: 0o700 })
    await mkdir(join(root, "codex-home"))
    await mkdir(join(root, "workspace"))
    process.env.PATH = [bin, originalPath].filter(Boolean).join(delimiter)
    imageRequests = []
    gateway = createServer(async (req, res) => {
      if (req.url?.endsWith("/models")) {
        res.setHeader("content-type", "application/json")
        res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-5.4", object: "model", created: 0, owned_by: "openai" }] }))
        return
      }
      if (req.url?.endsWith("/images/generations")) {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const { prompt } = JSON.parse(Buffer.concat(chunks).toString())
        imageRequests.push(prompt)
        res.writeHead(prompt === "timeout" ? 504 : 403, {
          "x-moyai-image-error": prompt === "timeout" ? "timeout" : "no_model",
        }).end("private gateway details")
        return
      }
      res.statusCode = 404
      res.end("{}")
    })
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
    gatewayBaseUrl = `http://127.0.0.1:${(gateway.address() as { port: number }).port}/v1`
  })

  after(async () => {
    for (const name of isolatedEnv) {
      const value = ambient.get(name)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    await new Promise(resolve => gateway.close(resolve))
    await rm(root, { recursive: true, force: true })
  })

  function codexRequest(runId: string, nativeSessionId?: string) {
    return RunnerTurnRequestSchema.parse({
      sessionId: "codex-network-session", runId, writerEpoch: 1, prompt: "hello", harness: codexHarness,
      modelId: "gpt-5.4", gatewayBaseUrl, gatewayApiKey: "<API_KEY>",
      attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": "codex-network-session",
        "x-moyai-run-id": runId, "x-moyai-harness-id": codexHarness.id },
      env: { CODEX_PATH: join(root, "codex"), CODEX_HOME: join(root, "codex-home"), FAKE_CODEX_LOG: appServerLog },
      ...(nativeSessionId ? { nativeSessionId } : {}),
    })
  }

  async function runCodexTurn(req: Parameters<AcpBridge["runTurn"]>[0]) {
    const bridge = new AcpBridge()
    const events: RunnerStreamEvent[] = []
    try {
      await bridge.runTurn(req, join(root, "workspace"), new AbortController().signal, event => events.push(event))
    } finally {
      await bridge.close()
    }
    assert.deepEqual(events.at(-1), { type: "complete", text: "ok", blankFinal: false, usage: undefined })
    return events.find(event => event.type === "native_session")?.nativeSessionId
  }

  async function turnStarts() {
    return (await readFile(appServerLog, "utf8")).trim().split("\n").filter(Boolean)
      .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> })
      .filter(entry => entry.method === "turn/start")
      .map(({ params }) => ({
        approvalPolicy: params.approvalPolicy,
        approvalsReviewer: params.approvalsReviewer,
        sandboxPolicy: params.sandboxPolicy,
      }))
  }

  it("starts fresh and resumed Codex turns with workspace-write network access and unchanged approvals", async () => {
    // The Codex command sandbox may reach the network: OpenSandbox still constrains all egress,
    // while the approval policy, the Guardian auto-review reviewer and the filesystem policy stay as shipped.
    const expected = {
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandboxPolicy: {
        type: "workspaceWrite", writableRoots: [], networkAccess: true,
        excludeTmpdirEnvVar: false, excludeSlashTmp: false,
      },
    }
    const nativeSessionId = await runCodexTurn(codexRequest("first"))
    assert.ok(nativeSessionId)
    assert.deepEqual(await turnStarts(), [expected])
    // A resumed session on a fresh adapter process keeps the same effective policy.
    await runCodexTurn(codexRequest("second", nativeSessionId))
    assert.deepEqual(await turnStarts(), [expected, expected])
    // The read-only mode stays network-denied in the shipped adapter.
    const dist = await readFile(join(adapterDir, "dist", "index.js"), "utf8")
    assert.match(dist, /type: "readOnly",\n {6}networkAccess: false/)
    // The sandbox image installs the adapter version this regression test drives.
    const dockerfile = await readFile(new URL("../../../Dockerfile", import.meta.url), "utf8")
    const manifest = JSON.parse(await readFile(join(adapterDir, "package.json"), "utf8")) as { version: string }
    assert.ok(dockerfile.includes(`@agentclientprotocol/codex-acp@${manifest.version}`),
      `Dockerfile must install the codex-acp version the regression test drives (${manifest.version})`)
  })

  it("records distinct safe image failures from concurrent calls through the Codex adapter", async t => {
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    const runner = Fastify()
    const workspace = join(root, "workspace")
    const serverUrl = gatewayBaseUrl.slice(0, -"/v1".length)
    const images = registerImages(runner, workspace, serverUrl)
    t.after(async () => { images.end(); await runner.close(); await provider.shutdown(); trace.disable() })
    await runner.listen({ host: "localhost", port: 0 })

    const req = { ...codexRequest("image-errors"), gatewayBaseUrl: serverUrl + "/api/internal/gateway/v1",
      gatewayImageToken: randomUUID() }
    const imagesEndpoint = images.begin(req, new AbortController().signal, () => {})
    assert.ok(imagesEndpoint)
    await runCodexTurn({ ...req, additionalServers: { images: imagesEndpoint } })

    const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.tool_call")
    assert.deepEqual(imageRequests.sort(), ["missing", "timeout"])
    assert.deepEqual(spans.map(span => [
      span.attributes["moyai.tool.call_id"], span.attributes["moyai.tool.error.type"], span.status,
    ]), [
      ["timeout", "image.timeout", { code: SpanStatusCode.ERROR, message: "image.timeout" }],
      ["missing", "image.no_model", { code: SpanStatusCode.ERROR, message: "image.no_model" }],
    ])
    assert.doesNotMatch(JSON.stringify(spans.map(({ attributes, events, status }) => ({ attributes, events, status }))),
      /private gateway details|Delivery is unknown|No image request was sent/)
  })

  it("records invalid wait input through the Codex adapter", async t => {
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    const runner = Fastify()
    const wait = registerBackgroundWait(runner, join(root, "workspace"))
    t.after(async () => { wait.end(); await runner.close(); await provider.shutdown(); trace.disable() })
    await runner.listen({ host: "localhost", port: 0 })

    const endpoint = wait.begin(new AbortController().signal)
    assert.ok(endpoint)
    await runCodexTurn({ ...codexRequest("wait-errors"), additionalServers: { wait: endpoint } })

    const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.tool_call")
    assert.equal(spans.length, 1)
    const [span] = spans
    assert.equal(span.attributes["moyai.tool.call_id"], "bad-wait")
    assert.equal(span.attributes["moyai.tool.error.type"], "wait.invalid_watch_input", JSON.stringify(span.status))
    assert.doesNotMatch(JSON.stringify({ attributes: span.attributes, events: span.events, status: span.status }), /Provide status_file/)
  })
})
