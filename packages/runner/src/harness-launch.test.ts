// Characterization tests for how each built-in harness is launched.
//
// They describe behaviour per harness id through AcpBridge.runTurn and a recording ACP adapter:
// which executable starts, with which arguments and environment, how the gateway is
// authenticated and how the model is selected. Nothing here depends on where the launch
// table lives, so the tests must keep passing when the per-harness branches move.
import assert from "node:assert/strict"
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { after, before, describe, it, type TestContext } from "node:test"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge } from "./acp-bridge.js"

const ENV_KEYS = [
  "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
  "OPENAI_MODEL", "ANTHROPIC_MODEL", "MOYAI_MODEL_ID", "MOYAI_SESSION_ID", "MOYAI_RUN_ID", "NODE_ENV",
  "CUSTOM_BASE_URL", "GOOGLE_GEMINI_BASE_URL", "MOYAI_LITELLM_BASE_URL", "OPENCODE_CONFIG_CONTENT",
  "COPILOT_PROVIDER_BASE_URL", "COPILOT_PROVIDER_BEARER_TOKEN", "COPILOT_MODEL", "COPILOT_AUTO_UPDATE",
  "MCP_TOOL_TIMEOUT", "CLAUDE_CODE_EFFORT_LEVEL", "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "CLAUDE_CODE_MCP_STARTUP_WAIT_MS",
  "CODEX_CONFIG", "PI_CODING_AGENT_DIR", "MOYAI_PI_API_KEY", "PI_OFFLINE", "OPENROUTER_API_KEY", "ANTHROPIC_AUTH_TOKEN",
]

// A minimal ACP agent that records how it was started and every request it receives.
// FAKE_AUTH_METHODS, FAKE_PROVIDERS, FAKE_MODEL_OPTIONS and FAKE_REJECT_SET_MODEL shape its replies.
const recorder = `#!${process.execPath}
const fs = require("node:fs")
const { basename, join } = require("node:path")
const { createInterface } = require("node:readline")
const command = basename(process.argv[1])
const record = entry => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\\n")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
const json = name => process.env[name] ? JSON.parse(process.env[name]) : undefined
const piFile = name => {
  try { return JSON.parse(fs.readFileSync(join(process.env.PI_CODING_AGENT_DIR, name), "utf8")) } catch { return undefined }
}
const select = (currentValue, values) => [{
  id: "model", category: "model", type: "select", name: "Model", currentValue,
  options: values.map(value => ({ value, name: value })),
}]
record({ method: "launch", command, args: process.argv.slice(2), cwd: process.cwd(),
  env: Object.fromEntries(${JSON.stringify(ENV_KEYS)}.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])) })
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (!method) return
  const reply = result => send({ id, result })
  const entry = { method, command }
  if (method === "initialize") {
    entry.gatewayAuthCapability = params.clientCapabilities?.auth?._meta?.gateway
    record(entry)
    reply({ protocolVersion: 1, authMethods: json("FAKE_AUTH_METHODS")?.map(id => ({ id, name: id })), agentCapabilities: {
      sessionCapabilities: { resume: {} },
      // The real pi-acp cannot take ACP mcpServers; Pi reads them from its generated mcp.json.
      mcpCapabilities: { http: command !== "pi-acp" },
      ...(process.env.FAKE_PROVIDERS === "1" ? { providers: {} } : {}),
    } })
  } else if (method === "authenticate" || method === "providers/set") {
    record({ ...entry, params })
    reply({})
  } else if (method === "session/new") {
    const pi = command === "pi-acp" && piFile("settings.json")
    const openCode = command === "opencode" && json("OPENCODE_CONFIG_CONTENT")?.model
    const supplied = json("FAKE_MODEL_OPTIONS")
    const configOptions = supplied ? select(supplied.current, supplied.values)
      : openCode ? select(openCode, [openCode])
      : pi ? select(pi.defaultProvider + "/" + pi.defaultModel, [pi.defaultProvider + "/" + pi.defaultModel])
      : undefined
    record({ ...entry, cwd: params.cwd, mcpNames: params.mcpServers.map(server => server.name),
      pi: command === "pi-acp" ? { models: piFile("models.json"), settings: piFile("settings.json"), mcp: piFile("mcp.json") } : undefined })
    reply({ sessionId: "native-" + process.pid, ...(configOptions ? { configOptions } : {}) })
  } else if (method === "session/set_config_option") {
    record({ ...entry, configId: params.configId, value: params.value })
    reply({ configOptions: select(params.value, [params.value]) })
  } else if (method === "session/set_model") {
    record({ ...entry, modelId: params.modelId })
    if (process.env.FAKE_REJECT_SET_MODEL === "1") return send({ id, error: { code: -32602, message: "Model rejected" } })
    reply({})
  } else if (method === "session/set_mode") {
    record({ ...entry, modeId: params.modeId })
    reply({})
  } else if (method === "session/prompt") {
    record(entry)
    send({ method: "session/update", params: { sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } })
    reply({ stopReason: "end_turn" })
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: "Method not found" } })
  }
})
`

type Line = {
  method: string; command: string; args?: string[]; cwd?: string; env?: Record<string, string>
  gatewayAuthCapability?: unknown; params?: any; mcpNames?: string[]; pi?: any
  configId?: string; value?: string; modelId?: string; modeId?: string
}

