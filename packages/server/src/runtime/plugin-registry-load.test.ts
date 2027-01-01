import assert from "node:assert/strict"
import { existsSync, rmSync } from "node:fs"
import { afterEach, describe, it } from "node:test"
import { MemoryStore } from "../db/store.js"
import { GitPluginLoader } from "./git-plugin-loader.js"
import { commitFiles, GOOD_ENTRY, makePluginRepo, pluginManifest, removeTempDirs } from "./moyai-plugin-repo.fixture.js"
import { MOYAI_PLUGINS_SETTING_KEY, PluginRegistry, type PluginRegistryOptions } from "./plugin-registry.js"

afterEach(removeTempDirs)

// A stand-in for the API the server will hand to plugins: calls are held back until commit.
function recordingApi() {
  const calls: string[] = []
  const apiFor: PluginRegistryOptions["apiFor"] = plugin => {
    const pending: string[] = []
    return { api: { say: (text: string) => pending.push(`${plugin.id}:${text}`) }, commit: () => void calls.push(...pending) }
  }
  return { calls, apiFor }
}

function newRegistry(store: MemoryStore, options: PluginRegistryOptions = {}) {
  const logs: string[] = []
  const host = new PluginRegistry(store, { sdkVersion: "2.0.0", allowSource: () => true, log: message => logs.push(message), ...options })
  return { host, logs }
}

async function installAll(store: MemoryStore, entries: Record<string, string>): Promise<Record<string, string>> {
  const shas: Record<string, string> = {}
  for (const [id, entry] of Object.entries(entries)) {
    const repo = makePluginRepo({ "moyai-plugin.yaml": pluginManifest(id), "index.mjs": entry })
    shas[id] = (await newRegistry(store).host.install({ repoUrl: repo.url }, "admin-1")).commitSha
  }
  return shas
}

