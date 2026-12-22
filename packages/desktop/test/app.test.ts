import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { _electron, type ElectronApplication, type Page } from "playwright-core"
import { sealSignIn } from "../../shared/src/desktop-sign-in"

const electronPath = createRequire(import.meta.url)("electron") as unknown as string
const accessLogin = "/cdn-cgi/access/login/moyai"

/** A stand-in Moyai: `/` needs the session cookie once `gated`, the way an access proxy gates a deployment. */
async function fakeServer(t: TestContext, port = 0) {
  const state = { gated: false, status: 200 }
  const respond = (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/"
    if (path.startsWith(accessLogin)) return response.end("access login")
    if (state.gated && !request.headers.cookie?.includes("CF_Authorization=token")) {
      return response.writeHead(302, { location: `http://localhost:${(server.address() as AddressInfo).port}${accessLogin}` }).end()
    }
    if (path === "/api/auth/config") return response.setHeader("content-type", "application/json").end('{"mode":"accounts"}')
    response.writeHead(state.status, { "content-type": "text/html" }).end(`<title>Moyai</title><h1>Moyai UI</h1><script>
      window.commands = []; window.moyaiDesktop?.onCommand(command => commands.push(command))</script>`)
  }
  const server = createServer(respond)
  await new Promise<void>(ready => server.listen(port, "127.0.0.1", ready))
  const close = () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections() })
  t.after(close)
  return { state, close, port: (server.address() as AddressInfo).port, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

async function launch(t: TestContext, userData?: string) {
  const directory = userData ?? await mkdtemp(join(tmpdir(), "moyai-desktop-"))
  if (!userData) t.after(() => rm(directory, { recursive: true, force: true }))
  const app = await _electron.launch({
    executablePath: electronPath,
    args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), resolve(import.meta.dirname, "..")],
    env: { ...process.env as Record<string, string>, MOYAI_DESKTOP_USER_DATA: directory },
  })
  t.after(() => app.close().catch(() => {}))
  await app.evaluate(({ shell }) => {
    const opened: string[] = (globalThis as any).opened = []
    shell.openExternal = async url => { opened.push(url) }
  })
  return { app, page: await app.firstWindow(), directory }
}

const opened = (app: ElectronApplication) => app.evaluate(() => (globalThis as any).opened as string[])

async function connect(page: Page, address: string) {
  await page.fill("#address", address)
  await page.click("text=Connect")
}

test("connects once, then remembers the server", async t => {
  const server = await fakeServer(t)
  const first = await launch(t)
  await connect(first.page, "http://moyai.example.com")
  await first.page.waitForSelector("text=Enter your Moyai address")
  const other = createServer((_request, response) => response.end("<h1>Something else</h1>"))
  await new Promise<void>(ready => other.listen(0, "127.0.0.1", ready))
  t.after(() => { other.close(); other.closeAllConnections() })
  await connect(first.page, `http://127.0.0.1:${(other.address() as AddressInfo).port}`)
  await first.page.waitForSelector("text=isn’t a Moyai server")
  await connect(first.page, server.origin)
  await first.page.waitForSelector("text=Moyai UI")
  assert.deepEqual(await first.page.evaluate(() => [typeof (window as any).moyaiDesktop, typeof (window as any).moyaiShell, typeof (window as any).require]),
    ["object", "undefined", "undefined"])
  await first.app.close()
  const second = await launch(t, first.directory)
  await second.page.waitForSelector("text=Moyai UI")
})

test("follows an address that redirects to the main one, and keeps an early link", async t => {
  const server = await fakeServer(t)
  const alias = createServer((request, response) => response.writeHead(301, { location: server.origin + request.url }).end())
  await new Promise<void>(ready => alias.listen(0, "127.0.0.1", ready))
  t.after(() => { alias.close(); alias.closeAllConnections() })
  const { app, page } = await launch(t)
  await page.waitForSelector("#address")
  await Promise.all([
    page.waitForEvent("load"),
    app.evaluate(({ app }) => { app.emit("open-url", { preventDefault() {} }, "moyai://sessions/early") }),
  ])
  await connect(page, `http://127.0.0.1:${(alias.address() as AddressInfo).port}`)
  await page.waitForSelector("text=Moyai UI")
  assert.equal(page.url(), `${server.origin}/sessions/early`)
})

