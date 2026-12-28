import { execFileSync } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { join } from "node:path"

/**
 * Compiles the workspace on first run, then packs the server into one file.
 * Loading one file instead of a few thousand modules is most of the
 * difference between a slow start and a fast one. Returns the server and
 * runner entry points.
 */
export async function build(root) {
  const output = name => join(root, "packages", name, "dist")
  const runner = join(output("runner"), "index.js")
  if (!existsSync(join(output("server"), "index.js")) || !existsSync(runner) || !existsSync(join(output("web"), "index.html"))) {
    console.log("Building Moyai (first run only)...")
    execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" })
  }
  const server = join(output("server"), "local.mjs")
  // TypeScript rewrites its build record whenever it emits, so a newer record means a stale bundle.
  if (!existsSync(server) || statSync(server).mtimeMs < statSync(join(output("server"), "tsconfig.tsbuildinfo")).mtimeMs) {
    const { build: pack } = await import("esbuild")
    await pack({
      entryPoints: [join(output("server"), "index.js")], outfile: server,
      bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "error",
      // Left to Node: native add-ons, WebAssembly and code that reads its own files.
      external: ["sharp", "@temporalio/*", "@1password/sdk", "pg-native"],
      banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
    })
  }
  return { server, runner }
}
