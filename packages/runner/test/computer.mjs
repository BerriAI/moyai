// Run inside a disposable runner image. This exercises real Linux apps and
// MCP over HTTP without model calls or any external accounts.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import Fastify from "fastify"
import websocket from "@fastify/websocket"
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

it("reaps a detached sign-in browser before deleting the terminal home", async t => {
  // Replace only the interactive CLI so the offline test reaches Chromium.
  const launch = Display.prototype.launch
  t.mock.method(Display.prototype, "launch", function (name, args, cwd) {
    if (args.at(-1) === "/usr/local/bin/claude") {
      args = [...args.slice(0, -1), "sh", "-c",
        'id -u > /workspace/cli.uid; touch "$HOME/profile"; ' +
        'setsid "$BROWSER" --no-first-run --disable-dev-shm-usage about:blank & echo $! > /workspace/browser.pid; wait']
    }
    return launch.call(this, name, args, cwd)
  })
  t.after(() => Promise.all(["cli.uid", "browser.pid"].map(name => rm("/workspace/" + name, { force: true }))))
  const isolated = process.env.MOYAI_ISOLATE_HARNESS === "true"
  const exec = promisify(execFile)
  const home = () => exec("/usr/local/bin/moyai-agent-isolation", ["subscription", "exec", "/usr/bin/find", "/home/moyai-subscription", "-mindepth", "1"])
  const display = await Display.start({ command: "claude", workspace: "/workspace" })
  let pid
  try {
    await eventually(() => display.run("xdotool", "search", "--onlyvisible", "--class", "chromium")
      .catch(() => ""), Boolean)
    pid = Number(await readFile("/workspace/browser.pid", "utf8"))
    assert.ok(pid > 1)
    if (isolated) {
      // The CLI and its browser run under their own UID, away from the runner and the agent.
      assert.equal((await readFile("/workspace/cli.uid", "utf8")).trim(), "1002")
      assert.match(await readFile(`/proc/${pid}/status`, "utf8"), /Uid:\t1002\t1002\t1002\t1002/)
      assert.throws(() => process.kill(pid, 0), { code: "EPERM" })
      await assert.rejects(readdir("/home/moyai-subscription"), { code: "EACCES" })
      assert.match((await home()).stdout, /\/home\/moyai-subscription\/profile/)
    } else {
      process.kill(pid, 0)
    }
  } finally {
    await display.close()
  }
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
  await assert.rejects(readdir(display.dir), { code: "ENOENT" })
  // The helper recreates the empty temporary directory for each command.
  if (isolated) assert.equal((await home()).stdout, "/home/moyai-subscription/tmp\n")
})

it("finishes closing the display when the subscription account cannot be cleared", { skip: process.env.MOYAI_ISOLATE_HARNESS !== "true" }, async t => {
  const display = await Display.start({ command: "codex", workspace: "/workspace" })
  const reset = Display.prototype.resetTerminal
  t.mock.method(Display.prototype, "resetTerminal", async () => { throw new Error("Could not clear the subscription UID and home.") })
  const closed = display.close()
  const result = await Promise.race([closed.then(() => "closed", error => error.message), delay(8_000, "hung")])
  // The next session clears whatever the failed reset left behind.
  await reset.call(display)
  assert.equal(result, "Could not clear the subscription UID and home.")
  await assert.rejects(readdir(display.dir), { code: "ENOENT" })
})

it("never starts a program from desktop input to the window manager", async () => {
  // The agent and the subscription CLI can send input to a desktop whose window manager runs as the runner.
  const display = await Display.start()
  try {
    const programs = async () => (await promisify(execFile)("ps", ["-eo", "pid=,ppid=,comm="])).stdout.split("\n")
      .map(line => line.trim().split(/\s+/)).filter(([, , name]) => name && name !== "ps" && name !== "xdotool")
    const before = await programs()
    // The desktop's own browser keeps starting helper processes.
    const browser = new Set(before.filter(([, , name]) => name === "chromium").map(([pid]) => pid))
    // Uncover the desktop, then open the window manager's own menu.
    await display.run("xdotool", "search", "--onlyvisible", "--class", "chromium", "windowunmap", "%@")
    await delay(500)
    await display.run("xdotool", "mousemove", "400", "300", "click", "3")
    await delay(500)
    await display.run("xdotool", "key", "Down", "Return")
    await display.run("xdotool", "key", "super+e", "Print", "alt+Print")
    await delay(1_500)
    const known = new Set(before.map(([pid]) => pid))
    assert.deepEqual((await programs()).filter(([pid, parent]) => !known.has(pid) && !browser.has(parent)), [])
  } finally {
    await display.close()
  }
})

