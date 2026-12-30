import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "node:test"
import { checkLater, installedByScript, installedByUpgrade, newer, newestUpgrade, prune } from "../scripts/local/upgrade.mjs"

function folder(t) {
  const path = mkdtempSync(join(tmpdir(), "moyai-upgrade-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
const versions = home => join(home, "upgrade", "versions")
const launcher = (home, version) => join(versions(home), version, "node_modules/@berriai/moyai/dist/moyai.mjs")
function add(home, version) {
  mkdirSync(join(launcher(home, version), ".."), { recursive: true })
  writeFileSync(launcher(home, version), "")
}

test("a release is newer only when its numbers are later", () => {
  assert.equal(newer("2026.1230.354", "2026.1230.353"), true)
  assert.equal(newer("2027.101.400", "2026.1231.399"), true)
  assert.equal(newer("2026.1230.353", "2026.1230.353"), false)
  assert.equal(newer("2026.1229.900", "2026.1230.1"), false)
  // A test build or a checkout's version is not a release, so it never upgrades.
  assert.equal(newer("2026.1230.354", "0.0.0-test"), false)
  assert.equal(newer("2026.1230.354", "dev"), false)
  assert.equal(newer(undefined, "2026.1230.353"), false)
})

test("only a release from the install script or an upgrade keeps itself current", () => {
  const dist = "/home/me/.local/lib/node_modules/@berriai/moyai/dist"
  assert.equal(installedByScript(dist, {}, "linux"), true)
  assert.equal(installedByScript(dist, { npm_command: "exec" }, "linux"), false)
  assert.equal(installedByScript(dist, {}, "win32"), false)
  assert.equal(installedByScript("/project/node_modules/@berriai/moyai/dist", {}, "linux"), false)

  assert.equal(installedByUpgrade("/home/me/.moyai/upgrade/versions/2026.1230.360/node_modules/@berriai/moyai/dist"), true)
  assert.equal(installedByUpgrade("/project/node_modules/@berriai/moyai/dist"), false)
  assert.equal(installedByUpgrade(dist), false)
})

test("a launch hands over to the newest whole release an upgrade added", t => {
  const home = folder(t)
  assert.equal(newestUpgrade(home, "2026.1230.353"), undefined)
  for (const version of ["2026.1230.300", "2026.1230.360", "2026.1230.355"]) add(home, version)
  // A build that has not finished has no release for a name, and a release's folder may be empty.
  mkdirSync(join(versions(home), "partial-abc", "node_modules/@berriai/moyai/dist"), { recursive: true })
  mkdirSync(join(versions(home), "2026.1230.999"))
  assert.deepEqual(newestUpgrade(home, "2026.1230.353"), { version: "2026.1230.360", launcher: launcher(home, "2026.1230.360") })
  assert.equal(newestUpgrade(home, "2026.1230.360"), undefined)
})

test("the newest two upgrades are kept and the rest removed", t => {
  const home = folder(t)
  prune(home, "2026.1230.353")
  for (const version of ["2026.1230.300", "2026.1230.355", "2026.1230.360", "2026.1230.370"]) add(home, version)
  mkdirSync(join(versions(home), "partial-new"))
  mkdirSync(join(versions(home), "partial-old"))
  const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000)
  utimesSync(join(versions(home), "partial-old"), yesterday, yesterday)
  prune(home, "2026.1230.353")
  assert.deepEqual(readdirSync(versions(home)).sort(), ["2026.1230.360", "2026.1230.370", "partial-new"])
  // Installing a newer release by hand leaves the older upgrades with nothing to do.
  prune(home, "2026.1230.380")
  assert.deepEqual(readdirSync(versions(home)), ["partial-new"])
})

test("the check for a newer release starts once a day, however many launches there are", async t => {
  const home = folder(t)
  const ran = join(home, "ran")
  const script = join(home, "launcher.mjs")
  writeFileSync(script, `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(ran)}, process.argv.slice(2).join(" ") + "\\n")\n`)
  const runs = async count => {
    for (let tries = 0; tries < 100 && (!existsSync(ran) || readFileSync(ran, "utf8").split("\n").length - 1 < count); tries++) await sleep(50)
    return readFileSync(ran, "utf8")
  }
  for (let launch = 0; launch < 5; launch++) checkLater({ home, launcher: script, today: "2026-12-30" })
  assert.equal(await runs(1), "--upgrade --background\n")
  await sleep(300)
  assert.equal(await runs(1), "--upgrade --background\n")
  checkLater({ home, launcher: script, today: "2026-12-31" })
  assert.equal(await runs(2), "--upgrade --background\n--upgrade --background\n")
  assert.deepEqual(readdirSync(join(home, "upgrade")).sort(), ["checked-2026-12-31", "upgrade.log"])
})
