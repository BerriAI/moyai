import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"

const launcher = process.env.MOYAI_LAUNCHER || "scripts/local/index.mjs"
const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

async function provider(t) {
  const messages = []
  const server = createServer(async (request, response) => {
    let raw = ""
    for await (const chunk of request) raw += chunk
    const body = raw ? JSON.parse(raw) : {}
    if (request.method === "GET") return response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ data: [{ id: "claude-selected" }] }))
    if (request.url.includes("count_tokens")) return response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}')
    messages.push({ model: body.model, key: request.headers["x-api-key"] ?? request.headers.authorization?.replace(/^Bearer /, "") })
    if (!body.stream) return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: "msg_check", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "pong" }],
      stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    }))
    response.writeHead(200, { "content-type": "text/event-stream" }).end([
      event("message_start", { message: { id: "msg_test", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }),
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "pong" } }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
      event("message_stop", {}),
    ].join(""))
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  return { url: `http://127.0.0.1:${server.address().port}`, messages }
}

// Changing HOME does not isolate macOS Keychain: native Claude can still invoke
// Security.framework and display an OS dialog. Keep this real-binary test on
// Linux; macOS uses the fake ACP and pinned vendor pure-function regressions.
test("local Claude gateway selection overrides an existing endpoint and model without changing its configuration", {
  timeout: 180_000,
  skip: process.platform !== "linux" ? "Real Claude credential-store integration runs only on Linux." : false,
}, async t => {
  const original = await provider(t), selected = await provider(t)
  const home = mkdtempSync(join(tmpdir(), "moyai-claude-routing-"))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const userHome = join(home, "user"), config = join(userHome, ".claude"), bin = join(home, "user-bin")
  mkdirSync(config, { recursive: true })
  mkdirSync(bin)
  const nativeSettings = { model: "claude-existing", env: {
    ANTHROPIC_BASE_URL: original.url, ANTHROPIC_API_KEY: "existing-test-key", ANTHROPIC_MODEL: "claude-existing",
  } }
  const configFile = join(config, "settings.json")
  writeFileSync(configFile, JSON.stringify(nativeSettings))
  // Use the pinned adapter's real native binary, with an entirely isolated HOME.
  const adapterPackage = pathToFileURL(createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/package.json"))
  const { claudeCliPath } = await import(new URL("./dist/claude-cli.js", adapterPackage))
  symlinkSync(await claudeCliPath(), join(bin, "claude"))

  async function run(source, expectedModel) {
    const moyaiHome = join(home, source)
    mkdirSync(moyaiHome)
    writeFileSync(join(moyaiHome, "settings.json"), JSON.stringify({ interface: "cli", defaultHarness: "claude-code",
      harnesses: { "claude-code": { source } }, ...(source === "gateway" ? { gateway: { signIn: "key", baseUrl: selected.url, apiKey: "selected-test-key" } } : {}) }))
    const probe = createServer().listen(0, "127.0.0.1")
    await once(probe, "listening")
    const port = probe.address().port
    await new Promise(resolve => probe.close(resolve))
    const child = spawn(process.execPath, [launcher, "-p", "Reply pong", "--harness", "claude-code", "--model", expectedModel], {
      env: { PATH: bin + delimiter + process.env.PATH, HOME: userHome, CLAUDE_CONFIG_DIR: config,
        MOYAI_HOME: moyaiHome, PORT: String(port), MOYAI_COMPUTER_ENABLED: "false",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    })
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "exit") }
    })
    let stdout = "", stderr = ""
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    const [code] = await once(child, "exit")
    assert.equal(code, 0, stdout + stderr)
    assert.match(stdout, /pong/)
    assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), nativeSettings)
  }

  await run("gateway", "claude-selected")
  assert.ok(selected.messages.length, "the selected gateway must receive the model call")
  assert.ok(selected.messages.every(({ model, key }) => model === "claude-selected" && key === "selected-test-key"), JSON.stringify(selected.messages))
  assert.equal(original.messages.length, 0, "the old endpoint must not receive the gateway-backed turn")
  const selectedCount = selected.messages.length
  await run("existing", "native-default")
  assert.ok(original.messages.length, "existing mode must preserve the native endpoint")
  assert.ok(original.messages.every(({ model, key }) => model === "claude-existing" && key === "existing-test-key"), JSON.stringify(original.messages))
  assert.equal(selected.messages.length, selectedCount, "existing mode must not call Moyai's saved gateway")
})
