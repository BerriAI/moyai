import { spawn, spawnSync } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, sep } from "node:path"

/**
 * Keeps a release installed by `scripts/install-local.sh` current, the way other terminal agents do:
 *
 * - Once a day a launch starts a hidden `moyai --upgrade --background`. It asks GitHub for the latest release and,
 *   when that is newer, builds it and leaves the package in `<home>/upgrade`. Nothing you are running changes.
 * - The next launch installs that package before it starts and carries on as the new release.
 * - `moyai --upgrade` does both at once.
 *
 * `MOYAI_AUTO_UPGRADE=false` turns the first two off. A checkout, npx and Windows are left alone.
 */
const LATEST = "https://github.com/BerriAI/moyai/releases/latest"
const DAY = 24 * 60 * 60 * 1000
const numbers = version => /^\d+(\.\d+)*$/.test(version ?? "") ? version.split(".").map(Number) : undefined

/** Whether release `a` is later than `b`. Releases are numbers joined by dots, such as 2026.1230.353. Anything else never is. */
export function newer(a, b) {
  const [x, y] = [numbers(a), numbers(b)]
  if (!x || !y) return false
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  }
  return false
}

/** The folder the install script put this release under, when `here` is the package's `dist` in npm's global layout. */
export function installPrefix(here, env = process.env, platform = process.platform) {
  const tail = sep + join("lib", "node_modules", "@berriai", "moyai", "dist")
  // npx keeps its own copy current, and the install script needs bash.
  if (platform === "win32" || env.npm_command === "exec" || !here.endsWith(tail)) return
  return here.slice(0, -tail.length)
}

/** The latest built package waiting in `folder` that is newer than `release`. Older ones are removed. */
export function staged(folder, release) {
  let found
  for (const name of existsSync(folder) ? readdirSync(folder) : []) {
    const version = name.match(/^berriai-moyai-(.+)\.tgz$/)?.[1]
    if (!version) continue
    if (newer(version, found?.version ?? release)) {
      if (found) rmSync(found.file, { force: true })
      found = { version, file: join(folder, name) }
    } else rmSync(join(folder, name), { force: true })
  }
  return found
}

/** Installs a waiting package over this release. Returns its version, or nothing when there is none or npm failed. */
export function applyStaged({ home, prefix, release }) {
  const next = staged(join(home, "upgrade"), release)
  if (!next) return
  console.error(`Updating Moyai ${release} to ${next.version}`)
  const { status } = spawnSync("npm", ["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", "--loglevel=error", next.file],
    { stdio: ["ignore", "ignore", "inherit"] })
  rmSync(next.file, { force: true })
  if (status === 0) return next.version
  console.error(`Could not update Moyai. Carrying on with ${release}.`)
}

/** Runs the launcher again, now that its files are the new release, and ends with its exit code. */
export async function relaunch(launcher, args) {
  const next = spawn(process.execPath, [launcher, ...args], { stdio: "inherit" })
  // Ctrl+C reaches the new launcher from the terminal. It decides what that means.
  process.on("SIGINT", () => {})
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => next.kill(signal))
  process.exit(await new Promise(resolve => next.once("exit", code => resolve(code ?? 1))))
}

/** Starts the daily check on its own, so it outlives this launch and never delays it. */
export function checkLater({ home, launcher }) {
  const folder = join(home, "upgrade")
  const stamp = join(folder, "checked")
  if (existsSync(stamp) && Date.now() - statSync(stamp).mtimeMs < DAY) return
  mkdirSync(folder, { recursive: true })
  writeFileSync(stamp, "")
  const log = openSync(join(folder, "upgrade.log"), "w")
  spawn(process.execPath, [launcher, "--upgrade", "--background"], { detached: true, stdio: ["ignore", log, log] }).unref()
  closeSync(log)
}

async function latestRelease() {
  // The latest release's page redirects to its tag, which needs no API token.
  const response = await fetch(LATEST, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(15_000) })
  return response.headers.get("location")?.match(/\/tag\/v([^/]+)$/)?.[1]
}

/** `moyai --upgrade`: installs the latest release when it is newer. In the background it only builds it. Returns the exit code. */
export async function upgrade({ home, prefix, release, here, background }) {
  if (!prefix) {
    console.error("Only a release installed with scripts/install-local.sh upgrades itself. In a checkout, pull the new code.")
    return 1
  }
  const latest = await latestRelease().catch(() => undefined)
  if (!latest) {
    console.error("Could not reach GitHub to look for a newer release.")
    return 1
  }
  if (!newer(latest, release)) {
    console.log(`Moyai ${release} is the latest release.`)
    return 0
  }
  const script = join(here, "install-local.sh")
  const { status } = background
    ? spawnSync("bash", [script, `v${latest}`, "--stage", join(home, "upgrade")], { stdio: "inherit" })
    : spawnSync("bash", [script, `v${latest}`], { stdio: "inherit", env: { ...process.env, MOYAI_INSTALL_PREFIX: prefix } })
  return status ?? 1
}
