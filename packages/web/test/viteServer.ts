import { createServer as createViteServer, type InlineConfig } from "vite"

export type { ViteDevServer } from "vite"

/**
 * A Vite dev server for a test, which watches no files and prepares nothing for a browser.
 *
 * Vite adds tsconfig.json to its file watcher for every TypeScript file it compiles, and adding a file to a watcher
 * that was closed opens it again. A file still compiling as a test closed its server left that watcher open with
 * nothing to close it, so the test file's process never exited after its tests passed. Tests never edit the files
 * they load, so there is nothing to watch.
 *
 * Vite also bundles the app's dependencies for the browser as a server starts, in a second process, into a folder
 * every test file shares. Tests load modules in Node and never ask for that bundle, and a test that closes its server
 * before the bundle is written leaves the next one to start the work again.
 */
export const createServer = (config: InlineConfig) => createViteServer({
  ...config,
  plugins: [...(config.plugins ?? []), { name: "moyai-test-server", config(merged) {
    // `watch: null` written in the options above is dropped when they are merged with the config file.
    (merged.server ??= {}).watch = null
    merged.optimizeDeps = { ...merged.optimizeDeps, noDiscovery: true, include: [] }
  } }],
})
