import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { Server } from "node:net"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { ComputerLease } from "../scripts/local/computer-lease.mjs"
import { LocalSandboxes } from "../scripts/local/sandboxes.mjs"
import { DEFAULT_HARNESSES } from "../packages/shared/dist/index.js"

function launcher(t, script) {
  const home = mkdtempSync(join(tmpdir(), "moyai-runner-port-"))
  let runner = fileURLToPath(new URL("../packages/runner/dist/index.js", import.meta.url))
  if (script) writeFileSync(runner = join(home, "runner.mjs"), script)
  const sandboxes = new LocalSandboxes(runner, home)
  t.after(async () => {
    await sandboxes.close()
    // A stopping runner may still be writing its compile cache.
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  return { sandboxes, home }
}

test("another server that takes every port the launcher lets go is never used as a runner", { timeout: 60_000 }, async t => {
  const { sandboxes, home } = launcher(t)
  const close = Server.prototype.close
  const strangers = []
  t.after(() => strangers.forEach(stranger => close.call(stranger)))
  t.mock.method(Server.prototype, "close", function (callback) {
    const { port } = this.address()
    return close.call(this, () => strangers.push(createServer((_, res) => res.end("{}")).listen(port, "127.0.0.1", callback)))
  })
  const ids = ["one", "two", "three", "four"]
  const started = await Promise.all(ids.map(id => sandboxes.allocate(id)))
  assert.equal(new Set(started.map(({ endpoint }) => endpoint)).size, ids.length)
  for (const [index, { endpoint, headers }] of started.entries()) {
    const health = await (await fetch(`${endpoint}/health`, { headers })).json()
    assert.equal(health.role, "moyai-runner")
    assert.equal(health.workspaceDir, join(home, "sessions", ids[index]))
  }
})

test("an agent does not inherit the port 0 its runner was started on", { timeout: 30_000 }, async t => {
  const { sandboxes, home } = launcher(t)
  // Stands in for the agent and records the port an app it started would use.
  const seen = join(home, "seen")
  writeFileSync(join(home, "moyai-custom-acp"), `#!/bin/sh\necho "\${PORT-unset}" > "${seen}"\n`, { mode: 0o700 })
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = home + delimiter + path
  const { endpoint, headers } = await sandboxes.allocate("one")
  const turn = await fetch(`${endpoint}/turns`, {
    method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: "one", runId: "run", writerEpoch: 1, prompt: "hello", modelId: "model", gatewayBaseUrl: "http://127.0.0.1:1/v1", gatewayApiKey: "key",
      harness: DEFAULT_HARNESSES.find(({ id }) => id === "custom"),
      attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": "one", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
    }),
  })
  assert.equal(turn.status, 200, await turn.text())
  assert.equal(readFileSync(seen, "utf8"), "unset\n")
})

test("a runner that exits before it reports its port fails the start and can be started again", { timeout: 10_000 }, async t => {
  const { sandboxes } = launcher(t, "process.exit(3)")
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(sandboxes.connect("local-one.1"), { message: "Sandbox runner exited (3)" })
    assert.equal(sandboxes.status().boundActive, 0)
  }
})

test("a runner that never reports its port is killed after 30 seconds", { timeout: 10_000 }, async t => {
  const attach = t.mock.method(ComputerLease.prototype, "attach")
  const { sandboxes } = launcher(t, `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)`)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const failed = assert.rejects(sandboxes.allocate("one"), { message: "Sandbox runner did not start within 30 seconds" })
  const exit = once(attach.mock.calls[0].arguments[0], "exit")
  t.mock.timers.tick(30_000)
  await failed
  assert.deepEqual(await exit, [null, "SIGKILL"])
  assert.equal(sandboxes.status().boundActive, 0)
})
