import assert from "node:assert/strict"
import { existsSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, sep } from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { GitPluginLoader } from "./git-plugin-loader.js"
import { commitFiles, GOOD_ENTRY, makePluginRepo, makeTempDir, pluginManifest, removeTempDirs } from "./moyai-plugin-repo.fixture.js"

afterEach(removeTempDirs)

describe("GitPluginLoader.loadMoyaiPlugin", () => {
  // Each test gets its own folder for checkouts, so it can see exactly what the loader left behind.
  let tempRoot = ""
  let loader = new GitPluginLoader()
  beforeEach(() => {
    tempRoot = makeTempDir("moyai-plugin-checkouts-")
    loader = new GitPluginLoader({ tempRoot })
  })

  it("reads moyai-plugin.yaml from a Git URL and removes the checkout", async () => {
    const repo = makePluginRepo({ "moyai-plugin.yaml": pluginManifest("prompt-check"), "index.mjs": GOOD_ENTRY })
    const loaded = await loader.loadMoyaiPlugin({ repoUrl: repo.url, gitRef: "main" })
    assert.equal(loaded.repoUrl, repo.url)
    assert.equal(loaded.gitRef, "main")
    assert.equal(loaded.subpath, null)
    assert.equal(loaded.commitSha, repo.sha)
    assert.equal(loaded.manifest.id, "prompt-check")
    assert.equal(loaded.manifest.entry, "index.mjs")
    assert.equal(loaded.checkoutDir, null)
    assert.equal(loaded.entryPath, null)
    assert.deepEqual(readdirSync(tempRoot), [])
  })

  it("keeps the checkout when asked, at a pinned commit and a subpath", async () => {
    const repo = makePluginRepo({
      "plugins/one/moyai-plugin.yaml": pluginManifest("pinned", { entry: "dist/index.js" }),
      "plugins/one/dist/index.js": "export default () => {}\n",
    })
    commitFiles(repo.dir, { "plugins/one/dist/index.js": "export default () => 'newer'\n" })
    const loaded = await loader.loadMoyaiPlugin({ repoUrl: repo.url, gitRef: repo.sha, subpath: "plugins/one" }, { keep: true })
    try {
      assert.equal(loaded.commitSha, repo.sha)
      assert.equal(loaded.subpath, "plugins/one")
      assert.ok(loaded.checkoutDir && existsSync(loaded.checkoutDir))
      assert.deepEqual(readdirSync(tempRoot).map(name => realpathSync(join(tempRoot, name))), [loaded.checkoutDir])
      assert.equal(loaded.checkoutDir, realpathSync(loaded.checkoutDir))
      assert.equal(loaded.entryPath, join(loaded.checkoutDir, "plugins/one/dist/index.js"))
      assert.ok(loaded.entryPath.startsWith(loaded.checkoutDir + sep))
    } finally {
      rmSync(loaded.checkoutDir!, { recursive: true, force: true })
    }
  })

  it("refuses a missing or invalid manifest and an entry that is missing or outside the repository", async () => {
    const load = (files: Record<string, string>, subpath?: string) =>
      loader.loadMoyaiPlugin({ repoUrl: makePluginRepo(files).url, subpath }, { keep: true })
    const badRequest = (pattern: RegExp) => (error: Error & { statusCode?: number }) => error.statusCode === 400 && pattern.test(error.message)

    await assert.rejects(load({ "README.md": "no manifest\n" }), badRequest(/No moyai-plugin.yaml found/))
    await assert.rejects(load({ "moyai-plugin.yaml": pluginManifest("x1") }, "missing/folder"), badRequest(/No moyai-plugin.yaml found in .* \(missing\/folder\)/))
    await assert.rejects(load({ "moyai-plugin.yaml": `${pluginManifest("extra")}trusted: true\n`, "index.mjs": GOOD_ENTRY }), /Unrecognized key/)
    // `permissions` is a known field now, and it is still refused unless it is a list of known names.
    await assert.rejects(load({ "moyai-plugin.yaml": `${pluginManifest("extra")}permissions: all\n`, "index.mjs": GOOD_ENTRY }), /permissions/)
    await assert.rejects(load({ "moyai-plugin.yaml": `${pluginManifest("extra")}permissions: [everything]\n`, "index.mjs": GOOD_ENTRY }), /Unknown permission/)
    await assert.rejects(load({ "moyai-plugin.yaml": pluginManifest("no-entry") }), badRequest(/Plugin entry index.mjs was not found/))
    await assert.rejects(load({ "moyai-plugin.yaml": pluginManifest("up", { entry: "../index.mjs" }), "index.mjs": GOOD_ENTRY }), /inside the plugin folder/)
    await assert.rejects(load({ "moyai-plugin.yaml": pluginManifest("folder", { entry: "lib.js" }), "lib.js/index.js": GOOD_ENTRY }), badRequest(/was not found/))

    const outside = makeTempDir("moyai-plugin-outside-")
    writeFileSync(join(outside, "evil.mjs"), GOOD_ENTRY, "utf8")
    const linked = makePluginRepo({ "moyai-plugin.yaml": pluginManifest("linked") })
    symlinkSync(join(outside, "evil.mjs"), join(linked.dir, "index.mjs"))
    commitFiles(linked.dir, {})
    await assert.rejects(loader.loadMoyaiPlugin({ repoUrl: linked.url }, { keep: true }), badRequest(/escapes the repository root/))
    // Every load above was refused with keep on, and none of them left its checkout behind.
    assert.deepEqual(readdirSync(tempRoot), [])
  })

  it("names the plugin in a fetch failure and keeps the sandbox loader's wording", async () => {
    const gone = `file://${makeTempDir("moyai-plugin-gone-")}/nothing`
    await assert.rejects(loader.loadMoyaiPlugin({ repoUrl: gone }, { keep: true }), /^Error: Failed to fetch plugin repo: /)
    await assert.rejects(loader.load({ repoUrl: gone }), /^Error: Failed to fetch sandbox plugin repo: /)
    assert.deepEqual(readdirSync(tempRoot), [])
  })
})