// Every command the runner launches today, with the harness id that selects its behaviour.
// claude-agent-acp is the same Claude Code harness under the adapter's upstream name.
const LAUNCHES = [
  { id: "claude-code", command: "claude-code-acp", args: [] },
  { id: "claude-code", command: "claude-agent-acp", args: [] },
  { id: "codex", command: "codex-acp", args: [] },
  { id: "hermes", command: "hermes", args: ["acp"] },
  { id: "antigravity", command: "agy", args: ["acp"] },
  { id: "opencode", command: "opencode", args: ["acp"] },
  { id: "pi", command: "pi-acp", args: [] },
  { id: "copilot", command: "copilot", args: ["--acp"] },
  { id: "custom", command: "moyai-custom-acp", args: [] },
]
const IDS = ["claude-code", "codex", "hermes", "antigravity", "opencode", "pi", "copilot", "custom"]

const DIRECT_GATEWAY = "https://gateway.example/v1"
// The control plane's own gateway route; some harnesses reach it through the runner's local relay.
const MOYAI_GATEWAY = "http://127.0.0.1:1/api/internal/gateway/v1"
const RELAY_KEY = "<RUNNER_RELAY>"
const GATEWAY_KEY = "gateway-key"

// Ambient settings that would change the launch environment. The sandbox running these
// tests may itself be a harness, so they are cleared for the duration of the file.
const AMBIENT = [
  ...ENV_KEYS, "MOYAI_CODEX_BUILTIN_CATALOG", "MOYAI_ALLOWED_GATEWAY_HOSTS", "HERMES_MANAGED_DIR",
  "FAKE_LOG", "FAKE_AUTH_METHODS", "FAKE_PROVIDERS", "FAKE_MODEL_OPTIONS", "FAKE_REJECT_SET_MODEL",
]

