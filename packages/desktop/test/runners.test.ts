import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { LocalRunners } from "../src/local/runners"

const key = (letter: string) => letter.repeat(32)

/** A runner that takes a moment to start, answers every request, and writes down each process that ran. */
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "moyai-runners-"))
  await mkdir(join(root, "runtime/bin"), { recursive: true })
  await writeFile(join(root, "runtime/bin/moyai-runner"), `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(join(root, "pids"))}, process.pid + "\\n")
setTimeout(() => {
  const server = require("node:http").createServer((_, response) => response.end("{}"))
  server.listen(0, "127.0.0.1", () => console.log("listening on http://127.0.0.1:" + server.address().port))
}, 300)
`)
  await chmod(join(root, "runtime/bin/moyai-runner"), 0o755)
  const active: boolean[] = []
  const runners = new LocalRunners({ runtime: join(root, "runtime"), root: join(root, "state"), home: root, callbackUrl: () => "http://127.0.0.1:1", onActive: value => active.push(value) })
  t.after(async () => { await runners.close(); await rm(root, { recursive: true, force: true }) })
  const pids = async () => (await readFile(join(root, "pids"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(Number)
  const alive = async () => (await pids()).filter(pid => { try { process.kill(pid, 0); return true } catch { return false } })
  const serve = (accessKey = key("a"), stream = new PassThrough()) => ({ stream, done: runners.serve({ sandboxId: "local-one", folder: null, accessKey }, stream) })
  return { runners, active, pids, alive, serve }
}

test("requests that arrive together with a new key share one new runner", async t => {
  const { pids, alive, serve } = await setup(t)
  await serve().done
  await Promise.all([serve(key("b")).done, serve(key("b")).done, serve(key("b")).done])
  assert.equal((await pids()).length, 2)
  assert.equal((await alive()).length, 1)
})

test("a connection that drops while its runner starts is not counted as active", async t => {
  const { active, serve } = await setup(t)
  const { stream, done } = serve()
  await delay(50)
  stream.destroy()
  await done
  assert.deepEqual(active, [])
})

test("closing stops a runner that is still starting and refuses new ones", async t => {
  const { runners, pids, alive, serve } = await setup(t)
  const early = serve()
  for (let i = 0; !(await pids()).length; i++) { assert.ok(i < 100); await delay(20) }
  await runners.close()
  await early.done
  const late = serve()
  await late.done
  assert.match(String(late.stream.read()), /^HTTP\/1\.1 503 [\s\S]*is closing/)
  assert.equal((await pids()).length, 1)
  assert.deepEqual(await alive(), [])
})

test("a request that was waiting does not bring a deleted session back", async t => {
  const { runners, pids, alive, serve } = await setup(t)
  await serve().done
  const removed = runners.release("local-one")
  const waiting = serve()
  await Promise.all([removed, waiting.done])
  assert.match(String(waiting.stream.read()), /^HTTP\/1\.1 503 [\s\S]*was deleted/)
  assert.equal((await pids()).length, 1)
  assert.deepEqual(await alive(), [])
})

test("an abandoned request does not start a runner again after everything was stopped", async t => {
  const { runners, pids, alive, serve } = await setup(t)
  await serve().done
  // Someone else signs in: the old connection and its streams are gone, then all runners stop.
  const stopping = runners.stopAll()
  const waiting = serve()
  waiting.stream.destroy()
  await Promise.all([stopping, waiting.done])
  await delay(500)
  assert.equal((await pids()).length, 1)
  assert.deepEqual(await alive(), [])
})
