import { createServer as createViteServer, type InlineConfig } from "vite"

export type { ViteDevServer } from "vite"

/**
 * A Vite dev server for a test, which watches no files.
 *
 * Vite adds tsconfig.json to its file watcher for every TypeScript file it compiles, and adding a file to a watcher
 * that was closed opens it again. A file still compiling as a test closed its server left that watcher open with
 * nothing to close it, so the test file's process never exited after its tests passed. Tests never edit the files
 * they load, so there is nothing to watch.
 */
export const createServer = (config: InlineConfig) => createViteServer({
  ...config,
  // `watch: null` written in the options above is dropped when they are merged with the config file.
  plugins: [...(config.plugins ?? []), { name: "moyai-test-no-file-watcher", config(merged) { (merged.server ??= {}).watch = null } }],
})
