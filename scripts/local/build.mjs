import { execFileSync } from "node:child_process"
import { existsSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"

/**
 * Compiles the workspace on first run, then packs the server into one file.
 * Loading one file instead of a few thousand modules is most of the
 * difference between a slow start and a fast one. Returns the server,
 * runner and terminal app entry points.
 */
export async function build(root, terminal) {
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
    // Another launch may be importing the bundle now, so it only ever sees a complete file.
    const partial = `${server}.${process.pid}.tmp`
    await pack({
      entryPoints: [join(output("server"), "index.js")], outfile: partial,
      bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "error",
      // Left to Node: native add-ons, WebAssembly and code that reads its own files.
      external: ["sharp", "@temporalio/*", "@1password/sdk", "pg-native"],
      banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
    })
    renameSync(partial, server)
  }
  // The terminal app is its own package and is not part of the workspace build.
  const cli = join(root, "interfaces/cli/dist/main.cjs")
  // Packing it takes a tenth of a second, so do it on every terminal launch and never run a stale one.
  if (terminal) execFileSync(process.execPath, ["build.mjs"], { cwd: join(root, "interfaces/cli"), stdio: "inherit" })
  return { server, runner, cli }
}