it("keeps the desktop browser off the runner account and open across agent resets", { skip: process.env.MOYAI_ISOLATE_HARNESS !== "true" }, async t => {
  const exec = promisify(execFile)
  const { control, resetAgent } = await import("../dist/agent-isolation.js")
  const upload = `/workspace/upload-${randomUUID()}.txt`
  const saved = `/workspace/saved-${randomUUID()}.txt`
  t.after(() => Promise.all([upload, saved].map(path => rm(path, { force: true }))))
  await writeFile(upload, "from the workspace", { mode: 0o640 })
  const display = await Display.start()
  try {
    const page = await display.page()
    await page.goto(`data:text/html,<title>ready</title><input id="draft"><input id="file" type="file">
      <a download="report.txt" href="data:text/plain,downloaded">Download</a>`)
    await page.fill("#draft", "unsent text")
    await page.setInputFiles("#file", upload)
    assert.equal(await page.evaluate("document.querySelector('#file').files[0].text()"), "from the workspace")
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("a")])
    assert.equal(await download.failure(), null)
    for (const preserveHome of [false, true]) {
      await resetAgent({ preserveHome })
      assert.equal(await display.page(), page)
      assert.equal(await page.inputValue("#draft"), "unsent text")
    }
    // The agent drives this browser, so none of it may hold the runner's access to files.
    const processes = async () => (await exec("ps", ["-eo", "uid=,comm="])).stdout.split("\n")
      .map(line => line.trim().split(/\s+/))
    const owners = (await processes()).filter(([, name]) => name === "chromium").map(([uid]) => uid)
    assert.ok(owners.length > 0)
    assert.deepEqual([...new Set(owners)], ["1003"])
    for (const name of ["home", "profile", "downloads"]) {
      await exec(control, ["exec", "/usr/bin/test", "!", "-r", "/home/moyai-browser/" + name], { env: {} })
    }
    // A file saved from the browser into the workspace is for the agent too.
    await exec(control, ["browser", "exec", "/usr/bin/touch", saved], { env: {} })
    await exec(control, ["exec", "/usr/bin/test", "-w", saved], { env: {} })
    await display.close()
    assert.deepEqual((await processes()).filter(([uid, name]) => uid === "1003" && name !== ""), [])
    await assert.rejects(stat("/home/moyai-browser/profile"), { code: "ENOENT" })
  } finally {
    await display.close()
    await resetAgent()
  }
})

