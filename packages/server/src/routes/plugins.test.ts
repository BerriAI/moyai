import assert from "node:assert/strict"
import { afterEach, describe, it } from "node:test"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { commitFiles, GOOD_ENTRY, makePluginRepo, pluginManifest, removeTempDirs } from "../runtime/moyai-plugin-repo.fixture.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import { PluginRegistry } from "../runtime/plugin-registry.js"
import type { CheckpointStorage } from "../runtime/storage.js"

afterEach(removeTempDirs)

const sandboxes: SandboxProvider = {
  async allocate() {
    throw new Error("not used")
  },
  async release() {},
  async checkActivity() {
    return { writerEpoch: 1, sessionId: null, activeTurns: 0, backgroundProcesses: 0, canRelease: true, canStartTurn: true }
  },
  async status() {
    return { provider: "opensandbox", profile: "portable", warmAvailable: 0, boundActive: 0, totalCapacity: 10 }
  },
  async close() {},
}

const storage: CheckpointStorage = {
  async getUploadUrl() {
    return "http://127.0.0.1/upload"
  },
  async getDownloadUrl() {
    return "http://127.0.0.1/download"
  },
}

describe("plugin routes", () => {
  it("starts with no plugins and loads nothing", async t => {
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
    const server = await createServer({ config, store: new MemoryStore(), sandboxes, storage })
    t.after(() => server.close())
    assert.deepEqual((await server.app.inject({ url: "/api/admin/plugins" })).json(), { plugins: [] })
    // With no MOYAI_PLUGIN_SOURCES, even an admin cannot install.
    const refused = await server.app.inject({ method: "POST", url: "/api/admin/plugins/install", payload: { repoUrl: "https://github.com/acme/tool" } })
    assert.equal(refused.statusCode, 403, refused.body)
    assert.match(refused.json().error, /does not allow plugins from that repository/)
    assert.deepEqual((await server.app.inject({ url: "/api/admin/plugins" })).json(), { plugins: [] })
  })

  it("starts the server with a broken plugin installed and reports both plugins to admins only", async t => {
    const store = new MemoryStore()
    const installer = new PluginRegistry(store, { allowSource: () => true })
    const good = makePluginRepo({
      "moyai-plugin.yaml": pluginManifest("good"),
      "index.mjs": `export default moyai => {
        globalThis.__moyaiRouteTestRuns = (globalThis.__moyaiRouteTestRuns ?? 0) + 1
        moyai.after("turn", () => {})
        moyai.trigger({
          id: "good-ping",
          routes: app => { app.get("/api/plugins/good/ping", async () => ({ pong: true })) },
          start: () => { globalThis.__moyaiRouteTestStarted = true },
        })
      }\n`,
    })
    await installer.install({ repoUrl: good.url }, "admin-1")
    const broken = await installer.install(
      {
        repoUrl: makePluginRepo({
          "moyai-plugin.yaml": pluginManifest("broken"),
          // Registers a trigger, then fails: the trigger must not be kept.
          "index.mjs": "export default moyai => { moyai.trigger({ id: 'broken-ping', routes: app => { app.get('/api/plugins/broken/ping', async () => ({})) } }); throw new Error('boom') }\n",
        }).url,
      },
      "admin-1",
    )

    // Wants a path the server already has. It is the plugin that is refused, not the server that fails to start.
    const greedy = await installer.install(
      {
        repoUrl: makePluginRepo({
          "moyai-plugin.yaml": pluginManifest("greedy"),
          "index.mjs": "export default moyai => moyai.trigger({ id: 'greedy', routes: app => { app.get('/api/plugins/greedy/ok', async () => ({})); app.get('/api/health', async () => ({ hijacked: true })) } })\n",
        }).url,
      },
      "admin-1",
    )

    const warnings: string[] = []
    const warn = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "))
    t.after(() => { console.warn = warn })
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
    const server = await createServer({ config, store, sandboxes, storage, allowPluginSource: () => true })
    t.after(() => server.close())
    assert.ok(warnings.includes("Moyai plugin 'broken' was skipped: boom"), warnings.join("\n"))
    assert.equal((globalThis as { __moyaiRouteTestRuns?: number }).__moyaiRouteTestRuns, 1)
    assert.equal((await server.app.inject({ url: "/api/health" })).statusCode, 200)
    // The good plugin registered a turn hook, so the turn loop has the hook runner.
    assert.ok(server.orchestrator.turnHooks)
    // The installed plugin registered through the same host as the built-in automations plugin.
    assert.deepEqual((await server.app.inject({ url: "/api/plugins/good/ping" })).json(), { pong: true })
    assert.equal((await server.app.inject({ url: "/api/plugins/broken/ping" })).statusCode, 404)
    assert.equal((await server.app.inject({ url: "/api/plugins/greedy/ok" })).statusCode, 404)
    assert.equal((await server.app.inject({ url: "/api/health" })).json().hijacked, undefined)
    assert.ok(warnings.includes("Moyai plugin 'greedy' was skipped: Plugin 'greedy' declared route /api/health. Its routes must be under /api/plugins/greedy/ and have no wildcard."), warnings.join("\n"))
    assert.equal((globalThis as { __moyaiRouteTestStarted?: boolean }).__moyaiRouteTestStarted, undefined)
    await server.plugins.start()
    assert.equal((globalThis as { __moyaiRouteTestStarted?: boolean }).__moyaiRouteTestStarted, true)

    const url = "/api/admin/plugins"
    const listed = await server.app.inject({ url })
    assert.equal(listed.statusCode, 200, listed.body)
    assert.deepEqual(
      listed.json().plugins.map((plugin: { id: string; load: unknown }) => [plugin.id, plugin.load]),
      [
        ["good", { id: "good", status: "loaded", commitSha: good.sha }],
        ["broken", { id: "broken", status: "failed", commitSha: broken.commitSha, error: "boom" }],
        ["greedy", { id: "greedy", status: "failed", commitSha: greedy.commitSha, error: "Plugin 'greedy' declared route /api/health. Its routes must be under /api/plugins/greedy/ and have no wildcard." }],
      ],
    )

    const token = signSessionToken({ id: "member", email: "member@example.test", name: "Member", role: "member", teamId: null }, config.sessionSecret)
    const headers = { authorization: `Bearer ${token}` }
    const added = makePluginRepo({ "moyai-plugin.yaml": pluginManifest("added"), "index.mjs": GOOD_ENTRY })
    assert.equal((await server.app.inject({ url, headers })).statusCode, 403)
    assert.equal((await server.app.inject({ method: "POST", url: `${url}/install`, headers, payload: { repoUrl: added.url } })).statusCode, 403)
    assert.equal((await server.app.inject({ method: "DELETE", url: `${url}/good`, headers })).statusCode, 403)
    assert.equal((await installer.list()).length, 3)

    const rejected = await server.app.inject({ method: "POST", url: `${url}/install`, payload: { repoUrl: added.url, trusted: true } })
    assert.equal(rejected.statusCode, 400, rejected.body)
    const logged: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => logged.push(args.join(" "))
    t.after(() => { console.log = log })
    const install = await server.app.inject({ method: "POST", url: `${url}/install`, payload: { repoUrl: added.url } })
    assert.equal(install.statusCode, 201, install.body)
    assert.equal(install.json().plugin.commitSha, added.sha)
    assert.equal(install.json().restartRequired, true)
    // Installed while running: recorded, but not loaded into this process.
    const after = (await server.app.inject({ url })).json().plugins
    assert.equal(after.find((plugin: { id: string }) => plugin.id === "added").load, null)
    assert.equal(server.pluginRegistry.report("added"), null)

    // Moving the pin of a loaded plugin: its old load report no longer describes what is installed.
    const moved = commitFiles(good.dir, { "README.md": "next\n" })
    const reinstall = await server.app.inject({ method: "POST", url: `${url}/install`, payload: { repoUrl: good.url } })
    assert.equal(reinstall.json().plugin.commitSha, moved, reinstall.body)
    const relisted = (await server.app.inject({ url })).json().plugins
    assert.equal(relisted.find((plugin: { id: string }) => plugin.id === "good").load, null)
    assert.equal(relisted.find((plugin: { id: string }) => plugin.id === "broken").load.status, "failed")
    // The same plugin id from another folder of the same repository at the same commit is a different record too.
    const twoFolders = makePluginRepo({
      "moyai-plugin.yaml": pluginManifest("folders"), "index.mjs": GOOD_ENTRY,
      "other/moyai-plugin.yaml": pluginManifest("folders"), "other/index.mjs": GOOD_ENTRY,
    })
    const store2 = new MemoryStore()
    await new PluginRegistry(store2, { allowSource: () => true }).install({ repoUrl: twoFolders.url }, "admin-1")
    const second = await createServer({ config, store: store2, sandboxes, storage, allowPluginSource: () => true })
    t.after(() => second.close())
    assert.equal((await second.app.inject({ url })).json().plugins[0].load.status, "loaded")
    const moved2 = await second.app.inject({ method: "POST", url: `${url}/install`, payload: { repoUrl: twoFolders.url, subpath: "other" } })
    assert.equal(moved2.json().plugin.commitSha, twoFolders.sha, moved2.body)
    assert.equal((await second.app.inject({ url })).json().plugins[0].load, null)

    assert.deepEqual((await server.app.inject({ method: "DELETE", url: `${url}/added` })).json(), { ok: true, restartRequired: true })
    assert.equal((await server.app.inject({ method: "DELETE", url: `${url}/added` })).statusCode, 404)
    // Removing the plugin that has a hook drops the hook in this process at once.
    assert.ok(server.orchestrator.turnHooks)
    assert.equal((await server.app.inject({ method: "DELETE", url: `${url}/good` })).statusCode, 200)
    assert.equal(server.orchestrator.turnHooks, undefined)
    // Installing the very same record again does not bring the hook back, so it must not read as loaded.
    const again = await server.app.inject({ method: "POST", url: `${url}/install`, payload: { repoUrl: good.url } })
    assert.equal(again.statusCode, 201, again.body)
    assert.equal((await server.app.inject({ url })).json().plugins.find((plugin: { id: string }) => plugin.id === "good").load, null)
    assert.equal(server.orchestrator.turnHooks, undefined)
    console.log = log
    // The admin, the repository and the commit are written to the process log for both changes, and a miss logs nothing.
    const change = { actor: "user-dev", plugin: "added", repoUrl: added.url, commitSha: added.sha }
    const changes = logged.filter(line => line.includes("Moyai plugin")).map(line => JSON.parse(line)).filter(line => line.plugin === "added")
    assert.deepEqual(changes, [{ message: "Moyai plugin installed", ...change }, { message: "Moyai plugin removed", ...change }])
  })
})
