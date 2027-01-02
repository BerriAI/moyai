import assert from "node:assert/strict"
import { afterEach, it } from "node:test"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { commitFiles, GOOD_ENTRY, makePluginRepo, pluginManifest, removeTempDirs } from "../runtime/moyai-plugin-repo.fixture.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import { PluginGrants } from "../runtime/plugin-grants.js"
import { PluginRegistry } from "../runtime/plugin-registry.js"
import type { CheckpointStorage } from "../runtime/storage.js"

afterEach(removeTempDirs)

const sandboxes = { async close() {} } as unknown as SandboxProvider
const storage = {} as CheckpointStorage
const asks = (id: string, permissions: string[]) => `${pluginManifest(id)}permissions:\n${permissions.map(name => `  - ${name}\n`).join("")}`

it("nothing is approved until an admin approves it, and only what the manifest asked for", async t => {
  const store = new MemoryStore()
  const installer = new PluginRegistry(store, { allowSource: () => true })
  const repo = makePluginRepo({ "moyai-plugin.yaml": asks("notes", ["ui.slot:session.sidePanel", "session.read.meta"]), "index.mjs": GOOD_ENTRY })
  await installer.install({ repoUrl: repo.url }, "admin-1")
  const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const server = await createServer({ config, store, sandboxes, storage, allowPluginSource: () => true })
  t.after(() => server.close())
  const url = "/api/admin/plugins"
  const permissions = async () => (await server.app.inject({ url })).json().plugins[0].permissions

  assert.deepEqual(await permissions(), { requested: ["ui.slot:session.sidePanel", "session.read.meta"], approved: [] })

  const member = { authorization: `Bearer ${signSessionToken({ id: "member", email: "member@example.test", name: "Member", role: "member", teamId: null }, config.sessionSecret)}` }
  const put = (payload: unknown, headers = {}) => server.app.inject({ method: "PUT", url: `${url}/notes/permissions`, payload: payload as object, headers })
  // Start from a stored approval, so a refused request that wrote anything would show.
  assert.equal((await put({ approved: ["ui.slot:session.sidePanel"] })).statusCode, 200)
  const kept = async (why: string) => assert.deepEqual((await permissions()).approved, ["ui.slot:session.sidePanel"], why)
  assert.equal((await put({ approved: ["session.read.meta"] }, member)).statusCode, 403, "a member cannot approve")
  await kept("a member's request stores nothing")
  const extra = await put({ approved: ["session.read.meta", "session.read.transcript"] })
  assert.equal(extra.statusCode, 400, extra.body)
  assert.match(extra.json().error, /did not ask for: session\.read\.transcript/)
  await kept("an approval of something the manifest did not ask for stores nothing")
  assert.equal((await put({ approved: ["session.read.meta"], trusted: true })).statusCode, 400, "an approval cannot make a plugin trusted")
  await kept("a body with an unknown key stores nothing")
  assert.equal((await server.app.inject({ method: "PUT", url: `${url}/missing/permissions`, payload: { approved: [] } })).statusCode, 404)
  await kept("a request for another plugin stores nothing")
  assert.equal((await put({ approved: [] })).statusCode, 200)
  assert.deepEqual((await permissions()).approved, [], "an empty list approves nothing")

  const logged: string[] = []
  const log = console.log
  console.log = (...args: unknown[]) => logged.push(args.join(" "))
  t.after(() => { console.log = log })
  const approved = await put({ approved: ["session.read.meta", "session.read.meta"] })
  assert.deepEqual(approved.json(), { permissions: { requested: ["ui.slot:session.sidePanel", "session.read.meta"], approved: ["session.read.meta"] } })
  assert.deepEqual(await permissions(), { requested: ["ui.slot:session.sidePanel", "session.read.meta"], approved: ["session.read.meta"] })
  assert.deepEqual(JSON.parse(logged.find(line => line.includes("permissions approved"))!),
    { message: "Moyai plugin permissions approved", actor: "user-dev", plugin: "notes", commitSha: repo.sha, approved: ["session.read.meta"] })

  // A new commit is a new manifest: the approval does not carry over, and it cannot be approved before it is loaded.
  commitFiles(repo.dir, { "moyai-plugin.yaml": asks("notes", ["ui.slot:session.sidePanel", "session.read.meta", "session.read.transcript"]) })
  assert.equal((await server.app.inject({ method: "POST", url: `${url}/install`, payload: { repoUrl: repo.url } })).statusCode, 201)
  assert.deepEqual(await permissions(), { requested: null, approved: [] })
  const early = await put({ approved: ["session.read.transcript"] })
  assert.equal(early.statusCode, 409, early.body)
  assert.deepEqual(await new PluginGrants(store).approved((await installer.list())[0]!), [])
})