describe("built-in harness launch", () => {
  let root: string
  let count = 0
  const saved = new Map<string, string | undefined>()

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "moyai-harness-launch-"))
    for (const { command } of LAUNCHES) await writeFile(join(root, command), recorder, { mode: 0o700 })
    // Not a launchable command, even though an executable with this name is on PATH.
    await writeFile(join(root, "moyai-unlisted-acp"), recorder, { mode: 0o700 })
    for (const name of [...AMBIENT, "PATH"]) saved.set(name, process.env[name])
    for (const name of AMBIENT) delete process.env[name]
    process.env.NODE_ENV = "production"
    process.env.PATH = [root, saved.get("PATH")].filter(Boolean).join(delimiter)
  })

  after(async () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(root, { recursive: true, force: true })
  })

  function harnessFor(id: string, command?: string) {
    const harness = DEFAULT_HARNESSES.find(harness => harness.id === id)
    assert.ok(harness, `${id} is not a built-in harness`)
    return command ? { ...harness, command } : harness
  }

  type Options = {
    command?: string; modelId?: string; gatewayBaseUrl?: string; env?: Record<string, string>
    permissionMode?: "ask" | "yolo"; harness?: Record<string, unknown>; additionalServers?: Record<string, { url: string; token: string }>
  }

  async function launch(t: TestContext, id: string, options: Options = {}) {
    const bridge = new AcpBridge({ setupTimeoutMs: 8000 })
    t.after(() => bridge.close())
    const sessionId = `launch-${++count}`
    const log = join(root, `${sessionId}.log`)
    const request = { ...RunnerTurnRequestSchema.parse({
      sessionId, runId: `run-${count}`, writerEpoch: 1, prompt: "hello",
      harness: { ...harnessFor(id, options.command), ...options.harness },
      modelId: options.modelId ?? "openai/gpt-5.1",
      gatewayBaseUrl: options.gatewayBaseUrl ?? DIRECT_GATEWAY, gatewayApiKey: GATEWAY_KEY,
      attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": sessionId, "x-moyai-run-id": `run-${count}`, "x-moyai-harness-id": id },
      env: { FAKE_LOG: log, ...options.env },
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
    }), ...(options.additionalServers ? { additionalServers: options.additionalServers } : {}) }
    const events: RunnerStreamEvent[] = []
    const lines = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean)
      .map(line => JSON.parse(line) as Line)
    const done = bridge.runTurn(request, root, new AbortController().signal, event => events.push(event))
    return { bridge, request, events, lines, done }
  }

  async function completed(t: TestContext, id: string, options: Options = {}) {
    const run = await launch(t, id, options)
    await run.done
    assert.equal(run.events.at(-1)?.type, "complete", `${id}: the turn did not complete`)
    const lines = await run.lines()
    const started = lines.filter(line => line.method === "launch")
    assert.equal(started.length, 1, `${id}: expected exactly one harness process`)
    return { ...run, lines, started: started[0]!, env: started[0]!.env!, calls: (method: string) => lines.filter(line => line.method === method) }
  }

  describe("executable and arguments", () => {
    it("the catalog lists the eight built-in harnesses with their launch command and arguments", () => {
      assert.deepEqual(DEFAULT_HARNESSES.map(({ id, command, args, adapterType }) => ({ id, command, args, adapterType })), [
        { id: "claude-code", command: "claude-code-acp", args: [], adapterType: "acp" },
        { id: "codex", command: "codex-acp", args: [], adapterType: "acp" },
        { id: "hermes", command: "hermes", args: ["acp"], adapterType: "acp" },
        { id: "antigravity", command: "agy", args: ["acp"], adapterType: "acp" },
        { id: "opencode", command: "opencode", args: ["acp"], adapterType: "acp" },
        { id: "pi", command: "pi-acp", args: [], adapterType: "acp" },
        { id: "copilot", command: "copilot", args: ["--acp"], adapterType: "acp" },
        { id: "custom", command: "moyai-custom-acp", args: [], adapterType: "acp" },
      ])
    })

    for (const { id, command, args } of LAUNCHES) {
      it(`${id} starts ${[command, ...args].join(" ")} in the workspace and runs the turn over ACP`, async t => {
        const { started, lines, request } = await completed(t, id, { command })
        assert.equal(started.command, command)
        assert.deepEqual(started.args, args)
        assert.equal(started.cwd, root)
        assert.equal(started.env!.MOYAI_SESSION_ID, request.sessionId)
        assert.deepEqual(lines.filter(line => ["initialize", "session/new", "session/prompt"].includes(line.method)).map(line => line.method),
          ["initialize", "session/new", "session/prompt"])
        assert.equal(lines.find(line => line.method === "session/new")!.cwd, root)
      })

      it(`${id} (${command}) is not started with arguments other than its own`, async t => {
        const run = await launch(t, id, { command, harness: { args: [...args, "--extra"] } })
        await assert.rejects(run.done, /Harness launch configuration is not in the allowlist/)
        assert.deepEqual(await run.lines(), [])
      })
    }

    it("a command outside the built-in set is never started, even when it is installed", async t => {
      const requests: Array<{ url: string; model: string }> = []
      t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
        requests.push({ url: String(url), model: JSON.parse(String(init?.body)).model })
        return new Response('data: {"choices":[{"delta":{"content":"text only"}}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } })
      })
      const run = await launch(t, "custom", { command: "moyai-unlisted-acp" })
      await run.done
      assert.deepEqual(await run.lines(), [])
      assert.deepEqual(run.events.find(event => event.type === "status"), {
        type: "status", code: undefined, message: "Adapter 'moyai-unlisted-acp' not installed in sandbox; routing via LiteLLM gateway",
      })
      assert.deepEqual(requests, [{ url: `${DIRECT_GATEWAY}/chat/completions`, model: "openai/gpt-5.1" }])
      const final = run.events.at(-1)
      assert.equal(final?.type === "complete" && final.text, "text only")
    })
  })

  describe("gateway environment", () => {
    for (const id of IDS.filter(id => id !== "pi" && id !== "antigravity")) {
      it(`${id} receives the gateway URL, key and selected model in the provider variables`, async t => {
        const { env } = await completed(t, id, { modelId: "openai/gpt-5.1" })
        assert.deepEqual(Object.fromEntries(ENV_KEYS.slice(0, 9).map(name => [name, env[name]])), {
          OPENAI_BASE_URL: DIRECT_GATEWAY, ANTHROPIC_BASE_URL: "https://gateway.example",
          OPENAI_API_KEY: GATEWAY_KEY, CODEX_API_KEY: GATEWAY_KEY, ANTHROPIC_API_KEY: GATEWAY_KEY, GEMINI_API_KEY: GATEWAY_KEY,
          OPENAI_MODEL: "openai/gpt-5.1", ANTHROPIC_MODEL: "openai/gpt-5.1", MOYAI_MODEL_ID: "openai/gpt-5.1",
        })
      })
    }

    for (const id of IDS) {
      it(`${id} does not inherit the runner's NODE_ENV unless the turn sets one`, async t => {
        assert.equal(process.env.NODE_ENV, "production")
        assert.equal((await completed(t, id)).env.NODE_ENV, undefined)
        assert.equal((await completed(t, id, { env: { NODE_ENV: "test" } })).env.NODE_ENV, "test")
      })
    }

    // Claude Code and Codex processes are kept for the session, so they carry no per-run identity.
    for (const [id, command, perRun] of [
      ["claude-code", "claude-code-acp", false], ["claude-code", "claude-agent-acp", false], ["codex", "codex-acp", false],
      ["hermes", "hermes", true], ["antigravity", "agy", true], ["opencode", "opencode", true], ["pi", "pi-acp", true],
      ["copilot", "copilot", true], ["custom", "moyai-custom-acp", true],
    ] as const) {
      it(`${id} (${command}) ${perRun ? "is started for one run and told its run id" : "is started without a run id"}`, async t => {
        const { env, request } = await completed(t, id, { command })
        assert.equal(env.MOYAI_RUN_ID, perRun ? request.runId : undefined)
      })
    }

    // Which harnesses talk to the model through the runner's local relay instead of holding the gateway key.
    for (const [id, direct, moyai] of [
      ["claude-code", false, true], ["codex", false, true], ["hermes", false, true], ["antigravity", true, true],
      ["opencode", false, false], ["pi", false, false], ["copilot", false, false], ["custom", false, false],
    ] as const) {
      it(`${id} ${direct ? "always uses" : moyai ? "uses" : "never uses"} the runner relay${!direct && moyai ? " for the Moyai gateway only" : ""}`, async t => {
        for (const [gatewayBaseUrl, relayed] of [[DIRECT_GATEWAY, direct], [MOYAI_GATEWAY, moyai]] as const) {
          const { env, lines } = await completed(t, id, { gatewayBaseUrl })
          // Pi moves the key it is given to MOYAI_PI_API_KEY.
          const key = id === "pi" ? env.MOYAI_PI_API_KEY : env.OPENAI_API_KEY
          assert.equal(key, relayed ? RELAY_KEY : GATEWAY_KEY, gatewayBaseUrl)
          if (!relayed) {
            assert.equal(id === "pi" ? lines.find(line => line.method === "session/new")!.pi.models.providers.moyai.baseUrl : env.OPENAI_BASE_URL, gatewayBaseUrl)
            assert.equal(env.MOYAI_LITELLM_BASE_URL, undefined)
            continue
          }
          assert.match(env.OPENAI_BASE_URL!, /^http:\/\/127\.0\.0\.1:\d+\/.+\/v1$/)
          assert.notEqual(env.OPENAI_BASE_URL, gatewayBaseUrl)
          assert.equal(env.ANTHROPIC_BASE_URL, env.OPENAI_BASE_URL!.slice(0, -3))
          assert.equal(env.ANTHROPIC_API_KEY, RELAY_KEY)
          assert.equal(env.MOYAI_LITELLM_BASE_URL, new URL("/v1", env.OPENAI_BASE_URL).href)
        }
      })
    }

    it("claude-code gets the catalog defaults for tool timeout, effort and auto-memory, and the turn can override them", async t => {
      const { env } = await completed(t, "claude-code")
      assert.equal(env.MCP_TOOL_TIMEOUT, "900000")
      assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, "medium")
      assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1")
      const overridden = await completed(t, "claude-code", { env: { MCP_TOOL_TIMEOUT: "1000", CLAUDE_CODE_EFFORT_LEVEL: "high" } })
      assert.equal(overridden.env.MCP_TOOL_TIMEOUT, "1000")
      assert.equal(overridden.env.CLAUDE_CODE_EFFORT_LEVEL, "high")
      assert.equal(overridden.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1")
    })

    it("claude-code waits 500 ms for MCP servers at startup only on the Moyai gateway, unless the turn sets the wait", async t => {
      assert.equal((await completed(t, "claude-code")).env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, undefined)
      assert.equal((await completed(t, "claude-code", { gatewayBaseUrl: MOYAI_GATEWAY })).env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, "500")
      assert.equal((await completed(t, "claude-code", { gatewayBaseUrl: MOYAI_GATEWAY, env: { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "0" } }))
        .env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, "0")
    })

    it("no other harness gets Claude Code's defaults", async t => {
      for (const id of IDS.filter(id => id !== "claude-code")) {
        const { env } = await completed(t, id, { gatewayBaseUrl: MOYAI_GATEWAY })
        for (const name of ["MCP_TOOL_TIMEOUT", "CLAUDE_CODE_EFFORT_LEVEL", "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "CLAUDE_CODE_MCP_STARTUP_WAIT_MS"]) {
          assert.equal(env[name], undefined, `${id} ${name}`)
        }
      }
    })

    it("codex starts with network access in workspace-write, and a turn's CODEX_CONFIG replaces it", async t => {
      assert.deepEqual(JSON.parse((await completed(t, "codex")).env.CODEX_CONFIG!), { sandbox_workspace_write: { network_access: true } })
      assert.equal((await completed(t, "codex", { env: { CODEX_CONFIG: '{"model":"mine"}' } })).env.CODEX_CONFIG, '{"model":"mine"}')
      for (const id of IDS.filter(id => id !== "codex")) assert.equal((await completed(t, id)).env.CODEX_CONFIG, undefined, id)
    })

    it("codex gets a 200k context window and 85% compaction limit for Claude models on the Moyai gateway only", async t => {
      const limits = async (options: Options) => {
        const { model_context_window, model_auto_compact_token_limit } = JSON.parse((await completed(t, "codex", options)).env.CODEX_CONFIG!)
        return { model_context_window, model_auto_compact_token_limit }
      }
      const none = { model_context_window: undefined, model_auto_compact_token_limit: undefined }
      for (const modelId of ["anthropic/claude-opus-5-6", "bedrock/us.anthropic.claude-opus-5-6", "claude-sonnet-5-5"]) {
        assert.deepEqual(await limits({ gatewayBaseUrl: MOYAI_GATEWAY, modelId }),
          { model_context_window: 200_000, model_auto_compact_token_limit: 170_000 }, modelId)
      }
      assert.deepEqual(await limits({ gatewayBaseUrl: MOYAI_GATEWAY, modelId: "openai/gpt-5.1" }), none)
      assert.deepEqual(await limits({ gatewayBaseUrl: DIRECT_GATEWAY, modelId: "anthropic/claude-opus-5-6" }), none)
      // A caller's window is kept and the compaction limit follows it; a caller's pair is left alone.
      assert.deepEqual(await limits({ gatewayBaseUrl: MOYAI_GATEWAY, modelId: "claude-sonnet-5-5", env: { CODEX_CONFIG: '{"model_context_window":100000}' } }),
        { model_context_window: 100_000, model_auto_compact_token_limit: 85_000 })
      assert.deepEqual(await limits({ gatewayBaseUrl: MOYAI_GATEWAY, modelId: "claude-sonnet-5-5",
        env: { CODEX_CONFIG: '{"model_context_window":1000,"model_auto_compact_token_limit":10}' } }),
        { model_context_window: 1000, model_auto_compact_token_limit: 10 })
    })

    it("hermes gets CUSTOM_BASE_URL pointing at the relay on the Moyai gateway and none on another gateway", async t => {
      const relayed = await completed(t, "hermes", { gatewayBaseUrl: MOYAI_GATEWAY })
      assert.equal(relayed.env.CUSTOM_BASE_URL, relayed.env.OPENAI_BASE_URL)
      assert.equal((await completed(t, "hermes")).env.CUSTOM_BASE_URL, undefined)
      for (const id of IDS.filter(id => id !== "hermes")) {
        assert.equal((await completed(t, id, { gatewayBaseUrl: MOYAI_GATEWAY })).env.CUSTOM_BASE_URL, undefined, id)
      }
    })

    it("antigravity reaches Gemini through the relay and no other harness gets a Gemini base URL", async t => {
      for (const gatewayBaseUrl of [DIRECT_GATEWAY, MOYAI_GATEWAY]) {
        const { env } = await completed(t, "antigravity", { gatewayBaseUrl, modelId: "gemini-4-neon" })
        assert.equal(env.GOOGLE_GEMINI_BASE_URL, env.OPENAI_BASE_URL!.slice(0, -3))
        assert.equal(env.GEMINI_API_KEY, RELAY_KEY)
        assert.equal(env.MOYAI_MODEL_ID, "gemini-4-neon")
      }
      for (const id of IDS.filter(id => id !== "antigravity")) {
        assert.equal((await completed(t, id, { gatewayBaseUrl: MOYAI_GATEWAY })).env.GOOGLE_GEMINI_BASE_URL, undefined, id)
      }
    })

    it("copilot uses the gateway as its own provider with auto-update off, and no other harness gets Copilot variables", async t => {
      const { env } = await completed(t, "copilot", { modelId: "openai/gpt-5.1" })
      assert.deepEqual([env.COPILOT_PROVIDER_BASE_URL, env.COPILOT_PROVIDER_BEARER_TOKEN, env.COPILOT_MODEL, env.COPILOT_AUTO_UPDATE],
        [DIRECT_GATEWAY, GATEWAY_KEY, "openai/gpt-5.1", "false"])
      for (const id of IDS.filter(id => id !== "copilot")) {
        const other = (await completed(t, id)).env
        for (const name of ["COPILOT_PROVIDER_BASE_URL", "COPILOT_PROVIDER_BEARER_TOKEN", "COPILOT_MODEL", "COPILOT_AUTO_UPDATE"]) {
          assert.equal(other[name], undefined, `${id} ${name}`)
        }
      }
    })

    it("opencode gets one gateway provider holding only the selected model, and no other harness gets an OpenCode config", async t => {
      const { env } = await completed(t, "opencode", { modelId: "openai/gpt-5.1" })
      assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT!), {
        $schema: "https://opencode.ai/config.json", autoupdate: false, share: "disabled",
        providers: { moyai: {
          package: "@opencode/ai/providers/openai-compatible", name: "Moyai",
          settings: { baseURL: "${OPENAI_BASE_URL}", apiKey: "{env:OPENAI_API_KEY}" },
          models: { "openai/gpt-5.1": { name: "openai/gpt-5.1" } },
        } },
        model: "moyai/openai/gpt-5.1", websearch: false,
        policies: [
          { action: "provider.use", resource: "*", effect: "deny" },
          { action: "provider.use", resource: "moyai", effect: "allow" },
        ],
      })
      for (const id of IDS.filter(id => id !== "opencode")) {
        assert.equal((await completed(t, id, { permissionMode: "ask" })).env.OPENCODE_CONFIG_CONTENT, undefined, id)
      }
    })

    it("opencode keeps a turn's own config untouched when it does not have to ask", async t => {
      const supplied = JSON.stringify({ model: "mine/model", permissions: [{ action: "*", resource: "*", effect: "allow" }] })
      assert.equal((await completed(t, "opencode", { env: { OPENCODE_CONFIG_CONTENT: supplied } })).env.OPENCODE_CONFIG_CONTENT, supplied)
    })

    it("opencode asks before everything but reading and searching when the turn requires approval", async t => {
      const ask = [
        { action: "*", resource: "*", effect: "ask" },
        { action: "read", resource: "*", effect: "allow" }, { action: "glob", resource: "*", effect: "allow" },
        { action: "grep", resource: "*", effect: "allow" }, { action: "skill", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "ask" }, { action: "read", resource: "*.env.*", effect: "ask" },
      ]
      const generated = JSON.parse((await completed(t, "opencode", { permissionMode: "ask" })).env.OPENCODE_CONFIG_CONTENT!)
      assert.equal(generated.model, "moyai/openai/gpt-5.1")
      assert.equal(generated.default_agent, "build")
      assert.deepEqual(generated.permissions, ask)
      assert.deepEqual(generated.agents, Object.fromEntries(["build", "plan", "general", "explore"].map(name => [name, { permissions: ask }])))

      // The turn's own config keeps its shape, loses its allow rules and keeps its stricter ones last.
      const deny = { action: "bash", resource: "rm *", effect: "deny" }
      const supplied = JSON.stringify({ model: "mine/model", default_agent: "review",
        permissions: [{ action: "*", resource: "*", effect: "allow" }, deny], agents: { review: { prompt: "careful" } } })
      const merged = JSON.parse((await completed(t, "opencode", { permissionMode: "ask", env: { OPENCODE_CONFIG_CONTENT: supplied } })).env.OPENCODE_CONFIG_CONTENT!)
      assert.equal(merged.model, "mine/model")
      assert.equal(merged.default_agent, "review")
      assert.deepEqual(merged.permissions, [...ask, deny])
      assert.deepEqual(Object.keys(merged.agents).sort(), ["build", "explore", "general", "plan", "review"])
      assert.deepEqual(merged.agents.review, { prompt: "careful", permissions: ask })
    })

    it("opencode refuses to start in ask mode with a config that is not a JSON object", async t => {
      for (const supplied of ["not json", "[]"]) {
        const run = await launch(t, "opencode", { permissionMode: "ask", env: { OPENCODE_CONFIG_CONTENT: supplied } })
        await assert.rejects(run.done, /OPENCODE_CONFIG_CONTENT must be a JSON object when tools require approval/)
        assert.deepEqual(await run.lines(), [])
      }
    })

    it("pi reads one gateway provider from a generated agent directory, holds no provider keys, and the directory is removed afterwards", async t => {
      const run = await completed(t, "pi", {
        modelId: "openai/gpt-5.1", env: { OPENROUTER_API_KEY: "direct", ANTHROPIC_AUTH_TOKEN: "direct" },
        additionalServers: { deploys: { url: "http://127.0.0.1:9/mcp", token: "deploy-token" } },
      })
      const { env } = run
      for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
        assert.equal(env[name], undefined, name)
      }
      assert.equal(env.MOYAI_PI_API_KEY, GATEWAY_KEY)
      assert.equal(env.PI_OFFLINE, "1")
      assert.equal(env.OPENAI_BASE_URL, DIRECT_GATEWAY)
      assert.equal(env.MOYAI_MODEL_ID, "openai/gpt-5.1")
      assert.equal(dirname(env.PI_CODING_AGENT_DIR!), tmpdir())
      assert.match(basename(env.PI_CODING_AGENT_DIR!), /^moyai-pi-/)
      const setup = run.calls("session/new")[0]!
      assert.deepEqual(setup.pi.models, { providers: { moyai: {
        name: "Moyai", baseUrl: DIRECT_GATEWAY, api: "openai-completions", apiKey: "$MOYAI_PI_API_KEY",
        models: [{ id: "openai/gpt-5.1", name: "openai/gpt-5.1" }],
      } } })
      assert.deepEqual(setup.pi.settings, {
        defaultProvider: "moyai", defaultModel: "openai/gpt-5.1", quietStartup: true,
        sessionDir: "~/.pi/agent/sessions", defaultProjectTrust: "never",
      })
      // pi-acp does not forward ACP mcpServers, so the turn's servers reach Pi through its own mcp.json.
      assert.deepEqual(setup.mcpNames, [])
      assert.deepEqual(setup.pi.mcp, { mcpServers: { deploys: {
        url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer deploy-token" }, timeout: 900,
      } } })
      await run.bridge.close()
      await assert.rejects(access(env.PI_CODING_AGENT_DIR!), { code: "ENOENT" })
    })

    it("pi talks to Claude models through the Messages API at the gateway root", async t => {
      for (const modelId of ["anthropic/claude-opus-5-6", "bedrock/us.anthropic.claude-opus-5-6", "claude-sonnet-5-5"]) {
        const provider = (await completed(t, "pi", { modelId })).calls("session/new")[0]!.pi.models.providers.moyai
        assert.deepEqual([provider.baseUrl, provider.api], ["https://gateway.example", "anthropic-messages"], modelId)
      }
    })

    it("pi keeps the provider keys and a turn's own agent directory when one is supplied", async t => {
      const own = await mkdtemp(join(root, "own-pi-"))
      const { env, calls } = await completed(t, "pi", { env: { PI_CODING_AGENT_DIR: own } })
      assert.equal(env.PI_CODING_AGENT_DIR, own)
      assert.equal(env.OPENAI_API_KEY, GATEWAY_KEY)
      assert.equal(env.MOYAI_PI_API_KEY, undefined)
      assert.equal(env.PI_OFFLINE, undefined)
      assert.deepEqual(calls("session/new")[0]!.pi, {})
    })

    it("only pi gets a generated agent directory", async t => {
      for (const id of IDS.filter(id => id !== "pi")) {
        const { env } = await completed(t, id)
        assert.deepEqual([env.PI_CODING_AGENT_DIR, env.MOYAI_PI_API_KEY, env.PI_OFFLINE], [undefined, undefined, undefined], id)
      }
    })
  })

  describe("gateway authentication", () => {
    for (const { id, command } of LAUNCHES) {
      const claude = id === "claude-code"
      it(`${id} (${command}) ${claude ? "offers" : "does not offer"} the gateway auth capability when it initializes`, async t => {
        const { calls } = await completed(t, id, { command })
        assert.equal(calls("initialize")[0]!.gatewayAuthCapability, claude ? true : undefined)
      })
    }

    for (const command of ["claude-code-acp", "claude-agent-acp"]) {
      it(`claude-code (${command}) routes through the adapter's gateway method with the gateway root and key`, async t => {
        const { calls } = await completed(t, "claude-code", { command, env: { FAKE_AUTH_METHODS: '["gateway","api-key"]' } })
        assert.deepEqual(calls("authenticate").map(call => call.params), [{
          methodId: "gateway", _meta: { gateway: { baseUrl: "https://gateway.example", headers: { "x-api-key": GATEWAY_KEY } } },
        }])
      })
    }

    it("claude-code on the Moyai gateway gives the adapter the relay route instead of the gateway key", async t => {
      const { calls, env } = await completed(t, "claude-code", { gatewayBaseUrl: MOYAI_GATEWAY, env: { FAKE_AUTH_METHODS: '["gateway"]' } })
      assert.deepEqual(calls("authenticate").map(call => call.params), [{
        methodId: "gateway", _meta: { gateway: { baseUrl: env.ANTHROPIC_BASE_URL, headers: { "x-api-key": RELAY_KEY } } },
      }])
    })

    it("codex sets the gateway as its OpenAI provider when the adapter supports providers, instead of authenticating", async t => {
      const { calls } = await completed(t, "codex", { env: { FAKE_PROVIDERS: "1", FAKE_AUTH_METHODS: '["openai-api-key"]' } })
      assert.deepEqual(calls("providers/set").map(call => call.params), [{
        providerId: "openai", apiType: "openai", baseUrl: DIRECT_GATEWAY, headers: { Authorization: `Bearer ${GATEWAY_KEY}` },
      }])
      assert.deepEqual(calls("authenticate"), [])
    })

    it("only codex sets a provider", async t => {
      for (const id of IDS.filter(id => id !== "codex")) {
        assert.deepEqual((await completed(t, id, { env: { FAKE_PROVIDERS: "1" } })).calls("providers/set"), [], id)
      }
    })

    // With no gateway method and no providers support, a harness signs in with the first key method it is offered.
    for (const [id, methodId] of [
      ["claude-code", "openai-api-key"], ["codex", "openai-api-key"], ["hermes", "openai-api-key"], ["antigravity", "gemini-api-key"],
      ["opencode", "openai-api-key"], ["pi", "openai-api-key"], ["copilot", "openai-api-key"], ["custom", "openai-api-key"],
    ] as const) {
      it(`${id} authenticates with ${methodId} when offered Gemini and OpenAI key methods`, async t => {
        const { calls } = await completed(t, id, { env: { FAKE_AUTH_METHODS: '["gemini-api-key","openai-api-key","codex-api-key"]' } })
        assert.deepEqual(calls("authenticate").map(call => call.params), [{ methodId }])
      })
    }

    it("the api-key method carries the key in the request, and antigravity ignores it", async t => {
      for (const id of IDS) {
        const { calls } = await completed(t, id, { env: { FAKE_AUTH_METHODS: '["api-key"]' } })
        assert.deepEqual(calls("authenticate").map(call => call.params),
          id === "antigravity" ? [] : [{ methodId: "api-key", _meta: { "api-key": { apiKey: GATEWAY_KEY } } }], id)
      }
    })

    it("no harness authenticates when the adapter offers no method", async t => {
      for (const id of IDS) assert.deepEqual((await completed(t, id)).calls("authenticate"), [], id)
    })
  })

  describe("model selection", () => {
    const switches = (lines: Line[]) => lines.filter(line => line.method === "session/set_model" || line.method === "session/set_config_option")
      .map(({ method, configId, value, modelId }) => ({ method, ...(configId ? { configId, value } : { modelId }) }))
    const model = "openai/gpt-5.1"
    const setModel = [{ method: "session/set_model", modelId: model }]
    const setOption = [{ method: "session/set_config_option", configId: "model", value: model }]
    const generic = IDS.filter(id => id !== "opencode" && id !== "pi")

    for (const id of generic) {
      it(`${id} is asked for the model with session/set_model when the adapter lists no models`, async t => {
        assert.deepEqual(switches((await completed(t, id)).lines), setModel)
      })

      it(`${id} picks the model from the adapter's list when it is there and not current`, async t => {
        const options = JSON.stringify({ current: "default", values: ["default", model] })
        assert.deepEqual(switches((await completed(t, id, { env: { FAKE_MODEL_OPTIONS: options } })).lines), setOption)
      })

      it(`${id} sends no model switch when the adapter already has the model selected`, async t => {
        const options = JSON.stringify({ current: model, values: [model] })
        assert.deepEqual(switches((await completed(t, id, { env: { FAKE_MODEL_OPTIONS: options } })).lines), [])
      })
    }

    // Claude Code takes the model from its launch environment; the others are still asked to switch.
    for (const id of generic) {
      const claude = id === "claude-code"
      it(`${id} ${claude ? "sends no model switch" : "falls back to session/set_model"} when the adapter's list lacks the model`, async t => {
        const options = JSON.stringify({ current: "default", values: ["default"] })
        assert.deepEqual(switches((await completed(t, id, { env: { FAKE_MODEL_OPTIONS: options } })).lines), claude ? [] : setModel)
      })
    }

    it("claude-code selects the model by config option after gateway authentication even when the list lacks it", async t => {
      const options = JSON.stringify({ current: "default", values: ["default"] })
      const { lines } = await completed(t, "claude-code", { env: { FAKE_MODEL_OPTIONS: options, FAKE_AUTH_METHODS: '["gateway"]' } })
      assert.deepEqual(switches(lines), setOption)
    })

    for (const id of generic.filter(id => id !== "claude-code")) {
      it(`${id} still runs the turn when the adapter rejects session/set_model`, async t => {
        const { lines, calls } = await completed(t, id, { env: { FAKE_REJECT_SET_MODEL: "1" } })
        assert.deepEqual(switches(lines), setModel)
        assert.equal(calls("session/prompt").length, 1)
      })
    }

    it("hermes selects Claude models on the Moyai gateway as its custom provider and fails the turn if that is rejected", async t => {
      for (const modelId of ["anthropic/claude-fable-5", "claude-sonnet-5-5"]) {
        const options = JSON.stringify({ current: "default", values: ["default", modelId] })
        const { lines } = await completed(t, "hermes", { gatewayBaseUrl: MOYAI_GATEWAY, modelId, env: { FAKE_MODEL_OPTIONS: options } })
        assert.deepEqual(switches(lines), [{ method: "session/set_model", modelId: `custom:${modelId}` }], modelId)
      }
      const run = await launch(t, "hermes", { gatewayBaseUrl: MOYAI_GATEWAY, modelId: "anthropic/claude-fable-5", env: { FAKE_REJECT_SET_MODEL: "1" } })
      await assert.rejects(run.done)
      assert.ok(!(await run.lines()).some(line => line.method === "session/prompt"))
    })

    it("hermes selects other models, and Claude models on another gateway, by their plain id", async t => {
      assert.deepEqual(switches((await completed(t, "hermes", { gatewayBaseUrl: MOYAI_GATEWAY })).lines), setModel)
      assert.deepEqual(switches((await completed(t, "hermes", { modelId: "anthropic/claude-fable-5" })).lines),
        [{ method: "session/set_model", modelId: "anthropic/claude-fable-5" }])
    })

    it("no other harness rewrites a Claude model id on the Moyai gateway", async t => {
      for (const id of generic.filter(id => id !== "hermes")) {
        const { lines } = await completed(t, id, { gatewayBaseUrl: MOYAI_GATEWAY, modelId: "anthropic/claude-fable-5" })
        assert.deepEqual(switches(lines), [{ method: "session/set_model", modelId: "anthropic/claude-fable-5" }], id)
      }
    })

    it("opencode needs no model switch once it reports the gateway provider's model", async t => {
      assert.deepEqual(switches((await completed(t, "opencode")).lines), [])
    })

    it("opencode is switched to the provider-qualified id when it reports a different model", async t => {
      const options = JSON.stringify({ current: model, values: [model] })
      assert.deepEqual(switches((await completed(t, "opencode", { env: { FAKE_MODEL_OPTIONS: options } })).lines),
        [{ method: "session/set_config_option", configId: "model", value: `moyai/${model}` }])
    })

    it("opencode with a turn's own config is switched like any other harness", async t => {
      const env = { OPENCODE_CONFIG_CONTENT: "{}" }
      assert.deepEqual(switches((await completed(t, "opencode", { env })).lines), setModel)
      const listed = JSON.stringify({ current: "default", values: ["default", model] })
      assert.deepEqual(switches((await completed(t, "opencode", { env: { ...env, FAKE_MODEL_OPTIONS: listed } })).lines), setOption)
      const current = JSON.stringify({ current: model, values: [model] })
      assert.deepEqual(switches((await completed(t, "opencode", { env: { ...env, FAKE_MODEL_OPTIONS: current } })).lines), [])
    })

    it("pi needs no model switch once it reports the gateway provider's model", async t => {
      assert.deepEqual(switches((await completed(t, "pi")).lines), [])
    })
  })

  describe("permission mode", () => {
    it("claude-code (claude-code-acp) runs in bypassPermissions by default and in default mode when the turn must ask", async t => {
      assert.deepEqual((await completed(t, "claude-code")).calls("session/set_mode").map(call => call.modeId), ["bypassPermissions"])
      assert.deepEqual((await completed(t, "claude-code", { permissionMode: "yolo" })).calls("session/set_mode").map(call => call.modeId), ["bypassPermissions"])
      assert.deepEqual((await completed(t, "claude-code", { permissionMode: "ask" })).calls("session/set_mode").map(call => call.modeId), ["default"])
    })

    for (const { id, command } of LAUNCHES.filter(launch => launch.command !== "claude-code-acp")) {
      it(`${id} (${command}) is not sent a permission mode`, async t => {
        for (const permissionMode of ["yolo", "ask"] as const) {
          assert.deepEqual((await completed(t, id, { command, permissionMode })).calls("session/set_mode"), [], permissionMode)
        }
      })
    }
  })
})
