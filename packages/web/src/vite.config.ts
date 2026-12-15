import { defineConfig } from "vite"
import tailwindcss from "@tailwindcss/vite"
import { resolve } from "node:path"

export default defineConfig({
  base: "./",
  root: __dirname,
  publicDir: resolve(__dirname, "public"),
  plugins: [tailwindcss()],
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
      onwarn(warning, warn) {
        if (warning.code !== "MODULE_LEVEL_DIRECTIVE") warn(warning)
      },
    },
  },
})
