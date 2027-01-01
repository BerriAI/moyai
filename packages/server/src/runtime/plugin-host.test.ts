import assert from "node:assert/strict"
import { afterEach, describe, it } from "node:test"
import { MemoryStore } from "../db/store.js"
import { GitPluginLoader } from "./git-plugin-loader.js"
import { commitFiles, GOOD_ENTRY, makePluginRepo, pluginManifest, removeTempDirs } from "./moyai-plugin-repo.fixture.js"
import { MOYAI_PLUGINS_SETTING_KEY, PluginHost } from "./plugin-host.js"

afterEach(removeTempDirs)

const ANY_SOURCE = { sdkVersion: "2.0.0", allowSource: () => true }

describe("PluginHost install list", () => {
  it("starts empty and records an installed plugin with its pinned commit", async () => {
    const store = new MemoryStore()
    const host = new PluginHost(store, ANY_SOURCE)
    assert.deepEqual(await host.list(), [])
    assert.equal(await store.getSetting(MOYAI_PLUGINS_SETTING_KEY), null)

    const repo = makePluginRepo({ "plugins/one/moyai-plugin.yaml": pluginManifest("prompt-check"), "plugins/one/index.mjs": GOOD_ENTRY })
    const installed = await host.install({ repoUrl: repo.url, gitRef: "main", subpath: "plugins/one" }, "admin-1")
    assert.deepEqual(
      { ...installed, installedAt: "", updatedAt: "" },
      {
        id: "prompt-check", name: "prompt-check", description: "", version: "1.0.0", sdk: "^2.0.0",
        repoUrl: repo.url, gitRef: "main", subpath: "plugins/one", commitSha: repo.sha,
        installedBy: "admin-1", installedAt: "", updatedAt: "",
      },
    )
    // A second host on the same store sees it: the list lives in the store, not the process.
    assert.deepEqual(await new PluginHost(store, ANY_SOURCE).list(), [installed])
  })

  it("refuses a plugin whose manifest is invalid or whose SDK range does not include this server", async () => {
    const store = new MemoryStore()
    const host = new PluginHost(store, ANY_SOURCE)
    const install = (files: Record<string, string>) => host.install({ repoUrl: makePluginRepo(files).url }, "admin-1")

    await assert.rejects(install({ "README.md": "no manifest\n" }), /No moyai-plugin.yaml found/)
    await assert.rejects(install({ "moyai-plugin.yaml": pluginManifest("no-sdk").replace("sdk: ^2.0.0\n", ""), "index.mjs": GOOD_ENTRY }), /sdk/)
    await assert.rejects(install({ "moyai-plugin.yaml": pluginManifest("no-entry") }), /Plugin entry index.mjs was not found/)
    await assert.rejects(
      install({ "moyai-plugin.yaml": pluginManifest("future", { sdk: "^3.0.0" }), "index.mjs": GOOD_ENTRY }),
      (error: Error & { statusCode?: number }) => error.statusCode === 400 && /needs Moyai SDK \^3\.0\.0, but this server is 2\.0\.0/.test(error.message),
    )
    // A SHA-256 repository gives a 64-character commit ID, which the loader could not fetch back at start.
    const sha256 = new GitPluginLoader()
    sha256.loadMoyaiPlugin = async input => ({ ...await new GitPluginLoader().loadMoyaiPlugin(input), commitSha: "a".repeat(64) })
    const repo = makePluginRepo({ "moyai-plugin.yaml": pluginManifest("sha256"), "index.mjs": GOOD_ENTRY })
    await assert.rejects(
      new PluginHost(store, { ...ANY_SOURCE, loader: sha256 }).install({ repoUrl: repo.url }, "admin-1"),
      (error: Error & { statusCode?: number }) => error.statusCode === 400 && /40-character/.test(error.message),
    )
    assert.deepEqual(await host.list(), [])
    assert.equal(await store.getSetting(MOYAI_PLUGINS_SETTING_KEY), null)
  })

  it("moves the pinned commit on reinstall, refuses an ID clash from another repository, and removes", async () => {
    const repo = makePluginRepo({ "moyai-plugin.yaml": pluginManifest("same-id"), "index.mjs": GOOD_ENTRY })
    const store = new MemoryStore()
    const host = new PluginHost(store, ANY_SOURCE)
    const first = await host.install({ repoUrl: repo.url }, "admin-1")
    const nextSha = commitFiles(repo.dir, { "moyai-plugin.yaml": pluginManifest("same-id", { version: "1.1.0" }) })
    const second = await host.install({ repoUrl: repo.url }, "admin-2")
    assert.equal(second.commitSha, nextSha)
    assert.equal(second.version, "1.1.0")
    assert.equal(second.installedAt, first.installedAt)
    assert.equal(second.installedBy, "admin-2")
    assert.equal((await host.list()).length, 1)
    // The same repository written another way still moves the pin instead of clashing.
    const third = await host.install({ repoUrl: `${repo.url}/` }, "admin-1")
    assert.equal(third.commitSha, nextSha)
    assert.equal((await host.list()).length, 1)

    const other = makePluginRepo({ "moyai-plugin.yaml": pluginManifest("same-id"), "index.mjs": GOOD_ENTRY })
    await assert.rejects(
      host.install({ repoUrl: other.url }, "admin-1"),
      (error: Error & { statusCode?: number }) => error.statusCode === 409 && /already installed from/.test(error.message),
    )
    assert.equal((await host.list())[0]!.repoUrl, repo.url)
    assert.equal(await host.remove("missing"), null)
    assert.deepEqual(await host.remove("same-id"), third)
    assert.equal(await store.getSetting(MOYAI_PLUGINS_SETTING_KEY), null)
  })

  it("refuses every repository by default, and any repository the operator did not allow, before fetching", async () => {
    const loader = new GitPluginLoader()
    loader.loadMoyaiPlugin = async () => {
      throw new Error("the loader must not run")
    }
    const store = new MemoryStore()
    const forbidden = (error: Error & { statusCode?: number }) => error.statusCode === 403 && /does not allow plugins from that repository/.test(error.message)
    await assert.rejects(new PluginHost(store, { sdkVersion: "2.0.0", loader }).install({ repoUrl: "https://github.com/acme/plugin" }, "admin-1"), forbidden)
    const onlyAcme = new PluginHost(store, { sdkVersion: "2.0.0", loader, allowSource: url => url === "https://github.com/acme/plugin" })
    await assert.rejects(onlyAcme.install({ repoUrl: "https://github.com/other/plugin" }, "admin-1"), forbidden)
    await assert.rejects(onlyAcme.install({ repoUrl: "https://github.com/acme/plugin" }, "admin-1"), /the loader must not run/)
    assert.equal(await store.getSetting(MOYAI_PLUGINS_SETTING_KEY), null)
  })

  it("refuses a stored list it cannot read", async () => {
    const store = new MemoryStore()
    await store.putSetting(MOYAI_PLUGINS_SETTING_KEY, { plugins: [{ id: "x" }] })
    await assert.rejects(new PluginHost(store, ANY_SOURCE).list())
  })
})