test("signs in through the browser when an access proxy blocks the app", async t => {
  const server = await fakeServer(t)
  server.state.gated = true
  const { app, page } = await launch(t)
  await connect(page, server.origin)
  await page.click("text=Continue in browser")
  await page.waitForSelector(".waiting:not([hidden])")
  const link = new URL((await opened(app))[0])
  assert.equal(link.origin + link.pathname, `${server.origin}/desktop/sign-in`)
  const { key, port, state } = Object.fromEntries(link.searchParams)
  const callback = (state: string, session: string) => fetch(`http://127.0.0.1:${port}/signed-in?${new URLSearchParams({ state, session })}`)
  const session = sealSignIn([{ name: "CF_Authorization", value: "token" }, { name: "planted", value: "x".repeat(14_000) }], key, state)
  assert.equal((await callback("wrong", session)).status, 404)
  assert.equal((await callback(state, "junk.junk")).status, 400)
  assert.equal((await callback(state, session)).status, 200)
  await page.waitForSelector("text=Moyai UI")
  const cookies = await app.evaluate(({ session }) => session.defaultSession.cookies.get({}))
  assert.deepEqual(cookies.map(({ name, httpOnly, session }) => ({ name, httpOnly, session })), [{ name: "CF_Authorization", httpOnly: true, session: false }])

  // The proxy session later expires under a page that is already open.
  await app.evaluate(({ session }, url) => session.defaultSession.cookies.remove(url, "CF_Authorization"), server.origin)
  await page.evaluate(() => { void fetch("/api/sessions").catch(() => {}) })
  await page.waitForSelector("text=Continue in browser")
})

test("shows an offline page and returns to the same place", async t => {
  const server = await fakeServer(t)
  const { page } = await launch(t)
  await connect(page, server.origin)
  await page.waitForSelector("text=Moyai UI")
  await page.evaluate(() => history.pushState(null, "", "/sessions/one"))
  await server.close()
  await page.evaluate(() => location.reload()).catch(() => {})
  await page.waitForSelector("text=Retrying")
  await fakeServer(t, server.port)
  await page.waitForSelector("text=Moyai UI", { timeout: 15_000 })
  assert.equal(new URL(page.url()).pathname, "/sessions/one")
})

test("keeps other sites out of the main window", async t => {
  const server = await fakeServer(t)
  const { app, page } = await launch(t)
  await connect(page, server.origin)
  await page.waitForSelector("text=Moyai UI")
  await page.evaluate(() => { window.open("https://example.com/docs"); window.open("file:///etc/passwd") })
  await assertEventually(async () => assert.deepEqual(await opened(app), ["https://example.com/docs"]))

  // A connect flow leaves Moyai in its own window and hands the result back.
  const elsewhere = await fakeServer(t)
  const flow = app.waitForEvent("window")
  await page.evaluate(url => location.assign(url), elsewhere.origin)
  const popup = await flow
  await popup.waitForSelector("text=Moyai UI")
  assert.equal(await popup.evaluate(() => typeof (window as any).moyaiDesktop), "undefined")
  assert.equal(new URL(page.url()).origin, server.origin)
  const closed = popup.waitForEvent("close")
  await popup.evaluate(url => location.assign(url), `${server.origin}/settings/slack?slack=connected`).catch(() => {})
  await closed
  await page.waitForURL("**/settings/slack?slack=connected")
})

test("menu commands reach the page", async t => {
  const server = await fakeServer(t)
  const { app, page } = await launch(t)
  await connect(page, server.origin)
  await page.waitForSelector("text=Moyai UI")
  await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu()!.items.flatMap(entry => entry.submenu?.items ?? [])
    for (const label of ["New Session", "Search Sessions", "Session 2"]) items.find(entry => entry.label === label)!.click()
  })
  await assertEventually(async () => assert.deepEqual(await page.evaluate(() => (window as any).commands),
    [{ type: "new-session" }, { type: "search" }, { type: "session", index: 1 }]))
})

async function assertEventually(check: () => Promise<void>) {
  for (let tries = 0; ; tries++) {
    try { return await check() } catch (error) {
      if (tries >= 50) throw error
      await new Promise(done => setTimeout(done, 100))
    }
  }
}

test("only a staged update can restart the app, including after reload", { skip: process.platform !== "darwin" }, async t => {
  const server = await fakeServer(t)
  const { app, page } = await launch(t)
  await connect(page, server.origin)
  await page.waitForSelector("text=Moyai UI")
  await app.evaluate(({ autoUpdater, ipcMain }) => {
    const state = globalThis as any
    state.installs = 0
    state.firstRequest = new Promise<void>(done => ipcMain.once("install-update", () => done()))
    autoUpdater.quitAndInstall = () => { state.installs++ }
  })
  const subscribe = () => page.evaluate(() => {
    const ui = window as any
    ui.moyaiDesktop.onUpdateReady(() => { ui.ready = true })
  })
  await subscribe()
  await page.evaluate(() => (window as any).moyaiDesktop.installUpdate())
  await app.evaluate(async ({ autoUpdater }) => {
    await (globalThis as any).firstRequest
    autoUpdater.emit("update-downloaded")
  })
  await page.waitForFunction(() => (window as any).ready)
  assert.equal(await app.evaluate(() => (globalThis as any).installs), 0)
  await page.reload()
  await subscribe()
  await page.waitForFunction(() => (window as any).ready)
  await page.evaluate(() => (window as any).moyaiDesktop.installUpdate())
  await assertEventually(async () => assert.equal(await app.evaluate(() => (globalThis as any).installs), 1))
})
