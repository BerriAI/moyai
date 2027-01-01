import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createServer } from "./viteServer"

/** How many file watchers this process has open. One is enough to keep it from ever exiting. */
const openFileWatchers = () => process.getActiveResourcesInfo().filter(name => name === "FSEventWrap").length

test("a test's Vite server watches no files, so one compiled as the server closes cannot keep the process running", async t => {
  const before = openFileWatchers()
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  // Should this fail, the watcher it found is closed so that the failure is reported and not a hang.
  t.after(() => server.watcher.close())
  assert.equal(server.config.server.watch, null)
  assert.equal(server.environments.client.depsOptimizer, undefined, "nothing is bundled for a browser")
  await server.ssrLoadModule("/appRoute.ts")
  assert.equal(openFileWatchers(), before, "compiling a file opened no watcher")

  await server.close()
  // What Vite does for every TypeScript file it compiles, here after the close as for a file still compiling then.
  server.watcher.add(fileURLToPath(new URL("../tsconfig.json", import.meta.url)))
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(openFileWatchers(), before, "a file added after the close opened no watcher")
})

test("every test file starts its Vite server through the helper that turns the watcher off", () => {
  const helperFiles = new Set(["viteServer.ts", "viteServer.test.ts"])
  const direct = ["../test/", "../src/"].flatMap(folder => readdirSync(new URL(folder, import.meta.url))
    .filter(name => name.endsWith(".ts") && !helperFiles.has(name))
    .filter(name => /\bcreateServer\b[^\n]*from "vite"|import\("vite"\)/.test(readFileSync(new URL(folder + name, import.meta.url), "utf8")))
    .map(name => folder.slice(3) + name))
  assert.deepEqual(direct, [], 'import createServer from "./viteServer", not from "vite"')
})