describe("PluginRegistry loadAll", () => {
  it("does not touch Git or the disk while no plugin is installed", async () => {
    const loader = new GitPluginLoader()
    loader.loadMoyaiPlugin = async () => {
      throw new Error("the loader must not run")
    }
    const store = new MemoryStore()
    assert.deepEqual(await new PluginRegistry(store, { sdkVersion: "2.0.0", allowSource: () => true, loader }).loadAll(), [])
    assert.equal(await store.getSetting(MOYAI_PLUGINS_SETTING_KEY), null)
  })

  it("keeps the records it loaded from, whatever is installed afterwards", async () => {
    const store = new MemoryStore()
    const shas = await installAll(store, { first: GOOD_ENTRY })
    const { host } = newRegistry(store)
    assert.deepEqual(host.loaded(), [])
    await host.loadAll()
    await installAll(store, { second: GOOD_ENTRY })
    assert.deepEqual(host.loaded().map(plugin => [plugin.id, plugin.commitSha]), [["first", shas.first]])
    assert.deepEqual((await host.list()).map(plugin => plugin.id), ["first", "second"])
  })

  it("loads an installed plugin from a Git URL and calls its setup with the plugin API", async () => {
    const store = new MemoryStore()
    const shas = await installAll(store, { hello: "export default async api => { api.say('hi') }\n" })
    const installer = newRegistry(store).host
    // Installing only records the plugin: its code has not run in this process.
    assert.equal(installer.report("hello"), null)

    const { calls, apiFor } = recordingApi()
    const { host, logs } = newRegistry(store, { apiFor })
    assert.deepEqual(await host.loadAll(), [{ id: "hello", status: "loaded", commitSha: shas.hello }])
    assert.deepEqual(host.report("hello"), { id: "hello", status: "loaded", commitSha: shas.hello })
    assert.deepEqual(calls, ["hello:hi"])
    assert.deepEqual(logs, [])
    await host.close()
  })

  it("gives a plugin an empty API by default and keeps running the installed commit after the branch moves", async () => {
    const repo = makePluginRepo({
      "plugins/one/moyai-plugin.yaml": pluginManifest("pinned", { entry: "dist/index.js" }),
      "plugins/one/dist/index.js": "import { mark } from './mark.js'\nexport default api => { globalThis.__moyaiPinned = [mark, Object.keys(api).length, Object.isFrozen(api)] }\n",
      "plugins/one/dist/mark.js": "export const mark = 'v1'\n",
      "package.json": '{ "type": "module" }\n',
    })
    const store = new MemoryStore()
    await newRegistry(store).host.install({ repoUrl: repo.url, gitRef: "main", subpath: "plugins/one" }, "admin-1")
    commitFiles(repo.dir, { "plugins/one/dist/mark.js": "export const mark = 'v2'\n" })

    const { host } = newRegistry(store)
    assert.deepEqual(await host.loadAll(), [{ id: "pinned", status: "loaded", commitSha: repo.sha }])
    assert.deepEqual((globalThis as { __moyaiPinned?: unknown }).__moyaiPinned, ["v1", 0, true])
    await host.close()
  })

  it("skips and reports each broken plugin, commits nothing for it, and still loads the good one", async () => {
    const broken: Record<string, string> = {
      "throws-on-import": "throw new Error('boom at import')\n",
      "throws-in-setup": "export default api => { api.say('early'); throw new Error('boom in setup') }\n",
      "rejects-in-setup": "export default async api => { api.say('early'); throw new Error('async boom') }\n",
      "never-finishes": "export default api => { api.say('early'); return new Promise(() => {}) }\n",
      "stalls-on-import": "await new Promise(() => {})\nexport default api => api.say('late')\n",
      "slow-import": "await new Promise(resolve => setTimeout(resolve, 300))\nexport default () => { globalThis.__moyaiSlowImportRan = true }\n",
      "unprintable-message": "export default () => { const error = new Error('x'); error.message = Symbol('odd'); throw error }\n",
      "unshowable-message": "export default () => { const error = new Error('x'); error.message = Object.create(null); throw error }\n",
      "no-setup": "export const setup = () => {}\n",
      "throws-odd-value": "export default () => { throw Object.create(null) }\n",
      "throws-symbol": "throw Symbol('boom')\n",
      "syntax-error": "export default function (\n",
    }
    const store = new MemoryStore()
    await installAll(store, broken)
    const gone = makePluginRepo({ "moyai-plugin.yaml": pluginManifest("repo-gone"), "index.mjs": GOOD_ENTRY })
    await newRegistry(store).host.install({ repoUrl: gone.url }, "admin-1")
    rmSync(gone.dir, { recursive: true, force: true })
    const shas = await installAll(store, { good: "export default api => { api.say('ready') }\n" })

    const { calls, apiFor } = recordingApi()
    const { host, logs } = newRegistry(store, { apiFor, setupTimeoutMs: 100 })
    const reports = await host.loadAll()
    const byId = Object.fromEntries(reports.map(report => [report.id, report]))
    const failing = [...Object.keys(broken), "repo-gone"]
    assert.deepEqual(reports.map(report => report.id), [...failing, "good"])
    assert.match(byId["throws-on-import"]!.error!, /boom at import/)
    assert.match(byId["throws-in-setup"]!.error!, /boom in setup/)
    assert.match(byId["rejects-in-setup"]!.error!, /async boom/)
    assert.match(byId["never-finishes"]!.error!, /did not finish within 100 ms/)
    assert.match(byId["stalls-on-import"]!.error!, /did not finish within 100 ms/)
    assert.match(byId["slow-import"]!.error!, /did not finish within 100 ms/)
    assert.match(byId["unprintable-message"]!.error!, /Symbol\(odd\)/)
    assert.match(byId["unshowable-message"]!.error!, /threw a value that cannot be shown/)
    assert.match(byId["no-setup"]!.error!, /must default-export a setup function/)
    assert.match(byId["throws-odd-value"]!.error!, /threw a value that cannot be shown/)
    assert.match(byId["throws-symbol"]!.error!, /Symbol\(boom\)/)
    assert.ok(byId["syntax-error"]!.error)
    assert.match(byId["repo-gone"]!.error!, /Failed to fetch plugin repo/)
    for (const id of failing) {
      assert.equal(byId[id]!.status, "failed", id)
      assert.deepEqual(host.report(id), byId[id])
      assert.ok(logs.some(line => line.startsWith(`Moyai plugin '${id}' was skipped: `)), `${id} is logged`)
    }
    assert.equal(logs.length, failing.length)
    assert.deepEqual(byId.good, { id: "good", status: "loaded", commitSha: shas.good })
    assert.deepEqual(calls, ["good:ready"])
    // The slow import has finished by now. It was reported as skipped, so its setup never ran.
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal((globalThis as { __moyaiSlowImportRan?: boolean }).__moyaiSlowImportRan, undefined)
    await host.close()
  })

  it("skips a plugin whose SDK range no longer matches the server, and a list it cannot read", async () => {
    const store = new MemoryStore()
    await installAll(store, { "old-sdk": "export default () => { globalThis.__moyaiOldSdkRan = true }\n" })
    const upgraded = newRegistry(store, { sdkVersion: "3.0.0" })
    const [report] = await upgraded.host.loadAll()
    assert.equal(report!.status, "failed")
    assert.match(report!.error!, /needs Moyai SDK \^2\.0\.0, but this server is 3\.0\.0/)
    assert.equal((globalThis as { __moyaiOldSdkRan?: boolean }).__moyaiOldSdkRan, undefined)
    await upgraded.host.close()

    const removed = newRegistry(store, { allowSource: () => false })
    const [refused] = await removed.host.loadAll()
    assert.match(refused!.error!, /no longer allows plugins from file:/)
    assert.equal((globalThis as { __moyaiOldSdkRan?: boolean }).__moyaiOldSdkRan, undefined)

    await store.putSetting(MOYAI_PLUGINS_SETTING_KEY, { plugins: [{ id: "x" }] })
    const unreadable = newRegistry(store)
    assert.deepEqual(await unreadable.host.loadAll(), [])
    assert.match(unreadable.logs[0]!, /Could not read installed Moyai plugins, so none were loaded/)
  })

  it("removes kept checkouts on close, including a failed plugin's", async () => {
    const kept: string[] = []
    const loader = new GitPluginLoader()
    const load = loader.loadMoyaiPlugin.bind(loader)
    loader.loadMoyaiPlugin = async (input, options) => {
      const loaded = await load(input, options)
      if (loaded.checkoutDir) kept.push(loaded.checkoutDir)
      return loaded
    }
    const store = new MemoryStore()
    await installAll(store, { good: GOOD_ENTRY, bad: "throw new Error('x')\n" })
    const { host } = newRegistry(store, { loader })
    await host.loadAll()
    assert.equal(kept.length, 2)
    assert.ok(kept.every(dir => existsSync(dir)))
    await host.close()
    assert.ok(kept.every(dir => !existsSync(dir)))

    // Closing while a load is still running waits for it, so that load's checkouts are removed too.
    kept.length = 0
    const closing = newRegistry(store, { loader }).host
    void closing.loadAll()
    await closing.close()
    assert.equal(kept.length, 2)
    assert.ok(kept.every(dir => !existsSync(dir)))
  })
})
