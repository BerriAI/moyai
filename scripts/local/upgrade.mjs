import { spawn, spawnSync } from "node:child_process"
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, sep } from "node:path"

/**
 * Keeps a release installed by `scripts/install-local.sh` current, the way other terminal agents do:
 *
 * - Once a day a launch starts a hidden `moyai --upgrade --background`. It asks GitHub for the latest release and,
 *   when that is newer, builds it and installs it in a folder of its own, `<home>/upgrade/versions/<release>`.
 * - Every launch of the installed `moyai` hands over to the newest of those folders, with `MOYAI_UPGRADED=1` set.
 * - `moyai --upgrade` builds the latest release right away.
 *
 * No release's files are ever replaced, so a Moyai that is running carries on untouched. `MOYAI_AUTO_UPGRADE=false`
 * runs the release you installed and looks for nothing. A checkout, npx and Windows are left alone.
 */
const LATEST = "https://github.com/BerriAI/moyai/releases/latest"
const DAY = 24 * 60 * 60 * 1000
const numbers = version => /^\d+(\.\d+)*$/.test(version ?? "") ? version.split(".").map(Number) : undefined
const versionsIn = home => join(home, "upgrade", "versions")
const launcherIn = folder => join(folder, "node_modules", "@berriai", "moyai", "dist", "moyai.mjs")

/** Whether release `a` is later than `b`. Releases are numbers joined by dots, such as 2026.1230.353. Anything else never is. */
export function newer(a, b) {
  const [x, y] = [numbers(a), numbers(b)]
  if (!x || !y) return false
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  }
  return false
}

/** Whether `here`, the package's `dist`, is in npm's global layout, where the install script puts a release. */
export function installedByScript(here, env = process.env, platform = process.platform) {
  // npx keeps its own copy current, and the install script needs bash.
  return platform !== "win32" && env.npm_command !== "exec" && here.endsWith(sep + join("lib", "node_modules", "@berriai", "moyai", "dist"))
}

/** The names in the upgrades folder, read once so that what is decided and what is done agree. */
function listed(home) {
  const folder = versionsIn(home)
  return existsSync(folder) ? readdirSync(folder) : []
}

/** Of `names`, the releases newer than `release` that an upgrade finished, newest first. A folder gets its name only once it is whole. */
function upgrades(home, release, names) {
  return names
    .filter(version => newer(version, release) && existsSync(launcherIn(join(versionsIn(home), version))))
    .sort((a, b) => newer(a, b) ? -1 : 1)
}

/** The newest release an upgrade installed, when it is newer than `release`. */
export function newestUpgrade(home, release) {
  const [version] = upgrades(home, release, listed(home))
  return version && { version, launcher: launcherIn(join(versionsIn(home), version)) }
}

/**
 * Removes what upgrades left behind: all but the newest two releases, and builds that never finished.
 * The one before the newest stays for a Moyai still running from it.
 */
export function prune(home, release) {
  // A release that finishes while this runs is not in the list, so it is left alone.
  const names = listed(home)
  const keep = upgrades(home, release, names).slice(0, 2)
  for (const name of names) {
    const path = join(versionsIn(home), name)
    try {
      if (name.startsWith("partial-") ? Date.now() - statSync(path).mtimeMs > DAY : !keep.includes(name)) {
        rmSync(path, { recursive: true, force: true })
      }
    } catch {
      // Another launch removed it first.
    }
  }
}

/** Runs another release's launcher in place of this one and ends with its exit code. */
export async function relaunch(launcher, args) {
  // The release it runs cannot tell from its own folder that an upgrade put it there, so it is told.
  const next = spawn(process.execPath, [launcher, ...args], { stdio: "inherit", env: { ...process.env, MOYAI_UPGRADED: "1" } })
  // Ctrl+C reaches the new launcher from the terminal. It decides what that means.
  process.on("SIGINT", () => {})
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => next.kill(signal))
  process.exit(await new Promise(resolve => next.once("exit", code => resolve(code ?? 1))))
}

/** Starts the day's check on its own, so it outlives this launch and never delays it. */
export function checkLater({ home, launcher, upgraded = false, today = new Date().toISOString().slice(0, 10) }) {
  const folder = join(home, "upgrade")
  mkdirSync(folder, { recursive: true })
  try {
    // Only one launch can create the day's file, so launches started together start one check.
    writeFileSync(join(folder, `checked-${today}`), "", { flag: "wx" })
  } catch {
    return
  }
  for (const name of readdirSync(folder)) {
    if (name.startsWith("checked-") && name !== `checked-${today}`) rmSync(join(folder, name), { force: true })
  }
  const log = openSync(join(folder, "upgrade.log"), "w")
  try {
    spawn(process.execPath, [launcher, "--upgrade", "--background"], { detached: true, stdio: ["ignore", log, log], env: { ...process.env, ...(upgraded && { MOYAI_UPGRADED: "1" }) } })
      .on("error", () => {}).unref()
  } finally {
    closeSync(log)
  }
}

/** The latest release's version. Its page redirects to its tag, which needs no API token, and curl follows your proxy settings. */
function latestRelease() {
  const { status, stdout } = spawnSync("curl", ["-fsSLI", "-o", "/dev/null", "-w", "%{url_effective}", "--max-time", "20", LATEST], { encoding: "utf8" })
  return status === 0 ? stdout.match(/\/tag\/v([^/\s]+)$/)?.[1] : undefined
}

/** `moyai --upgrade`: builds the latest release, when it is newer, for the next launch to run. Returns the exit code. */
export function upgrade({ home, release, here, managed, auto = true }) {
  if (!managed) {
    console.error("Only a release installed with scripts/install-local.sh upgrades itself. In a checkout, pull the new code.")
    return 1
  }
  const latest = latestRelease()
  if (!latest) {
    console.error("Could not reach GitHub to look for a newer release.")
    return 1
  }
  if (!newer(latest, release)) {
    console.log(`Moyai ${release} is the latest release.`)
    return 0
  }
  const folder = versionsIn(home)
  const target = join(folder, latest)
  mkdirSync(folder, { recursive: true })
  if (!existsSync(launcherIn(target))) {
    const partial = mkdtempSync(join(folder, "partial-"))
    try {
      const { status } = spawnSync("bash", [join(here, "install-local.sh"), `v${latest}`, "--into", partial], { stdio: "inherit" })
      if (status !== 0) return status ?? 1
      // Renaming fails when another build got there first, and that one is just as good.
      try { renameSync(partial, target) } catch {}
    } finally {
      rmSync(partial, { recursive: true, force: true })
    }
  }
  console.log(auto
    ? `Moyai ${latest} is ready. It starts the next time you run moyai.`
    : `Moyai ${latest} is ready. You stay on ${release} until MOYAI_AUTO_UPGRADE=false is removed.`)
  return 0
}
