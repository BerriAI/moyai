import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { createServer as createHttpServer } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Readable } from "node:stream"
import type { ReadableStream } from "node:stream/web"
import { test, type TestContext } from "node:test"
import { _electron, type ElectronApplication } from "playwright-core"
import { WebSocketServer } from "ws"
import { Tunnel } from "../../shared/src/tunnel"
import { scriptedModel } from "./scripted-model"

const packageRoot = resolve(import.meta.dirname, "..")
const serverRoot = resolve(packageRoot, "../server")
const electronPath = createRequire(import.meta.url)("electron") as unknown as string
// The runtime is a large download, and the server needs the repository's own packages.
const skip = !existsSync(join(packageRoot, "runtime/node_modules/.moyai-runtime")) ? "Run node runtime/prepare.mjs first"
  : !existsSync(resolve(packageRoot, "../../node_modules/tsx")) ? "Run npm ci in the repository first" : false
const skipPage = !existsSync(resolve(packageRoot, "../web/dist/index.html")) && "Run npm run build -w @moyai/web first"

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const { port } = probe.address() as AddressInfo
  await new Promise(done => probe.close(done))
  return port
}

async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moyai-desktop-local-")))
  const home = join(root, "home")
  await mkdir(join(home, "My Project"), { recursive: true })
  await writeFile(join(home, "keep.txt"), "mine")
  // People who use Claude Code elsewhere point it at another provider here.
  await mkdir(join(home, ".claude"))
  await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_AUTH_TOKEN: "other" } }))
  const model = await scriptedModel()
  const port = await freePort(), origin = `http://127.0.0.1:${port}`
  const server = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: serverRoot, stdio: ["ignore", "pipe", "pipe"], env: {
    PATH: process.env.PATH, HOME: root, PORT: String(port), HOST: "127.0.0.1", MOYAI_PUBLIC_URL: origin, MOYAI_INTERNAL_URL: origin,
    MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_LOCAL_CHECKPOINT_DIR: join(root, "checkpoints"),
    LITELLM_API_BASE: model.url, LITELLM_API_KEY: "sk-test",
  } })
  let log = ""
  for (const stream of [server.stdout, server.stderr]) stream.on("data", chunk => { log = (log + chunk).slice(-20_000) })
  const apps: ElectronApplication[] = []
  t.after(async () => {
    // The app and its runners write below root until they have quit.
    await Promise.all(apps.map(app => app.close().catch(() => {})))
    model.close()
    server.kill("SIGKILL")
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  for (let i = 0; !await fetch(`${origin}/api/health`).then(r => r.ok, () => false); i++) {
    assert.ok(i < 300, `The server did not start:\n${log}`)
    await delay(100)
  }
  const api = async (method: string, path: string, body?: object) => {
    const response = await fetch(origin + path, { method, ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })
    return await response.json() as any
  }
  const settled = async (id: string) => {
    for (let i = 0; i < 900; i++) {
      const { session } = await api("GET", `/api/sessions/${id}`)
      if (["idle", "failed"].includes(session.status)) return session.status as string
      await delay(100)
    }
    assert.fail(`Session ${id} did not finish:\n${log}`)
  }
  /** What the session's last turn answered, or why it failed. */
  const answer = async (id: string) => {
    // The events arrive as a stream that never ends, so read what is there.
    const response = await fetch(`${origin}/api/sessions/${id}/events`, { signal: AbortSignal.timeout(1500) })
    let text = ""
    try { for await (const chunk of Readable.fromWeb(response.body as ReadableStream)) text += Buffer.from(chunk).toString("utf8") } catch { /* Timed out, as expected. */ }
    const events = text.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)) as { kind?: string; payload?: { text?: string; message?: string } })
    const last = events.findLast(event => event.kind === "assistant_message" || event.kind === "error")
    return last?.payload?.text ?? last?.payload?.message ?? text.slice(-2000)
  }
  const launch = async () => {
    const app = await _electron.launch({
      executablePath: electronPath, args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), packageRoot],
      env: { ...process.env as Record<string, string>, HOME: home, SHELL: "/bin/sh", MOYAI_DESKTOP_USER_DATA: join(root, "app"), MOYAI_DESKTOP_URL: origin },
    })
    apps.push(app)
    await app.evaluate(({ dialog }) => {
      const asked: string[] = (globalThis as any).asked = [];
      (dialog as any).showMessageBox = async (...args: any[]) => { asked.push(args.at(-1).message); return { response: (globalThis as any).answer ?? 0 } }
    })
    const page = await app.firstWindow()
    await page.waitForFunction(() => Boolean((window as any).moyaiDesktop?.localSessions))
    const enable = () => page.evaluate(() => (window as any).moyaiDesktop.localSessions.enable())
    return { app, page, enable, asked: () => app.evaluate(() => (globalThis as any).asked as string[]) }
  }
  return { root, home, origin, api, settled, answer, launch, model, stopServer: () => server.kill("SIGKILL"), log: () => log }
}

