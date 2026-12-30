import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"

const launcher = process.env.MOYAI_LAUNCHER || "scripts/local/index.mjs"

async function start(t, settings, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), "moyai-connections-"))
  let child
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "exit") }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const commands = join(home, "user-bin")
  mkdirSync(commands)
  // Detection only: these tests never run a paid model or inspect real account files.
  writeFileSync(join(commands, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o700 })
  writeFileSync(join(home, "settings.json"), JSON.stringify(settings))
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const env = { PATH: commands + delimiter + process.env.PATH, HOME: process.env.HOME,
    MOYAI_HOME: home, PORT: String(port), MOYAI_COMPUTER_ENABLED: "false", ...extra }
  if (extra.FORCE_TEST_TTY) {
    const preload = join(home, "tty.cjs")
    writeFileSync(preload, `Object.assign(process.stdin, {isTTY:true,setRawMode(){return this}});Object.assign(process.stdout,{isTTY:true,columns:100,rows:36});\n`)
    env.NODE_OPTIONS = "--require=" + preload
  }
  child = spawn(process.execPath, [launcher], { env, stdio: ["pipe", "pipe", "pipe"] })
  let output = "", error = ""
  child.stdout.on("data", chunk => { output += String(chunk) })
  child.stderr.on("data", chunk => { error += String(chunk) })
  const until = async pattern => {
    for (let tries = 0; tries < 1200; tries++) {
      if (pattern.test(output)) return
      assert.equal(child.exitCode, null, error || output)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail(`Did not see ${pattern}: ${output}\n${error}`)
  }
  return { child, origin: `http://127.0.0.1:${port}`, until }
}

test("local launcher supports an existing agent with no gateway or API key", { timeout: 60_000 }, async t => {
  const { origin, until } = await start(t, { interface: "browser", harnesses: { codex: { source: "existing" } }, defaultHarness: "codex" })
  await until(/Open http:/)
  const models = await (await fetch(origin + "/api/models")).json()
  assert.deepEqual(models.models.map(model => model.id), ["native-default"])
  const harnesses = await (await fetch(origin + "/api/harnesses")).json()
  assert.deepEqual(harnesses.harnesses.map(harness => harness.id), ["codex"])
  assert.deepEqual(harnesses.defaults, { harnessId: "codex", modelId: "native-default" })
})

test("local launcher combines an existing agent and a fresh gateway agent", { timeout: 60_000 }, async t => {
  const gateway = createServer((request, response) => response.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ data: request.url.endsWith("/models") ? [{ id: "gateway-model" }] : [] }))).listen(0, "127.0.0.1")
  await once(gateway, "listening")
  t.after(() => new Promise(resolve => gateway.close(resolve)))
  const { origin, until } = await start(t, { interface: "browser", harnesses: { codex: { source: "existing" }, "claude-code": { source: "gateway" } },
    defaultHarness: "codex", gateway: { signIn: "key", baseUrl: `http://127.0.0.1:${gateway.address().port}`, apiKey: "test-key" } })
  await until(/Open http:/)
  const { models } = await (await fetch(origin + "/api/models")).json()
  assert.deepEqual(models.find(model => model.id === "native-default").harnessIds, ["codex"])
  assert.ok(models.find(model => model.id === "gateway-model").harnessIds.includes("claude-code"))
  assert.equal(models.find(model => model.id === "gateway-model").harnessIds.includes("codex"), false)
  const { harnesses } = await (await fetch(origin + "/api/harnesses")).json()
  assert.deepEqual(harnesses.map(harness => harness.id).sort(), ["claude-code", "codex"])
})

test("interactive launches open the CLI even when an older setup saved browser mode", { timeout: 60_000 }, async t => {
  const { child, until } = await start(t, { interface: "browser", harnesses: { codex: { source: "existing" } }, defaultHarness: "codex" }, { FORCE_TEST_TTY: "1" })
  await until(/What would you like to build\?/)
  child.stdin.write("/help\r")
  await until(/\/ui/)
  child.stdin.write("/quit\r")
  const [code] = await once(child, "exit")
  assert.equal(code, 0)
})
