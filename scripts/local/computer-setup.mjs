import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { homedir, release } from "node:os"
import { dirname, join } from "node:path"

/** Explicit setup can run before model configuration or the local server starts. */
export function setupComputer({ platform = process.platform, systemRelease = release(), run = spawnSync,
  resolveHelper = () => createRequire(import.meta.url).resolve("open-computer-use/package.json"),
  log = console.log, error = console.error } = {}) {
  if (platform !== "darwin" || Number.parseInt(systemRelease, 10) < 23) {
    error("Local computer access requires macOS 14 or later.")
    return 1
  }
  let helper
  try { helper = join(dirname(resolveHelper()), "bin", "ocu") } catch {
    error("The computer helper is missing. In a checkout, run npm ci --include=dev, then try again.")
    return 1
  }
  log("Opening computer access setup. Enable Open Computer Use in System Settings → Privacy & Security:")
  log("  • Accessibility")
  log("  • Screen Recording (or Screen & System Audio Recording)")
  log("Then return to Moyai and retry your task, or choose Computer → Check access.")
  const env = Object.fromEntries(Object.entries({ HOME: homedir(), PATH: process.env.PATH,
    LANG: process.env.LANG ?? "en_US.UTF-8", TMPDIR: process.env.TMPDIR }).filter(([, value]) => value !== undefined))
  const result = run(process.execPath, [helper, "doctor"], { stdio: "inherit", env, timeout: 15000 })
  if (result.error) error("Could not open computer access setup: " + result.error.message)
  return result.status ?? 1
}