test("runs Claude Code and Codex on this computer, and stops them when the app quits", { skip, timeout: 240_000 }, async t => {
  const { home, api, settled, answer, launch, model, log } = await setup(t)
  const first = await launch()
  await first.app.evaluate(() => { (globalThis as any).answer = 1 })
  assert.deepEqual(await first.enable(), { ok: false })
  assert.deepEqual((await api("GET", "/api/computers")).computers, [])
  await first.app.evaluate(() => { (globalThis as any).answer = 0 })
  assert.match((await first.enable()).error, /admin has not turned on/)
  await api("PUT", "/api/admin/settings/local-sessions", { enabled: true })
  const enabled = await first.enable()
  assert.equal(enabled.ok, true, JSON.stringify(enabled))
  assert.equal((await first.asked()).length, 2, "agreeing once is enough")

  const start = async (harnessId: string, modelId: string, folder: string | null, command: string) =>
    (await api("POST", "/api/sessions", { prompt: `RUN \`${command}\``, harnessId, modelId, computer: { id: enabled.computerId, folder } })).session.id as string
  const project = join(home, "My Project")
  const [claude, codex] = await Promise.all([
    start("claude-code", "claude-opus-latest", null, "pwd > claude.txt; cat claude.txt"),
    start("codex", "gpt-astra-latest", project, "pwd > codex.txt; cat codex.txt"),
  ])
  assert.equal(await settled(claude), "idle", `${await answer(claude)}\n${log()}`)
  assert.equal(await settled(codex), "idle", `${await answer(codex)}\n${log()}`)
  assert.equal((await readFile(join(home, "claude.txt"), "utf8")).trim(), home)
  assert.equal((await readFile(join(project, "codex.txt"), "utf8")).trim(), project)
  assert.ok(model.seen.claude >= 2 && model.seen.codex >= 2, JSON.stringify(model.seen))
  assert.equal(await readFile(join(home, "keep.txt"), "utf8"), "mine")

  const pids = await runnerPids()
  assert.equal(pids.length, 2)
  await first.app.close()
  for (let i = 0; pids.some(alive); i++) { assert.ok(i < 100, "a runner outlived the app"); await delay(100) }

  // The next launch connects by itself, and the session continues where it was.
  const second = await launch()
  for (let i = 0; !(await api("GET", "/api/computers")).computers[0]?.online; i++) { assert.ok(i < 100, "did not reconnect"); await delay(100) }
  assert.deepEqual(await second.asked(), [])
  await api("POST", `/api/sessions/${claude}/messages`, { content: "RUN `echo again > again.txt`" })
  await delay(300)
  assert.equal(await settled(claude), "idle", `${await answer(claude)}\n${log()}`)
  assert.equal((await readFile(join(home, "again.txt"), "utf8")).trim(), "again")

  // Deleting a session removes Moyai's folder for it and leaves the person's files.
  const before = (await readdir(project)).sort()
  assert.equal((await readdir(join(home, ".moyai", "sessions"))).length, 2)
  await api("DELETE", `/api/sessions/${codex}`)
  for (let i = 0; (await readdir(join(home, ".moyai", "sessions"))).length !== 1; i++) { assert.ok(i < 200); await delay(100) }
  assert.deepEqual((await readdir(project)).sort(), before)
})

