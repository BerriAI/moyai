import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { test, type TestContext } from "node:test"

const bundle = resolve(process.env.MOYAI_PACKAGED_APP ?? "release/mac-arm64/Moyai.app")

async function temporary(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "moyai-packaged-"))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  return directory
}

/** Runs the app until it asks the server for a page or exits. */
async function launch(t: TestContext, app: string, args: string[] = []) {
  const opened = Promise.withResolvers<"opened">()
  const server = createServer((_request, response) => { response.end("<title>Moyai</title>"); opened.resolve("opened") })
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready))
  const child = spawn(join(app, "Contents/MacOS", basename(bundle, ".app")), args, {
    env: { ...process.env, MOYAI_DESKTOP_USER_DATA: await temporary(t), MOYAI_DESKTOP_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    stdio: ["ignore", "ignore", "pipe"],
  })
  let log = ""
  child.stderr.on("data", chunk => { log += chunk })
  const exited = new Promise<string>(done => child.once("close", (code, signal) => done(`exited: ${signal ?? code}`)))
  t.after(async () => { child.kill("SIGKILL"); await exited; server.close(); server.closeAllConnections() })
  return { result: await Promise.race([opened.promise, exited]), log: () => log }
}

test("the packaged app opens and ignores remote debugging flags", { timeout: 60_000 }, async t => {
  const app = await launch(t, bundle, ["--remote-debugging-port=0"])
  assert.equal(app.result, "opened", app.log())
  assert.doesNotMatch(app.log(), /DevTools listening/)
})

test("the packaged app refuses to run modified code", { timeout: 60_000 }, async t => {
  const copy = join(await temporary(t), basename(bundle))
  await cp(bundle, copy, { recursive: true, verbatimSymlinks: true })
  const archive = join(copy, "Contents/Resources/app.asar")
  const code = await readFile(archive, "latin1")
  const modified = code.replaceAll("use strict", "use strixt")
  assert.notEqual(modified, code)
  await writeFile(archive, modified, "latin1")
  const app = await launch(t, copy)
  assert.notEqual(app.result, "opened")
  assert.match(app.log(), /ASAR Integrity Violation/)
})
