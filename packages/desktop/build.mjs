import { build } from "esbuild"

const common = { bundle: true, platform: "node", format: "cjs", outdir: "dist", outExtension: { ".js": ".cjs" }, logLevel: "warning",
  // Shared sources are bundled from outside this package, which installs on its own.
  nodePaths: ["node_modules"] }
await build({ ...common, entryPoints: ["src/main.ts"], external: ["electron", "electron-updater"] })
// A sandboxed preload can only require "electron".
await build({ ...common, entryPoints: ["src/preload.ts"], external: ["electron"] })