it("a plugin that was skipped at start shows what it asks for as unknown, and cannot be approved", async t => {
  const store = new MemoryStore()
  const repo = makePluginRepo({ "moyai-plugin.yaml": asks("broken", ["session.read.meta"]), "index.mjs": "throw new Error('no')\n" })
  await new PluginRegistry(store, { allowSource: () => true }).install({ repoUrl: repo.url }, "admin-1")
  const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const server = await createServer({ config, store, sandboxes, storage, allowPluginSource: () => true })
  t.after(() => server.close())

  const listed = (await server.app.inject({ url: "/api/admin/plugins" })).json().plugins[0]
  assert.equal(listed.load.status, "failed", JSON.stringify(listed.load))
  assert.deepEqual(listed.permissions, { requested: null, approved: [] })
  const put = await server.app.inject({ method: "PUT", url: "/api/admin/plugins/broken/permissions", payload: { approved: ["session.read.meta"] } })
  assert.equal(put.statusCode, 409, put.body)
})

it("removing a plugin drops its approval, so the same commit installed again starts with nothing approved", async t => {
  const store = new MemoryStore()
  const repo = makePluginRepo({ "moyai-plugin.yaml": asks("notes", ["session.read.meta"]), "index.mjs": GOOD_ENTRY })
  await new PluginRegistry(store, { allowSource: () => true }).install({ repoUrl: repo.url }, "admin-1")
  const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const start = async () => {
    const server = await createServer({ config, store, sandboxes, storage, allowPluginSource: () => true })
    t.after(() => server.close())
    return server
  }
  const url = "/api/admin/plugins"
  const first = await start()
  assert.equal((await first.app.inject({ method: "PUT", url: `${url}/notes/permissions`, payload: { approved: ["session.read.meta"] } })).statusCode, 200)
  const grants = new PluginGrants(store)
  const installed = (await first.app.inject({ url })).json().plugins[0]
  assert.deepEqual(await grants.approved(installed), ["session.read.meta"])

  assert.equal((await first.app.inject({ method: "DELETE", url: `${url}/notes` })).statusCode, 200)
  assert.deepEqual(await grants.approved(installed), [], "the stored approval is gone, not just hidden")

  // The same repository, folder and commit again.
  assert.equal((await first.app.inject({ method: "POST", url: `${url}/install`, payload: { repoUrl: repo.url } })).statusCode, 201)
  // A replica that loaded this install keeps running while the plugin is removed and installed once more
  // elsewhere. It did not see the removal, and it must not approve the newer install it has not loaded.
  const replica = await start()
  assert.equal((await first.app.inject({ method: "DELETE", url: `${url}/notes` })).statusCode, 200)
  assert.equal((await first.app.inject({ method: "POST", url: `${url}/install`, payload: { repoUrl: repo.url } })).statusCode, 201)
  const late = await replica.app.inject({ method: "PUT", url: `${url}/notes/permissions`, payload: { approved: ["session.read.meta"] } })
  assert.equal(late.statusCode, 409, late.body)
  assert.deepEqual((await replica.app.inject({ url })).json().plugins[0].permissions, { requested: null, approved: [] })
  // An approval that was already on its way when the plugin was removed lands late. It is for the old install.
  await grants.approve(installed, ["session.read.meta"], ["session.read.meta"], "admin-1")
  // A restarted server loads the newest install, and it has nothing approved.
  const second = await start()
  const again = (await second.app.inject({ url })).json().plugins[0]
  assert.equal(again.commitSha, installed.commitSha)
  assert.notEqual(again.installedAt, installed.installedAt)
  assert.deepEqual(again.permissions, { requested: ["session.read.meta"], approved: [] })

  assert.equal((await second.app.inject({ method: "DELETE", url: `${url}/missing` })).statusCode, 404, "removing a plugin that is not installed still answers 404")
})
