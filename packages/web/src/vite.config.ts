import { defineConfig } from "vite"
import tailwindcss from "@tailwindcss/vite"
import { resolve } from "node:path"
import { readFile, writeFile } from "node:fs/promises"
import { brotliCompress, gzip, constants } from "node:zlib"
import { promisify } from "node:util"

const compressBrotli = promisify(brotliCompress)
const compressGzip = promisify(gzip)

export default defineConfig({
  base: "/",
  root: __dirname,
  publicDir: resolve(__dirname, "public"),
  plugins: [tailwindcss(), {
    name: "moyai-precompress",
    async writeBundle({ dir }, bundle) {
      if (!dir) return
      await Promise.all(Object.keys(bundle).filter(name => /\.(?:html|js|css)$/.test(name)).map(async name => {
        const path = resolve(dir, name)
        const source = await readFile(path)
        const [br, gz] = await Promise.all([
          compressBrotli(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
          compressGzip(source, { level: 9 }),
        ])
        await Promise.all([
          br.length < source.length ? writeFile(path + ".br", br) : undefined,
          gz.length < source.length ? writeFile(path + ".gz", gz) : undefined,
        ])
      }))
    },
  }],
  resolve: { alias: { "@": resolve(__dirname, "../ui") } },
  server: {
    proxy: {
      "/auth/litellm/callback": "http://127.0.0.1:8787",
      "/auth/oidc/callback": "http://127.0.0.1:8787",
      "/api": { target: "http://127.0.0.1:8787", ws: true },
      "/hooks": "http://127.0.0.1:8787",
    },
  },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    rollupOptions: {
      // The shared package imports yaml to read sandbox manifests, which the browser never does. Without this the
      // whole parser ships in the entry chunk, because yaml does not declare itself free of side effects.
      treeshake: { moduleSideEffects: id => !/\/node_modules\/yaml\//.test(id) },
      onwarn(warning, warn) {
        if (warning.code !== "MODULE_LEVEL_DIRECTIVE") warn(warning)
      },
    },
  },
})
