// Run inside a disposable runner image. This exercises real Linux apps and
// MCP over HTTP without model calls or any external accounts.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import Fastify from "fastify"
import { WebSocket } from "ws"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Capture } from "../dist/computer/capture.js"
import { Display } from "../dist/computer/display.js"
import { registerComputer } from "../dist/computer/routes.js"

async function eventually(read, condition) {
  const deadline = Date.now() + 10_000
  do {
    const value = await read()
    if (condition(value)) return value
    await delay(100)
  } while (Date.now() < deadline)
  assert.fail("Desktop state did not converge")
}

it("clears stale display files before launching Xvfb and closes it cleanly", async t => {
  const lock = "/tmp/.X99-lock"
  const socket = "/tmp/.X11-unix/X99"
  const missing = { code: "ENOENT" }
  const deadPid = 0x7fffffff
  assert.throws(() => process.kill(deadPid, 0), { code: "ESRCH" })
  const bin = await mkdtemp(join(tmpdir(), "xvfb-start-"))
  const path = process.env.PATH
  t.after(async () => {
    process.env.PATH = path
    await rm(bin, { recursive: true, force: true })
  })
  await writeFile(lock, `${deadPid}\n`, { flag: "wx" })
  t.after(() => rm(lock, { force: true }))
  await mkdir("/tmp/.X11-unix", { recursive: true, mode: 0o1777 })
  await writeFile(socket, "stale", { flag: "wx" })
  t.after(() => rm(socket, { force: true }))
  await writeFile(join(bin, "Xvfb"),
    `#!/bin/sh\nset -eu\ntest ! -e ${lock}\ntest ! -e ${socket}\nexec /usr/bin/Xvfb "$@"\n`, { mode: 0o700 })
  process.env.PATH = bin + ":" + path
  const display = await Display.start()
  try {
    assert.match(await display.run("xdpyinfo"), /name of display:\s+:99/)
    assert.notEqual((await readFile(lock, "utf8")).trim(), String(deadPid))
    assert.ok((await stat(socket)).isSocket())
  } finally {
    await display.close()
  }
  await assert.rejects(stat(lock), missing)
  await assert.rejects(stat(socket), missing)
})

it("publishes footage if the recorder exits before reporting readiness", async t => {
  const display = await Display.start()
  t.after(() => display.close())
  // Record a short, real clip while suppressing the encoder's progress pipe.
  await writeFile(join(display.dir, "ffmpeg"), '#!/bin/sh\nexec /usr/bin/ffmpeg -t 0.3 "$@" >/dev/null\n', { mode: 0o700 })
  display.env.PATH = display.dir + ":" + display.env.PATH
  const capture = new Capture(display, () => {})
  await assert.rejects(capture.start("agent"), /record/i)
  assert.equal(capture.recording, false)
  const saved = await capture.files.list()
  assert.equal(saved.length, 1)
  assert.deepEqual(await readdir(join(display.dir, "captures")), [saved[0].id + ".mp4"])
  assert.match(capture.recordingError, /partial/)

  // A header without video should never become a second download.
  await writeFile(join(display.dir, "ffmpeg"), '#!/bin/sh\nfor file do :; done\nprintf header > "$file"\n')
  await assert.rejects(capture.start("agent"), /record/i)
  assert.deepEqual(await capture.files.list(), saved)
  assert.deepEqual(await readdir(join(display.dir, "captures")), [saved[0].id + ".mp4"])
})

it("keeps the original clips and removes unfinished output when joining fails", async t => {
  const display = await Display.start()
  t.after(() => display.close())
  const capture = new Capture(display, () => {})
  await capture.start("agent")
  await capture.pause()
  await capture.endPause("resume")
  await capture.pause()
  // Fail only the join, after writing to FFmpeg's output (the last argument).
  await writeFile(join(display.dir, "ffmpeg"), '#!/bin/sh\nfor file do :; done\nprintf partial > "$file"\nexit 42\n', { mode: 0o700 })
  display.env.PATH = display.dir
  const paths = await capture.stop()
  assert.equal(capture.recording, false)
  assert.match(capture.recordingError, /separate/)
  const saved = await capture.files.list()
  assert.deepEqual(saved.map(f => f.kind), ["recording", "recording"])
  const names = saved.map(f => f.id + ".mp4")
  assert.deepEqual(paths, names.map(name => join(display.dir, "captures", name)))
  assert.deepEqual((await readdir(join(display.dir, "captures"))).sort(), names.sort())
  for (const path of paths) assert.equal((await readFile(path)).toString("ascii", 4, 8), "ftyp")
})

