import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

/**
 * Installs the package `pack.mjs` built and runs the launcher tests from that install. The install
 * sits outside the checkout, whose own node_modules would otherwise stand in for a missing dependency.
 */
const folder = resolve(process.argv[2] ?? "dist/npm")
const { version } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"))
const install = mkdtempSync(join(tmpdir(), "moyai-npm-"))
const run = (command, args, options) => execFileSync(command, args, { stdio: "inherit", ...options })
try {
  run("npm", ["install", "--prefix", install, "--install-links", "--no-audit", "--no-fund", folder])
  const printed = run(join(install, "node_modules/.bin/moyai"), ["--version"], { stdio: "pipe", encoding: "utf8" }).trim()
  if (printed !== version) throw new Error(`The package is ${version} but prints ${printed}`)
  run(process.execPath, ["--test", "e2e/local.test.mjs"], { env: { ...process.env, MOYAI_LAUNCHER: join(install, "node_modules/@berriai/moyai/dist/moyai.mjs") } })
} finally {
  rmSync(install, { recursive: true, force: true })
}