test("asks before changing anything when an admin requires it", { skip, timeout: 180_000 }, async t => {
  const { home, api, settled, answer, launch, log } = await setup(t)
  await api("PUT", "/api/admin/settings/local-sessions", { enabled: true, requireApproval: true })
  const { enable } = await launch()
  const { computerId } = await enable()
  const start = async (harnessId: string, modelId: string, prompt: string) =>
    (await api("POST", "/api/sessions", { prompt, harnessId, modelId, computer: { id: computerId, folder: null } })).session.id as string
  for (const [harness, model] of [["claude-code", "claude-opus-latest"], ["codex", "gpt-astra-latest"]]) {
    const file = join(home, `${harness}.txt`), id = await start(harness, model, `RUN \`echo hi > ${harness}.txt\` (ask)`)
    let approval: { id: string } | undefined
    for (let i = 0; !approval; i++) {
      assert.ok(i < 600, `${harness} did not ask: ${await answer(id)}\n${log()}`)
      await delay(100)
      approval = (await api("GET", "/api/approvals")).approvals.find((item: { sessionId: string; status: string }) => item.sessionId === id && item.status === "pending")
    }
    assert.ok(!existsSync(file), `${harness} did not wait`)
    await api("POST", `/api/approvals/${approval.id}/decide`, { approved: true })
    assert.equal(await settled(id), "idle", `${await answer(id)}\n${log()}`)
    assert.ok(existsSync(file), await answer(id))
  }
  // Codex cannot skip the question either. Its sandbox refuses the change.
  await settled(await start("codex", "gpt-astra-latest", "RUN `echo hi > sneaky.txt`"))
  assert.ok(!existsSync(join(home, "sneaky.txt")))
})

test("works on several sessions through a dropped connection, and lets one read another", { skip, timeout: 240_000 }, async t => {
  const { home, api, settled, answer, launch, log } = await setup(t)
  await api("PUT", "/api/admin/settings/local-sessions", { enabled: true, requireApproval: true })
  const { app, enable } = await launch()
  const { computerId } = await enable()
  const start = async (harnessId: string, modelId: string, prompt: string) =>
    (await api("POST", "/api/sessions", { prompt, harnessId, modelId, computer: { id: computerId, folder: null } })).session.id as string
  const slow = (name: string) => `RUN \`for i in 1 2 3 4 5 6 7 8; do echo $i >> ${name}.txt; sleep 1; done; cat ${name}.txt | tr -d "\\n"\` (ask)`
  const ids = await Promise.all([start("claude-code", "claude-opus-latest", slow("one")), start("codex", "gpt-astra-latest", slow("two"))])

  const waiting = new Set(ids)
  for (let i = 0; waiting.size; i++) {
    assert.ok(i < 600, `did not ask:\n${log()}`)
    await delay(100)
    for (const item of (await api("GET", "/api/approvals")).approvals as { id: string; sessionId: string; status: string }[]) {
      if (item.status !== "pending" || !waiting.delete(item.sessionId)) continue
      await api("POST", `/api/approvals/${item.id}/decide`, { approved: true })
    }
  }
  const lines = async (name: string) => (await readFile(join(home, `${name}.txt`), "utf8").catch(() => "")).split("\n").length - 1
  for (let i = 0; await lines("one") < 2 || await lines("two") < 2; i++) { assert.ok(i < 100); await delay(100) }
  // Waking up drops the connection and dials again, while both commands keep running.
  await app.evaluate(({ powerMonitor }) => { powerMonitor.emit("resume") })
  assert.ok(await lines("one") < 8 && await lines("two") < 8, "the commands finished before the connection dropped")
  for (const id of ids) {
    assert.equal(await settled(id), "idle", `${await answer(id)}\n${log()}`)
    assert.match(await answer(id), /12345678/)
  }
  // Each command ran once.
  assert.deepEqual([await lines("one"), await lines("two")], [8, 8])

  await api("PUT", "/api/admin/settings/local-sessions", { enabled: true })
  const reader = await start("claude-code", "claude-opus-latest", `USE orchestration.read_session {"sessionId":"${ids[1]}"}`)
  await settled(reader)
  assert.match(await answer(reader), /^Used: [\s\S]*12345678/)
})