it("operates a shared browser and editor, pauses for handoff and discards a recycled desktop", async t => {
  let submissions = 0
  const page = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8")
    if (req.url.split("?")[0] === "/submit") {
      submissions++
      return res.end("<h1>Received</h1>")
    }
    res.end(`<title>Demo</title><form action="/submit"><label>Order<input></label>
      <button>Submit</button></form><p style="margin-top:150vh">Footer</p>`)
  }).listen(0, "localhost")
  await once(page, "listening")
  t.after(() => page.close())
  const url = `http://localhost:${page.address().port}/`
  const app = Fastify()
  const computer = registerComputer(app)
  const base = await app.listen({ port: 0, host: "localhost" })
  const computerKey = randomUUID()
  const headers = { "x-moyai-computer": computerKey }
  async function startTurn() {
    const local = computer.begin({ computerKey, writerEpoch: 1 }, new AbortController().signal)
    const client = new Client({ name: "smoke", version: "1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(local.url), {
      requestInit: { headers: { authorization: "Bearer " + local.token } },
    }))
    return client
  }
  let client = await startTurn()
  t.after(async () => {
    await computer.end()
    await client.close()
    await app.close()
  })
  const call = (name, args) => client.callTool({ name, arguments: args })
  const tool = async (name, action, args) => {
    const result = await call(name, { action, ...args })
    assert.ok(!result.isError, `${name}.${action} failed`)
    return result.content[0].text
  }
  const browser = (action, args) => tool("browser", action, args)
  const desktop = (action, args) => tool("desktop", action, { app: "mousepad", ...args })
  const state = async () => (await app.inject({ url: "/computer", headers })).json()
  const command = payload => app.inject({ method: "POST", url: "/computer", headers, payload })
  const clientId = randomUUID()

  await t.test("lazy launch, stable refs, Unicode, tabs, history and scroll", async () => {
    assert.equal((await state()).running, false)
    const tree = await browser("navigate", { url })
    const ref = tree.match(/textbox .*?\[ref=((?:f\d+)?e\d+)\]/)?.[1]
    assert.ok(ref)
    assert.match(await browser("fill", { ref, value: "Atlas café 東京" }), /Atlas café 東京/)
    await browser("scroll", { value: "down" })
    await browser("new_tab", { url: url + "second" })
    assert.match(await browser("switch_tab", { tab: 1 }), /Atlas café 東京/)
    await browser("switch_tab", { tab: 2 })
    await browser("close_tab")
    await browser("navigate", { url: url + "third" })
    assert.match(await browser("back"), /Demo/)
    assert.equal(submissions, 0)
  })

  await t.test("exclusive control, pause, answer exactly once and require a fresh observation", async () => {
    await tool("capture", "start_recording")
    await delay(1000)
    const handoff = call("request_handoff", { reason: "Check the order", signIn: true })
    const { request } = await eventually(state, s => s.request)
    assert.ok(computer.busy)
    assert.equal((await command({ action: "screenshot" })).statusCode, 409)
    assert.equal((await call("capture", { action: "inspect" })).isError, true)
    const stream = `${base.replace(/^http/, "ws")}/computer/stream?mode=control&epoch=1&clientId=`
    const owner = new WebSocket(stream + clientId, { headers })
    const [hello] = await once(owner, "message")
    assert.match(hello.toString(), /^RFB /)
    const other = new WebSocket(stream + randomUUID(), { headers })
    assert.equal((await once(other, "close"))[0], 1008)
    assert.equal((await command({ action: "release", clientId: randomUUID() })).statusCode, 409)
    assert.equal((await command({ action: "paste", clientId: randomUUID(), text: "example" })).statusCode, 409)
    assert.equal((await command({ action: "release", clientId })).statusCode, 200)
    assert.equal((await state()).request.id, request.id)
    const answer = { action: "confirm", requestId: request.id, clientId }
    assert.equal((await command(answer)).statusCode, 200)
    assert.equal((await command(answer)).statusCode, 409)
    assert.match((await handoff).content[0].text, /explicitly confirmed.*I’m signed in/)
    assert.equal((await call("browser", { action: "press", value: "Enter" })).isError, true)
    assert.equal(submissions, 0)
    const snapshot = await browser("snapshot")
    const ref = snapshot.match(/button .*?\[ref=((?:f\d+)?e\d+)\]/)?.[1]
    assert.ok(ref)
    await browser("click", { ref })
    assert.equal(submissions, 1)
    await delay(900)
    await tool("capture", "stop_recording")
    await tool("capture", "screenshot")
    const { media } = await state()
    assert.deepEqual(media.map(item => item.kind), ["recording", "screenshot"])
    // Only published IDs can resolve a path, even inside a valid session.
    for (const id of [randomUUID(), media[0].id + ".mp4", encodeURIComponent("../" + media[0].id)]) {
      assert.equal((await app.inject({ url: "/computer/media/" + id, headers })).statusCode, 404)
    }
    for (const item of media) {
      const result = await app.inject({ url: "/computer/media/" + item.id, headers })
      assert.equal(result.statusCode, 200)
      assert.ok(result.rawPayload.length > 1000)
      assert.equal(result.headers["content-type"], item.kind === "recording" ? "video/mp4" : "image/png")
      if (item.kind !== "recording") continue
      const bytes = result.rawPayload
      const read = range => app.inject({ url: "/computer/media/" + item.id, headers: { ...headers, range } })
      assert.equal(result.headers["accept-ranges"], "bytes")
      const head = await app.inject({ method: "HEAD", url: "/computer/media/" + item.id, headers })
      assert.equal(Number(head.headers["content-length"]), bytes.length)
      assert.equal(head.rawPayload.length, 0)
      for (const [range, start, end] of [
        ["bytes=0-1", 0, 1],
        ["bytes=100-", 100, bytes.length - 1],
        ["bytes=-16", bytes.length - 16, bytes.length - 1],
      ]) {
        const part = await read(range)
        assert.equal(part.statusCode, 206)
        assert.equal(part.headers["content-range"], `bytes ${start}-${end}/${bytes.length}`)
        assert.equal(Number(part.headers["content-length"]), end - start + 1)
        assert.deepEqual(part.rawPayload, bytes.subarray(start, end + 1))
      }
      const pastEnd = await read(`bytes=${bytes.length}-`)
      assert.equal(pastEnd.statusCode, 416)
      assert.equal(pastEnd.headers["content-range"], `bytes */${bytes.length}`)
      assert.equal((await read("bytes=0-1,8-9")).statusCode, 200)
    }
  })

  await t.test("a regular handoff confirms continuation without claiming sign-in", async () => {
    const handoff = call("request_handoff", { reason: "Review the order" })
    const { request } = await eventually(state, s => s.request)
    assert.equal(request.signIn, false)
    const answer = await command({ action: "confirm", requestId: request.id, clientId })
    assert.equal(answer.statusCode, 200)
    assert.match((await handoff).content[0].text, /explicitly confirmed.*Done, continue/)
    await browser("snapshot")
  })

  await t.test("an unanswered handoff expires and the agent can inspect the desktop", async t => {
    const previous = process.env.MOYAI_HANDOFF_TIMEOUT_MS
    process.env.MOYAI_HANDOFF_TIMEOUT_MS = "1000"
    t.after(() => {
      if (previous === undefined) delete process.env.MOYAI_HANDOFF_TIMEOUT_MS
      else process.env.MOYAI_HANDOFF_TIMEOUT_MS = previous
    })
    const handoff = call("request_handoff", { reason: "Check the screen" })
    await eventually(state, s => s.request)
    const result = await handoff
    assert.equal(result.isError, undefined)
    assert.match(result.content[0].text, /timed out.*Desktop control returned.*Inspect the screen/)
    assert.equal((await state()).request, null)
    await browser("snapshot")
  })

  await t.test("taking control early still requires an explicit handoff answer", async t => {
    const url = base.replace(/^http/, "ws") + "/computer/stream?mode=control&epoch=1&clientId=" + clientId
    const owner = new WebSocket(url, { headers })
    t.after(() => owner.terminate())
    await once(owner, "message")
    const handoff = call("request_handoff", {})
    const { request } = await eventually(state, s => s.request)
    assert.equal(request.reason, "Review the desktop before continuing.")
    assert.equal((await command({ action: "release", clientId })).statusCode, 200)
    assert.equal((await state()).request.id, request.id)
    assert.equal((await call("browser", { action: "snapshot" })).isError, true)
    await command({ action: "confirm", requestId: request.id, clientId })
    assert.match((await handoff).content[0].text, /explicitly confirmed/)
    await browser("snapshot")
  })

  await t.test("OCU sees real editor input on the same desktop", async () => {
    await desktop("open_editor")
    await eventually(() => desktop("list_apps"), list => /mousepad/i.test(list))
    await desktop("get_app_state")
    await desktop("type_text", { text: "Atlas 37" })
    await eventually(() => desktop("get_app_state"), tree => tree.includes("Atlas 37"))
  })

  await t.test("immediate stop saves a clip and cancellation never restarts private capture", async () => {
    const before = (await state()).media.length
    await tool("capture", "start_recording")
    await tool("capture", "stop_recording")
    assert.equal((await state()).media.length, before + 1)
    await tool("capture", "start_recording")
    const pending = call("request_handoff", { reason: "Review the screen", signIn: true })
    const { request } = await eventually(state, s => s.request)
    const cancelled = await command({ action: "cancel", requestId: request.id, clientId })
    assert.equal(cancelled.statusCode, 200)
    assert.match((await pending).content[0].text, /cancelled/)
    const after = await state()
    assert.equal(after.recording, false)
    assert.equal(after.media.length, before + 2)
    assert.equal(after.request, null)
  })

  await t.test("ending a turn publishes an agent clip and leaves manual recording alone", async () => {
    const before = (await state()).media.length
    await tool("capture", "inspect")
    await tool("capture", "start_recording")
    await computer.end()
    await client.close()
    const after = await state()
    assert.equal(after.recording, false)
    assert.equal(after.media.length, before + 1)
    assert.equal(after.media.at(-1).kind, "recording")
    assert.equal(computer.busy, false)

    await command({ action: "record" })
    client = await startTurn()
    await computer.end()
    await client.close()
    assert.equal((await state()).recording, true)
    await command({ action: "stop" })
    assert.equal((await state()).media.length, before + 2)
    client = await startTurn()
  })

  await t.test("a failed restart saves the earlier clip before returning control", async t => {
    const before = (await state()).media.length
    await tool("capture", "start_recording")
    const pending = call("request_handoff", { reason: "Check the screen" })
    const { request } = await eventually(state, s => s.request)
    let duringRestart
    t.mock.method(Capture.prototype, "resume", async () => {
      duringRestart = (await state()).request
      throw new Error("Encoder unavailable")
    })
    const response = await command({ action: "confirm", requestId: request.id, clientId })
    assert.deepEqual(duringRestart, request)
    assert.equal(response.statusCode, 200)
    assert.match((await pending).content[0].text, /explicitly confirmed/)
    const after = await state()
    assert.equal(after.request, null)
    assert.equal(after.recording, false)
    assert.equal(after.media.length, before + 1)
    assert.match(after.recordingError, /resume/)
    await browser("snapshot")
  })

  await t.test("cancelling an empty clip unblocks the user and the agent", async t => {
    await tool("capture", "start_recording")
    const pending = call("request_handoff", { reason: "Check the screen" })
    const { request } = await eventually(state, s => s.request)
    t.mock.method(Capture.prototype, "stop", async () => { throw new Error("No frames") })
    const response = await command({ action: "cancel", requestId: request.id, clientId })
    assert.equal(response.statusCode, 200)
    assert.match((await pending).content[0].text, /cancelled/)
    const after = await state()
    assert.equal(after.request, null)
    assert.equal(after.recording, false)
    assert.match(after.recordingError, /save/)
  })

  await t.test("an interrupted request and a warm reset leave no pending control or media", async () => {
    const pending = call("request_handoff", { reason: "Wait for the user" })
    await eventually(state, s => s.request)
    await computer.end()
    await pending
    await eventually(state, s => !s.request)
    assert.equal(computer.busy, false)
    await computer.reset()
    assert.equal((await app.inject({ url: "/computer", headers })).statusCode, 403)
    computer.begin({ computerKey: randomUUID(), writerEpoch: 1 }, new AbortController().signal)
    assert.equal((await app.inject({ url: "/computer", headers })).statusCode, 403)
  })
})
