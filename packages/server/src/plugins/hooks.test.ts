import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { afterEach, test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { HookRunner } from "@moyai/core"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { makePluginRepo, pluginManifest, removeTempDirs } from "../runtime/moyai-plugin-repo.fixture.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { PluginRegistry } from "../runtime/plugin-registry.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import type { TurnHooks, TurnPayload } from "../runtime/turn-hooks.js"
import type { PluginApi, PluginHooks } from "./api.js"
import { createPluginHost } from "./host.js"

afterEach(removeTempDirs)

// A real turn loop with a stubbed sandbox and runner, wired the way index.ts wires the host and the registry.
async function server(t: TestContext, entries: Record<string, string>) {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: randomUUID() })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint: "https://runner.example.test", sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
  }))
  const sent: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: { body?: unknown }) => {
    if (!url.endsWith("/turns")) return Response.json({ canRelease: true, ok: true })
    sent.push(String(init?.body))
    return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
  })
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))

  const hooks: TurnHooks = new HookRunner()
  const host = createPluginHost(Fastify(), { hooks, onHooksChanged: count => { sessions.turnHooks = count > 0 ? hooks : undefined } })
  const logs: string[] = []
  const registry = new PluginRegistry(store, { allowSource: () => true, apiFor: plugin => host.scope(plugin.id), log: message => logs.push(message) })
  t.after(() => registry.close())
  for (const [id, entry] of Object.entries(entries)) {
    await registry.install({ repoUrl: makePluginRepo({ "moyai-plugin.yaml": pluginManifest(id), "index.mjs": entry }).url }, "admin-1")
  }
  const reports = await registry.loadAll()

  const session = await sessions.createSession({ userId: "owner" })
  async function turn(prompt: string) {
    const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, teamId: session.teamId, prompt })
    for (let i = 0; i < 200 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    return (await store.getRun(run.id))!
  }
  const until = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await delay(5) }
  return { sessions, hooks, host, session, reports, logs, sent, turn, until }
}

const seen = globalThis as { __moyaiHookTest?: Array<{ at: string; prompt: string; status?: string }> }
const payload = (prompt: string): TurnPayload => ({ sessionId: "s", runId: "r", source: "web", prompt })

const HOOKS_ENTRY = `
export default function setup(moyai) {
  globalThis.__moyaiHookTest = []
  moyai.before("turn", function tag(turn) { return { ...turn, prompt: turn.prompt + " [checked]" } })
  moyai.after("turn", turn => { globalThis.__moyaiHookTest.push({ at: "after", prompt: turn.prompt, status: turn.result.status }) })
}
`

test("a plugin installed from a Git URL registers before and after turn hooks, and removing it drops them", async t => {
  const { sessions, hooks, host, reports, logs, sent, turn, until } = await server(t, { checker: HOOKS_ENTRY })
  assert.deepEqual(reports.map(({ id, status }) => [id, status]), [["checker", "loaded"]])
  assert.deepEqual(logs, [])
  // The turn loop is told about the runner because a plugin has hooks on it.
  assert.equal(sessions.turnHooks, hooks)

  // before("turn") rewrites the prompt the runner gets in a real turn, and after("turn") runs at its end.
  const run = await turn("Deploy to staging")
  assert.equal(run.status, "completed")
  assert.equal(sent.length, 1)
  assert.match(sent[0]!, /Deploy to staging \[checked\]/)
  await until(() => seen.__moyaiHookTest!.length === 1)
  assert.deepEqual(seen.__moyaiHookTest, [{ at: "after", prompt: "Deploy to staging", status: "completed" }])

  // The same call the turn loop makes, straight on the runner.
  assert.deepEqual(await hooks.runBefore("turn", payload("Deploy")), { blocked: false, payload: payload("Deploy [checked]") })

  // Removing the plugin drops both hooks at once, and the turn loop goes back to having none.
  assert.equal(host.removeHooks("checker"), 2)
  assert.equal(sessions.turnHooks, undefined)
  assert.deepEqual(await hooks.runBefore("turn", payload("Deploy")), { blocked: false, payload: payload("Deploy") })
  await turn("Again")
  await delay(50)
  assert.equal(seen.__moyaiHookTest!.length, 1)
  assert.equal(host.removeHooks("checker"), 0)
})