it("keeps the subscription account off the agent desktop", { skip: process.env.MOYAI_ISOLATE_HARNESS !== "true" }, async () => {
  const { control } = await import("../dist/agent-isolation.js")
  const display = await Display.start()
  try {
    // Offer every cookie the runner left where the workspace group can look.
    const shared = (await readdir(tmpdir())).filter(name => name.startsWith("moyai-display-access-"))
    const cookie = `XAUTHORITY=${join(tmpdir(), shared[0] ?? "none", "Xauthority")}`
    const open = (...account) => promisify(execFile)(control,
      [...account, "exec", "/usr/bin/env", cookie, "/usr/bin/xdpyinfo", "-display", ":99"], { env: {} })
    assert.match((await open()).stdout, /name of display:\s+:99/)
    // The agent's desktop is not the subscription account's to drive.
    await assert.rejects(open("subscription"), /unable to open display/)
  } finally {
    await display.close()
    await promisify(execFile)(control, ["subscription", "reset"], { env: {} })
  }
})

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
  let answer = "denied"
  const asked = []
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
  await app.register(websocket)
  const computer = registerComputer(app)
  const base = await app.listen({ port: 0, host: "localhost" })
  const computerKey = randomUUID()
  const headers = { "x-moyai-computer": computerKey }
  async function startTurn() {
    const local = computer.begin({ computerKey, writerEpoch: 1 }, new AbortController().signal, {
      isSecret: () => false,
      ask: async (site, password) => { asked.push([site, password]); return answer },
    })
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

  await t.test("signs in to a local app with an approved test password and leaves a framed outside page alone", async t => {
    const signIns = []
    const login = createServer((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8")
      if (req.method !== "POST") {
        return res.end(`<title>Sign in</title><form method="post"><label>User<input name="user"></label>
          <label>Password<input name="password" type="password"></label><button>Sign in</button></form>
          ${req.url === "/framed" ? `<iframe srcdoc="<label>Outside<input type=password></label>"></iframe>` : ""}`)
      }
      let body = ""
      req.on("data", chunk => { body += chunk }).on("end", () => {
        signIns.push(body)
        res.end("<title>Dashboard</title><h1>Dashboard</h1>")
      })
    }).listen(0, "localhost")
    await once(login, "listening")
    t.after(() => login.close())
    const site = `http://localhost:${login.address().port}`
    const ref = (tree, name) => tree.match(new RegExp(`${name}.*?\\[ref=((?:f\\d+)?e\\d+)\\]`))?.[1]
    let tree = await browser("navigate", { url: site + "/framed" })
    assert.equal(await browser("fill", { ref: ref(tree, 'textbox "Outside"'), value: "made-up" }), "Request a private sign-in.")
    assert.deepEqual(asked, [])

    tree = await browser("navigate", { url: site })
    const password = { action: "fill", ref: ref(tree, 'textbox "Password"'), value: "made-up" }
    assert.match((await call("browser", password)).content[0].text, /did not approve/)
    answer = "approved"
    tree = (await call("browser", password)).content[0].text
    assert.deepEqual(asked, [[site, "made-up"], [site, "made-up"]])
    await browser("click", { ref: ref(tree, 'button "Sign in"') })
    assert.match(await browser("snapshot"), /heading "Dashboard"/)
    assert.deepEqual(signIns, ["user=&password=made-up"])
    await browser("navigate", { url })
  })

  for (const provider of ["claude", "codex"]) {
    await t.test(provider + " has its own temporary desktop under exclusive control", async () => {
      const profiles = async () => (await readdir("/tmp")).filter(name => name.startsWith("moyai-desktop-"))
      const before = await profiles()
      const stream = base.replace(/^http/, "ws") + "/computer/stream?mode=" + provider + "&epoch=1&clientId=" + clientId
      const owner = new WebSocket(stream, { headers })
      await once(owner, "message")
      await eventually(state, s => s.controlled)
      const added = (await profiles()).filter(name => !before.includes(name))
      assert.equal(added.length, 1)
      const env = { DISPLAY: ":98", XAUTHORITY: join("/tmp", added[0], "Xauthority") }
      const visible = () => promisify(execFile)("xdotool", ["search", "--onlyvisible", "--class", "XTerm"], { env })
        .then(result => result.stdout.trim(), () => "")
      await eventually(visible, Boolean)
      const handoff = await call("request_handoff", { reason: "Check the order" })
      assert.equal(handoff.isError, true)
      assert.match(handoff.content[0].text, /computer\.desktop_busy/)
      assert.equal((await state()).request, null)
      assert.equal((await command({ action: "screenshot" })).statusCode, 409)
      assert.equal((await command({ action: "paste", text: "test", clientId: randomUUID() })).statusCode, 409)
      owner.terminate()
      await eventually(state, s => !s.controlled)
      assert.deepEqual(await profiles(), before)
      assert.match(await browser("snapshot"), /Demo/)
    })
  }

  for (const phase of ["startup", "disconnect"]) {
    await t.test("capture resumes despite failed subscription cleanup during " + phase, async t => {
      const resume = t.mock.method(Capture.prototype, "endPause")
      const start = Display.start
      t.mock.method(Display, "start", async options => {
        if (phase === "startup") {
          if (owner.readyState === WebSocket.CONNECTING) await once(owner, "open")
          owner.terminate()
        }
        const screen = await start(options)
        const close = screen.close.bind(screen)
        screen.close = async () => {
          await close()
          throw new Error("Profile cleanup failed")
        }
        return screen
      })
      const stream = base.replace(/^http/, "ws") + "/computer/stream?mode=claude&epoch=1&clientId=" + clientId
      const owner = new WebSocket(stream, { headers })
      if (phase === "disconnect") {
        await once(owner, "message")
        owner.terminate()
      }
      await eventually(() => resume.mock.callCount(), count => count === 1)
      assert.deepEqual(resume.mock.calls[0].arguments, ["resume"])
      assert.equal((await state()).controlled, false)
      assert.match(await browser("snapshot"), /Demo/)
    })
  }

  await t.test("exclusive control, pause, answer exactly once and require a fresh observation", async () => {
    await tool("capture", "start_recording")
    await delay(1000)
    const handoff = call("request_handoff", { reason: "Check the order", signIn: true })
    const { request } = await eventually(state, s => s.request)
    assert.ok(computer.busy)
    assert.equal((await command({ action: "screenshot" })).statusCode, 409)
    assert.equal((await call("capture", { action: "inspect" })).isError, true)
    const stream = `${base.replace(/^http/, "ws")}/computer/stream?mode=control&epoch=1&clientId=`
    const subscription = new WebSocket(stream.replace("mode=control", "mode=codex") + clientId, { headers })
    assert.equal((await once(subscription, "close"))[0], 1008)
    assert.equal((await state()).request.id, request.id)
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
    assert.equal(request.reason, "Complete the step that requires your input.")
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
