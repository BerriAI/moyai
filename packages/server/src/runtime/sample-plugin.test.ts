import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { HookRunner } from "@moyai/core"
import { MemoryStore } from "../db/store.js"
import { makePluginRepo, makeTempDir, removeTempDirs } from "./moyai-plugin-repo.fixture.js"
import { PluginHost, type PluginHostOptions } from "./plugin-host.js"

const sampleDir = fileURLToPath(new URL("../../../../examples/plugin-audit/", import.meta.url))
const sampleFiles = Object.fromEntries(
  ["moyai-plugin.yaml", "index.mjs", "bash-policy.mjs"].map(name => [name, readFileSync(join(sampleDir, name), "utf8")]),
)

const hosts: PluginHost[] = []

// The host keeps its checkouts until it is closed, so a failed assertion must not skip this.
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.close()))
  removeTempDirs()
  delete process.env.MOYAI_AUDIT_LOG
})

// Installs examples/plugin-audit from a Git URL and loads it, as the server does at start.
async function loadSample(options: PluginHostOptions = {}) {
  const repo = makePluginRepo(sampleFiles)
  const store = new MemoryStore()
  const logs: string[] = []
  const host = new PluginHost(store, { allowSource: () => true, log: message => logs.push(message), ...options })
  hosts.push(host)
  const installed = await host.install({ repoUrl: repo.url }, "admin-1")
  const reports = await host.loadAll()
  return { installed, reports, logs }
}

describe("the sample audit plugin", () => {
  it("installs from a Git URL with the server's own SDK version", async () => {
    const { installed } = await loadSample()
    assert.equal(installed.id, "audit")
    assert.equal(installed.sdk, "^2.0.0")
  })

  it("is skipped and reported while the plugin API has no hook calls", async () => {
    const { reports, logs } = await loadSample()
    assert.equal(reports.length, 1)
    assert.equal(reports[0]!.status, "failed")
    assert.match(reports[0]!.error!, /needs moyai\.before and moyai\.after/)
    assert.match(logs.join("\n"), /Moyai plugin 'audit' was skipped/)
  })

  it("blocks a risky bash command and writes an audit row once it is given the hook runner", async () => {
    const auditLog = join(makeTempDir("moyai-sample-audit-"), "audit.jsonl")
    process.env.MOYAI_AUDIT_LOG = auditLog
    const failures: unknown[] = []
    const hooks = new HookRunner({ onAfterError: failure => failures.push(failure) })
    // The server does not pass its hook runner to plugins yet. This is the one line that stands in for that.
    const { reports, logs } = await loadSample({ apiFor: () => ({ api: hooks }) })
    assert.deepEqual(reports.map(report => report.status), ["loaded"])
    assert.deepEqual(logs, [])

    const blocked = await hooks.runBefore("tool", { tool: "Bash", input: { command: "rm -rf /" } })
    assert.equal(blocked.blocked, true)
    const allowed = await hooks.runBefore("tool", { tool: "Bash", input: { command: "ls -la" } })
    assert.equal(allowed.blocked, false)

    const turn = { sessionId: "sess-1", runId: "run-1", source: "web", prompt: "tidy up", result: { status: "completed", text: "done" } }
    await hooks.runAfter("turn", turn)
    const rows = readFileSync(auditLog, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, unknown>)
    assert.equal(rows.length, 1)
    assert.deepEqual({ ...rows[0], at: undefined }, { at: undefined, sessionId: "sess-1", runId: "run-1", source: "web", status: "completed" })
    assert.deepEqual(failures, [])
  })
})