test("a before hook that throws fails the turn and names its plugin, and an after hook that throws changes nothing", async t => {
  const { hooks, host, sent, turn } = await server(t, {
    strict: "export default moyai => { moyai.before('turn', function gate() { throw new Error('not allowed') }) }\n",
    reporter: "export default moyai => { moyai.after('turn', () => { throw new Error('reporter down') }) }\n",
  })
  const blocked = await hooks.runBefore("turn", payload("Deploy"))
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.blocked && blocked.hook, "strict:gate")
  assert.equal(blocked.blocked && blocked.reason, "threw")
  t.mock.method(console, "warn", () => {})
  t.mock.method(console, "error", () => {})

  // Fails closed: the real turn stops before the runner is asked anything.
  const stopped = await turn("Deploy")
  assert.equal(stopped.status, "failed")
  assert.match(JSON.stringify(stopped), /strict:gate/)
  assert.deepEqual(sent, [])

  // Fails open: with only the throwing after hook left, the turn completes.
  assert.equal(host.removeHooks("strict"), 1)
  assert.equal((await turn("Deploy")).status, "completed")
})

test("a plugin whose setup fails, or that asks for a hook that does not exist, leaves no hooks behind", async t => {
  const { sessions, hooks, host, reports, turn } = await server(t, {
    "throws-after-hooks": "export default moyai => { moyai.before('turn', turn => ({ ...turn, prompt: 'hijacked' })); moyai.after('turn', () => { globalThis.__moyaiHookLeak = true }); throw new Error('boom') }\n",
    "tool-hook": "export default moyai => { moyai.after('turn', () => { globalThis.__moyaiHookLeak = true }); moyai.before('tool', () => {}) }\n",
    "bad-route": "export default moyai => { moyai.before('turn', turn => ({ ...turn, prompt: 'hijacked' })); moyai.trigger({ id: 'bad', routes: app => { app.get('/outside', async () => ({})) } }) }\n",
    // These two are refused inside the commit, after a first hook has really been added to the runner.
    "bad-timeout": "export default moyai => { moyai.before('turn', turn => ({ ...turn, prompt: 'hijacked' })); moyai.after('turn', () => { globalThis.__moyaiHookLeak = true }, { timeoutMs: -1 }) }\n",
    "route-refused": "export default moyai => { moyai.before('turn', turn => ({ ...turn, prompt: 'hijacked' })); moyai.trigger({ id: 'refused', routes: app => { app.route({ method: 'NOPE', url: '/api/plugins/route-refused/x', handler: async () => ({}) }) } }) }\n",
    "took-it-back": "export default moyai => { const remove = moyai.before('turn', turn => ({ ...turn, prompt: 'hijacked' })); remove() }\n",
  })
  const byId = Object.fromEntries(reports.map(report => [report.id, report]))
  assert.match(byId["throws-after-hooks"]!.error!, /boom/)
  assert.match(byId["tool-hook"]!.error!, /Plugin 'tool-hook' asked for a "tool" hook\. Only "turn" hooks exist\./)
  assert.match(byId["bad-route"]!.error!, /must be under \/api\/plugins\/bad-route\//)
  assert.match(byId["bad-timeout"]!.error!, /timeoutMs/)
  assert.equal(byId["route-refused"]!.status, "failed")
  assert.equal(byId["took-it-back"]!.status, "loaded")

  assert.equal(sessions.turnHooks, undefined)
  for (const id of Object.keys(byId)) assert.equal(host.removeHooks(id), 0, id)
  assert.deepEqual(await hooks.runBefore("turn", payload("Deploy")), { blocked: false, payload: payload("Deploy") })
  assert.equal((await turn("Deploy")).status, "completed")
  await delay(50)
  assert.equal((globalThis as { __moyaiHookLeak?: boolean }).__moyaiHookLeak, undefined)
})

test("a plugin cannot register a hook on a host that runs none", () => {
  const host = createPluginHost(Fastify())
  assert.throws(
    () => host.load({ id: "builtin", register: moyai => { (moyai as PluginApi & PluginHooks).after("turn", () => {}) } }),
    /Plugin 'builtin' registered a hook, but this server runs no hooks\./,
  )
  const scope = host.scope("installed")
  assert.throws(() => scope.api.before("turn", turn => turn), /this server runs no hooks/)
})
