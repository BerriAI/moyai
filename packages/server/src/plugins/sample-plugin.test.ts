import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { HookRunner } from "@moyai/core"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { makePluginRepo, makeTempDir, removeTempDirs } from "../runtime/moyai-plugin-repo.fixture.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { PluginRegistry } from "../runtime/plugin-registry.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import type { TurnHooks } from "../runtime/turn-hooks.js"
import { createPluginHost } from "./host.js"

const sampleDir = fileURLToPath(new URL("../../../../examples/plugin-audit/", import.meta.url))
const sampleFiles = Object.fromEntries(
  ["moyai-plugin.yaml", "index.mjs", "bash-policy.mjs"].map(name => [name, readFileSync(join(sampleDir, name), "utf8")]),
)

afterEach(() => {
  removeTempDirs()
  delete process.env.MOYAI_AUDIT_LOG
})

// examples/plugin-audit, installed from a Git URL and run by a real turn loop with a stubbed sandbox and runner,
// wired the way index.ts wires the plugin host and the registry.
test("the sample audit plugin loads from a Git URL and writes an audit row for a real turn", async t => {
  const auditLog = join(makeTempDir("moyai-sample-audit-"), "audit.jsonl")
  process.env.MOYAI_AUDIT_LOG = auditLog
  const warnings: string[] = []
  t.mock.method(console, "warn", (message: unknown) => warnings.push(String(message)))
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: randomUUID() })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint: "https://runner.example.test", sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
  }))
  t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/turns")
    ? new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
    : Response.json({ canRelease: true, ok: true }))
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))
  const hooks: TurnHooks = new HookRunner()
  const host = createPluginHost(Fastify(), { hooks, onHooksChanged: count => { sessions.turnHooks = count > 0 ? hooks : undefined } })
  const logs: string[] = []
  const registry = new PluginRegistry(store, { allowSource: () => true, apiFor: plugin => host.scope(plugin.id), log: message => logs.push(message) })
  t.after(() => registry.close())

  const installed = await registry.install({ repoUrl: makePluginRepo(sampleFiles).url }, "admin-1")
  assert.equal(installed.id, "audit")
  assert.deepEqual((await registry.loadAll()).map(report => report.status), ["loaded"])
  assert.deepEqual(logs, [])
  // The server has no "tool" hooks yet (#2130), so the plugin says its bash policy is off. This flips when they land.
  const ours = warnings.filter(message => String(message).includes("[moyai-plugin-audit]"))
  assert.equal(ours.length, 1)
  assert.match(ours[0]!, /bash policy is NOT active/)

  const session = await sessions.createSession({ userId: "owner" })
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, teamId: session.teamId, prompt: "tidy up" })
  const rows = (): Array<Record<string, unknown>> => {
    try {
      return readFileSync(auditLog, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, unknown>)
    } catch {
      return []
    }
  }
  for (let i = 0; i < 400 && rows().length === 0; i++) await delay(5)
  assert.equal(rows().length, 1)
  const { at, ...row } = rows()[0]!
  assert.deepEqual(row, { sessionId: session.id, runId: run.id, source: "system", status: "completed" })
  assert.ok(!Number.isNaN(Date.parse(String(at))))
})
