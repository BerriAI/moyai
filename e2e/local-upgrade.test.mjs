import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "node:test"
import { applyStaged, checkLater, installPrefix, newer, othersRunning, staged } from "../scripts/local/upgrade.mjs"

function folder(t) {
  const path = mkdtempSync(join(tmpdir(), "moyai-upgrade-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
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

test("only a global install by the install script upgrades itself", () => {
  const dist = "/home/me/.local/lib/node_modules/@berriai/moyai/dist"
  assert.equal(installPrefix(dist, {}, "linux"), "/home/me/.local")
  assert.equal(installPrefix(dist, { npm_command: "exec" }, "linux"), undefined)
  assert.equal(installPrefix(dist, {}, "win32"), undefined)
  assert.equal(installPrefix("/project/node_modules/@berriai/moyai/dist", {}, "linux"), undefined)
})

test("the newest waiting package is kept and older ones are removed", t => {
  const dir = folder(t)
  for (const version of ["2026.1230.300", "2026.1230.360", "2026.1230.355"]) writeFileSync(join(dir, `berriai-moyai-${version}.tgz`), "")
  writeFileSync(join(dir, "checked"), "")
  assert.deepEqual(staged(dir, "2026.1230.353"), { version: "2026.1230.360", file: join(dir, "berriai-moyai-2026.1230.360.tgz") })
  assert.deepEqual(readdirSync(dir).sort(), ["berriai-moyai-2026.1230.360.tgz", "checked"])
  assert.equal(staged(dir, "2026.1230.360"), undefined)
  assert.deepEqual(readdirSync(dir), ["checked"])
  assert.equal(staged(join(dir, "missing"), "2026.1230.353"), undefined)
})

test("a waiting package is installed under the same folder, then removed", t => {
  const home = folder(t)
  const commands = join(home, "commands")
  mkdirSync(commands)
  mkdirSync(join(home, "upgrade"))
  const record = join(home, "npm-arguments")
  writeFileSync(join(commands, "npm"), `#!/bin/sh\necho "$@" > "${record}"\nexit "$(cat "${home}/npm-exit")"\n`, { mode: 0o700 })
  const path = process.env.PATH
  process.env.PATH = commands + delimiter + path
  t.after(() => { process.env.PATH = path })
  const file = join(home, "upgrade", "berriai-moyai-2026.1230.360.tgz")

  writeFileSync(file, "")
  writeFileSync(join(home, "npm-exit"), "0")
  assert.equal(applyStaged({ home, prefix: "/prefix", here: "/prefix/lib/node_modules/@berriai/moyai/dist", release: "2026.1230.353" }), "2026.1230.360")
  assert.equal(readFileSync(record, "utf8").trim(), `install --global --prefix /prefix --no-audit --no-fund --loglevel=error ${file}`)
  assert.equal(existsSync(file), false)

  // A failed install is not tried again on every launch.
  writeFileSync(file, "")
  writeFileSync(join(home, "npm-exit"), "1")
  assert.equal(applyStaged({ home, prefix: "/prefix", here: "/prefix/lib/node_modules/@berriai/moyai/dist", release: "2026.1230.353" }), undefined)
  assert.equal(existsSync(file), false)
  assert.equal(applyStaged({ home, prefix: "/prefix", here: "/prefix/lib/node_modules/@berriai/moyai/dist", release: "2026.1230.353" }), undefined)
})

test("the check for a newer release starts once a day", async t => {
  const home = folder(t)
  const ran = join(home, "ran")
  const launcher = join(home, "launcher.mjs")
  writeFileSync(launcher, `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(ran)}, process.argv.slice(2).join(" ") + "\\n")\n`)
  const runs = async count => {
    for (let tries = 0; tries < 100 && (!existsSync(ran) || readFileSync(ran, "utf8").split("\n").length - 1 < count); tries++) await sleep(50)
    return readFileSync(ran, "utf8")
  }
  checkLater({ home, launcher })
  assert.equal(await runs(1), "--upgrade --background\n")
  checkLater({ home, launcher })
  await sleep(300)
  assert.equal(await runs(1), "--upgrade --background\n")
  const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000)
  utimesSync(join(home, "upgrade", "checked"), yesterday, yesterday)
  checkLater({ home, launcher })
  assert.equal(await runs(2), "--upgrade --background\n--upgrade --background\n")
})

test("a waiting package is left alone while another Moyai runs from the install", async t => {
  const home = folder(t)
  const prefix = join(home, "prefix")
  const here = join(prefix, "lib/node_modules/@berriai/moyai/dist")
  mkdirSync(here, { recursive: true })
  mkdirSync(join(home, "upgrade"))
  const file = join(home, "upgrade", "berriai-moyai-2026.1230.360.tgz")
  writeFileSync(file, "")
  assert.equal(othersRunning(prefix, here), false)

  writeFileSync(join(here, "runner.mjs"), "process.stdout.write('up'); setInterval(() => {}, 1000)\n")
  const other = spawn(process.execPath, [join(here, "runner.mjs")], { stdio: ["ignore", "pipe", "ignore"] })
  t.after(() => other.kill())
  await once(other.stdout, "data")
  assert.equal(othersRunning(prefix, here), true)
  assert.equal(applyStaged({ home, prefix, here, release: "2026.1230.353" }), undefined)
  assert.equal(existsSync(file), true)

  other.kill()
  await once(other, "exit")
  assert.equal(othersRunning(prefix, here), false)
})

test("a launch does not install while another one is installing", t => {
  const home = folder(t)
  mkdirSync(join(home, "upgrade", "installing"), { recursive: true })
  const file = join(home, "upgrade", "berriai-moyai-2026.1230.360.tgz")
  writeFileSync(file, "")
  assert.equal(applyStaged({ home, prefix: join(home, "prefix"), here: join(home, "prefix/dist"), release: "2026.1230.353" }), undefined)
  assert.equal(existsSync(file), true)
})