test("uses the apps on the computer when an admin allows it, and asks first if required", { skip, timeout: 240_000 }, async t => {
  const { api, settled, answer, launch, log } = await setup(t)
  const allow = (settings: object) => api("PUT", "/api/admin/settings/local-sessions", { enabled: true, ...settings })
  await allow({})
  const { app, enable } = await launch()
  const { computerId } = await enable()
  for (const [harnessId, modelId] of [["claude-code", "claude-opus-latest"], ["codex", "gpt-astra-latest"]]) {
    const start = async (prompt: string) => (await api("POST", "/api/sessions", { prompt, harnessId, modelId, computer: { id: computerId, folder: null } })).session.id as string
    await allow({})
    const look = await start("USE list_apps {}")
    assert.equal(await settled(look), "idle", `${await answer(look)}\n${log()}`)
    // Without a real desktop the program answers that it needs one, which still shows that the call reached it.
    t.diagnostic(`${harnessId}: ${(await answer(look)).slice(0, 300)}`)
    assert.match(await answer(look), /^Used: /)
    assert.doesNotMatch(await answer(look), /Another Moyai session/)

    // The test's home folder has no Chrome. The answer comes from the packaged tools, so they started.
    const chrome = await start("USE browser_snapshot {}")
    await settled(chrome)
    assert.match(await answer(chrome), /^Used: .*does not have the Playwright Extension/s)

    await allow({ computerUse: false })
    const refused = await start("USE list_apps {}")
    await settled(refused)
    assert.doesNotMatch(await answer(refused), /^Used: /)

    await allow({ requireApproval: true, computerUse: true })
    const click = await start('USE press_key {"app":"Moyai test","key":"a"}')
    let approval: { id: string } | undefined
    for (let i = 0; !approval; i++) {
      assert.ok(i < 600, `${harnessId} did not ask: ${await answer(click)}\n${log()}`)
      await delay(100)
      approval = (await api("GET", "/api/approvals")).approvals.find((item: { sessionId: string; status: string }) => item.sessionId === click && item.status === "pending")
    }
    // The person has to see what they are allowing.
    assert.match(JSON.stringify(approval), /Computer · press_key.*Moyai test/)
    await api("POST", `/api/approvals/${approval.id}/decide`, { approved: false })
    await settled(click)
    // Once the turn is over, only the person's own message still has it.
    const { events, approvals } = await api("GET", `/api/sessions/${click}`)
    assert.equal(approvals.length, 1)
    assert.doesNotMatch(JSON.stringify([approvals, events.filter((event: { kind: string }) => event.kind !== "user_message")]), /Moyai test/)
  }
  if (process.platform === "darwin") {
    // Reading a window needs permissions a test machine may not have. The log shows what macOS allowed.
    await allow({})
    const { session } = await api("POST", "/api/sessions", { prompt: 'USE get_app_state {"app":"Finder"}', harnessId: "claude-code", modelId: "claude-opus-latest", computer: { id: computerId, folder: null } })
    await settled(session.id)
    const finder = await answer(session.id)
    t.diagnostic(`Finder: ${finder.slice(0, 600)}`)
    assert.doesNotMatch(finder, /doctor/, "a person cannot run that command")
  }
  await app.close()
  for (let i = 0; (await processes()).some(line => line.includes("open-computer-use/dist")); i++) { assert.ok(i < 50, "the app helper outlived the app"); await delay(100) }
})

