import { copyFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { build } from "esbuild"

const common = { bundle: true, platform: "node", format: "cjs", outdir: "dist", outExtension: { ".js": ".cjs" }, logLevel: "warning",
  // Shared sources are bundled from outside this package, which installs on its own.
  nodePaths: ["node_modules"] }
await build({ ...common, entryPoints: ["src/main.ts"], external: ["electron", "electron-updater"] })
// A sandboxed preload can only require "electron".
await build({ ...common, entryPoints: ["src/preload.ts"], external: ["electron"] })
// Local sessions run the same runner as a sandbox. It finds its helper scripts by file, so keep one output per source.
// Its other packages come from runtime/node_modules.
const runtime = "runtime/dist"
rmSync(runtime, { recursive: true, force: true })
const sources = folder => readdirSync(folder, { recursive: true }).filter(file => /\.m?ts$|\.mjs$/.test(file) && !/\.test\.|\.d\.ts$/.test(file)).map(file => join(folder, file))
const shared = join(runtime, "node_modules/@moyai/shared")
await build({ entryPoints: sources("../runner/src"), outbase: "../runner/src", outdir: join(runtime, "runner"), format: "esm", platform: "node", logLevel: "warning" })
await build({ entryPoints: sources("../shared/src"), outbase: "../shared/src", outdir: join(shared, "dist"), format: "esm", platform: "node", logLevel: "warning" })
for (const file of readdirSync("../shared/src")) if (file.endsWith(".json")) copyFileSync(join("../shared/src", file), join(shared, "dist", file))
copyFileSync("../shared/package.json", join(shared, "package.json"))
writeFileSync(join(runtime, "package.json"), '{"type":"module"}\n')
