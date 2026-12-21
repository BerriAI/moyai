import { defineConfig, devices } from "@playwright/test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Boots the built server (dev auth, in-memory store, no Temporal) serving the built web app.
// Run `npm run build` first.
const port = Number(process.env.MOYAI_E2E_PORT ?? 8799)
const baseURL = `http://127.0.0.1:${port}`

export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
  webServer: {
    command: "node ../server/dist/index.js",
    url: `${baseURL}/api/auth/config`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    env: {
      PORT: String(port),
      HOST: "127.0.0.1",
      MOYAI_PUBLIC_URL: baseURL,
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_LOCAL_CHECKPOINT_DIR: mkdtempSync(join(tmpdir(), "moyai-e2e-")),
      MOYAI_STATIC_DIR: resolve(import.meta.dirname, "dist"),
    },
  },
})
