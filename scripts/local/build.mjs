import { resolve } from "node:path"
import { build } from "esbuild"

// Bundle only the single-user entry and its worker. No generated workspace
// packages, dev server, production compression pass required.
await build({
  entryPoints: [
    "packages/web/src/local/app.tsx",
    "packages/web/src/local/shell.ts",
    "packages/web/src/local/javascript.ts",
  ],
  // Load QuickJS only on the first js command.
  external: ["./javascript.js"],
  bundle: true,
  minify: true,
  conditions: ["style"],
  outdir: "node_modules/.cache/moyai-local",
  format: "esm",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".png": "dataurl", ".woff2": "dataurl" },
  alias: {
    "@moyai/shared": resolve("packages/shared/src/index.ts"),
    "node:zlib": resolve("scripts/local/compression.mjs"),
  },
})
