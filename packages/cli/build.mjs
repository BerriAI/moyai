import { build } from "esbuild"

await build({
  entryPoints: ["src/main.ts"], bundle: true, platform: "node", target: "node22", format: "cjs", logLevel: "warning",
  outfile: "dist/main.cjs", banner: { js: "#!/usr/bin/env node" },
  // Desktop and shared sources are bundled from outside this package, which installs on its own.
  nodePaths: ["node_modules"],
})