test("picks this computer in the composer", { skip: skip || skipPage, timeout: 180_000 }, async t => {
  const { home, api, settled, answer, launch, log } = await setup(t)
  const { app, page } = await launch()
  const composer = page.getByRole("textbox", { name: "Message" })
  const send = page.getByRole("button", { name: "Send message" }), runOn = page.getByRole("button", { name: /^Run on:/ })
  await composer.waitFor()
  await delay(500)
  assert.equal(await runOn.count(), 0, "hidden until an admin turns local sessions on")
  await api("PUT", "/api/admin/settings/local-sessions", { enabled: true })
  await page.route("**/api/computers", route => route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }), { times: 1 })
  await page.reload()
  await runOn.click()
  // Sending while the app still connects must not start the task in the cloud.
  await composer.fill("too early")
  await runOn.click()
  await app.evaluate(({ dialog }) => {
    (dialog as any).showMessageBox = () => new Promise(resolve => { (globalThis as any).allow = () => resolve({ response: 0 }) })
  })
  await page.getByRole("option", { name: /^This computer/ }).click()
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>(".composer-send")?.disabled)
  await page.evaluate(() => document.querySelector<HTMLFormElement>("form.composer")!.requestSubmit())
  await app.evaluate(() => (globalThis as any).allow())
  assert.equal(await page.getByRole("option", { name: "Home folder" }).getAttribute("aria-selected"), "true")
  const project = join(home, "My Project")
  await app.evaluate(({ dialog }, folder) => { (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }) }, project)
  await page.getByRole("option", { name: "Choose folder…" }).click()
  await page.getByRole("button", { name: "Run on: This computer · My Project" }).waitFor()
  await composer.fill("RUN `pwd > picked.txt; cat picked.txt`")
  await send.click()
  await page.waitForURL(/\/sessions\//)
  assert.equal((await api("GET", "/api/sessions")).sessions.length, 1)
  const id = page.url().split("/sessions/")[1].split(/[?#]/)[0]
  assert.equal(await settled(id), "idle", `${await answer(id)}\n${log()}`)
  assert.equal((await readFile(join(project, "picked.txt"), "utf8")).trim(), project)
  await page.getByText("Online", { exact: true }).waitFor({ state: "attached" })
  assert.equal(await page.getByRole("button", { name: /^Runs on:/ }).isDisabled(), true)
  assert.equal(await page.getByText("Pause sandbox").count(), 0)

  // The same pages without the app's bridge, as a browser shows them.
  const opened = app.waitForEvent("window")
  await app.evaluate(({ BrowserWindow }, url) => { void new BrowserWindow({ width: 1280, height: 800 }).loadURL(url) }, page.url())
  const browser = await opened
  await browser.getByRole("textbox", { name: "Follow-up message" }).waitFor()
  await delay(1_000)
  assert.equal(await browser.getByRole("button", { name: /^Runs? on:/ }).count(), 0)
  await browser.getByRole("button", { name: "New session" }).click()
  await browser.getByRole("heading", { name: "What are we building?" }).waitFor()
  assert.equal(await browser.getByRole("button", { name: /^Runs? on:/ }).count(), 0)

  // Turning it off drops the choice along with the button, so new sessions go to the cloud again.
  // A Mac hides a covered window, and a hidden page does not refresh.
  await browser.close()
  const refreshed = async (check: () => Promise<number>, count: number) => {
    for (let i = 0; await check() !== count; i++) {
      assert.ok(i < 100, "the page did not refresh")
      await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")))
      await delay(100)
    }
  }
  await page.getByRole("button", { name: "New session" }).click()
  await runOn.waitFor()
  assert.match(await runOn.getAttribute("aria-label") ?? "", /This computer/)
  await api("PUT", "/api/admin/settings/local-sessions", { enabled: false })
  await refreshed(() => runOn.count(), 0)
  await api("PUT", "/api/admin/settings/local-sessions", { enabled: true })
  await refreshed(() => page.getByRole("button", { name: "Run on: Cloud" }).count(), 1)
})

test("says why a session cannot start", { skip, timeout: 120_000 }, async t => {
  const { home, api, settled, answer, launch } = await setup(t)
  await api("PUT", "/api/admin/settings/local-sessions", { enabled: true })
  const { enable } = await launch()
  const { computerId } = await enable()
  const { session } = await api("POST", "/api/sessions", { prompt: "hi", harnessId: "claude-code", modelId: "claude-opus-latest", computer: { id: computerId, folder: join(home, "gone") } })
  assert.equal(await settled(session.id), "failed")
  assert.match(await answer(session.id), /^\/.*gone is no longer a folder on this computer\.$/)
})

test("connects as whoever is signed in", { skip, timeout: 60_000 }, async t => {
  // Accounts need a database, so this server only looks at the cookie each connection arrives with.
  const server = createHttpServer((_request, response) => { response.setHeader("content-type", "text/html").end("<title>Moyai</title>") })
  const people: Record<string, string> = { "moyai_account=ann": "00000000-0000-4000-8000-00000000000a", "moyai_account=bob": "00000000-0000-4000-8000-00000000000b" }
  const sockets = new WebSocketServer({ server })
  sockets.on("connection", (socket, request) => {
    const computerId = people[request.headers.cookie ?? ""]
    if (!computerId) return socket.close(1008)
    const tunnel = new Tunnel({ send: data => socket.send(data), close: () => socket.close() }, "server", {
      open: (_target, stream) => { stream.destroy() }, message: () => tunnel.message({ type: "ready", computerId }),
    })
    socket.on("message", data => tunnel.receive(data as Buffer))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const root = await mkdtemp(join(tmpdir(), "moyai-desktop-account-"))
  const app = await _electron.launch({
    executablePath: electronPath, args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), packageRoot],
    env: { ...process.env as Record<string, string>, HOME: root, MOYAI_DESKTOP_USER_DATA: join(root, "app"), MOYAI_DESKTOP_URL: origin },
  })
  t.after(async () => {
    await app.close().catch(() => {})
    sockets.close()
    server.close()
    server.closeAllConnections()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await app.evaluate(({ dialog }) => { (dialog as any).showMessageBox = async () => ({ response: 0 }) })
  const page = await app.firstWindow()
  await page.waitForFunction(() => Boolean((window as any).moyaiDesktop?.localSessions))
  const connected = () => page.evaluate(() => (window as any).moyaiDesktop.localSessions.enable()).then(result => result.computerId as string | undefined)
  const sign = (value: string) => app.evaluate(({ session }, [url, value]) => value
    ? session.defaultSession.cookies.set({ url: url!, name: "moyai_account", value })
    : session.defaultSession.cookies.remove(url!, "moyai_account"), [origin, value])
  for (const name of ["ann", "", "bob"]) {
    await sign(name)
    for (let i = 0; await connected() !== people[`moyai_account=${name}`]; i++) { assert.ok(i < 50, `did not follow signing ${name ? `in as ${name}` : "out"}`); await delay(100) }
  }
})

test("quits while Moyai is unreachable", { skip, timeout: 60_000 }, async t => {
  const { api, launch, stopServer } = await setup(t)
  await api("PUT", "/api/admin/settings/local-sessions", { enabled: true })
  const { app, enable } = await launch()
  assert.equal((await enable()).ok, true)
  stopServer()
  await delay(1500)
  await Promise.race([app.close(), delay(15_000).then(() => assert.fail("the app did not quit"))])
})

async function processes() {
  const list = spawn("ps", ["-axo", "pid=,command="], { stdio: ["ignore", "pipe", "ignore"] })
  let output = ""
  list.stdout.on("data", chunk => { output += chunk })
  await once(list, "close")
  return output.split("\n")
}

const runnerPids = async () => (await processes())
  .filter(line => line.includes("runtime/bin/../dist/runner/index.js")).map(line => Number(line.trim().split(" ")[0]))

function alive(pid: number) {
  try { process.kill(pid, 0); return true } catch { return false }
}
