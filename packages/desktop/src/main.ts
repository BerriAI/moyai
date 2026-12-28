import {
  app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeTheme, net, Notification, screen, session, shell,
  type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type WebContents,
} from "electron"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { autoUpdater } from "electron-updater"
import type { DesktopCommand } from "../../shared/src/desktop"
import { cookieExpiry, SIGN_IN_COOKIES, startSignIn, type SignInAttempt } from "./browser-sign-in"
import { LocalComputer } from "./local"
import { StateFile } from "./state"
import { appPath, deepLinkPath, hasOrigin, isAccessLogin, isConnectorSignIn, opensInBrowser, serverOrigin } from "./urls"

const NEW_SESSION_SHORTCUT = "CommandOrControl+Shift+M"
const RETRY_MS = 5_000
const UPDATE_CHECK_MS = 6 * 60 * 60_000
const mac = process.platform === "darwin"
const shellPage = join(__dirname, "../pages/shell.html")

// Otherwise any local program could relaunch the app with a debugging port and read its cookies.
if (app.isPackaged) for (const name of ["remote-debugging-port", "remote-debugging-pipe"]) app.commandLine.removeSwitch(name)
if (process.env.MOYAI_DESKTOP_USER_DATA) app.setPath("userData", process.env.MOYAI_DESKTOP_USER_DATA)
const state = new StateFile(join(app.getPath("userData"), "state.json"))
let origin = serverOrigin(process.env.MOYAI_DESKTOP_URL || state.current.origin || "") ?? undefined
let win: BrowserWindow | undefined
let local: LocalComputer | undefined
/** Where to go once the server is reachable and signed in. */
let resumePath = "/"
let commandsReady = false
let quitting = false
let attempt: SignInAttempt | undefined
let retryTimer: NodeJS.Timeout | undefined
const notifications = new Set<Notification>()

type ShellView = "connect" | "sign-in" | "offline"

function showShell(view: ShellView) {
  clearInterval(retryTimer)
  if (view === "offline") retryTimer = setInterval(() => void retry(), RETRY_MS)
  void win?.loadFile(shellPage, { query: { view, ...(origin && { host: new URL(origin).host }) } }).catch(() => {})
}

function load(path = resumePath) {
  clearInterval(retryTimer)
  resumePath = path
  if (!origin) return showShell("connect")
  // did-fail-load handles failures.
  void win?.loadURL(origin + path).catch(() => {})
}

async function retry() {
  if (!origin) return
  const response = await net.fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(RETRY_MS - 500) }).catch(() => null)
  if (response && response.status < 500) load()
}

function send(command: DesktopCommand) {
  if (commandsReady) return void win?.webContents.send("command", command)
  if (command.type === "open") load(command.path)
  else if (command.type === "new-session" && hasOrigin(win?.webContents.getURL() ?? "", origin)) load("/")
}

function focusWindow() {
  if (!win) return createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  if (mac) app.focus({ steal: true })
}

function openPath(path: string) {
  focusWindow()
  send({ type: "open", path })
}

async function signIn() {
  if (!origin) return
  attempt?.close()
  const current = attempt = await startSignIn(origin)
  await shell.openExternal(current.url)
  // Keep waiting after the page's request returns, so its button stays usable.
  void current.cookies.then(async cookies => {
    if (!cookies || attempt !== current || !origin) return
    await clearSignIn()
    await Promise.all(cookies.map(({ name, value }) => session.defaultSession.cookies.set({
      url: origin!, name, value, path: "/", httpOnly: true, secure: origin!.startsWith("https:"), sameSite: "lax",
      expirationDate: cookieExpiry(name, value),
    })))
    await session.defaultSession.cookies.flushStore()
    load()
    focusWindow()
  }).catch(error => console.error("Could not save the sign-in:", error))
}

async function clearSignIn() {
  if (origin) await Promise.all(SIGN_IN_COOKIES.map(name => session.defaultSession.cookies.remove(origin!, name)))
}

/** Like `net.fetch`, but reports where redirects ended. Electron leaves `response.url` empty. */
function getJson(url: string): Promise<{ url: string; body: unknown }> {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, useSessionCookies: true })
    const timer = setTimeout(() => { request.abort(); reject(new Error("Timed out")) }, 10_000)
    const settle = (done: () => void) => { clearTimeout(timer); done() }
    request.on("redirect", (_status, _method, next) => { url = next })
    request.on("error", error => settle(() => reject(error)))
    request.on("response", response => {
      const chunks: Buffer[] = []
      response.on("data", chunk => chunks.push(chunk))
      response.on("error", (error: Error) => settle(() => reject(error)))
      response.on("end", () => settle(() => {
        let body: unknown = null
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { /* Not JSON. */ }
        resolve({ url, body })
      }))
    })
    request.end()
  })
}

async function connect(address: unknown): Promise<string | null> {
  const next = typeof address === "string" ? serverOrigin(address) : null
  if (!next) return "Enter your Moyai address, for example moyai.example.com."
  const response = await getJson(`${next}/api/auth/config`).catch(() => null)
  if (!response) return "Couldn’t reach that address. Check it and your connection."
  const config = response.body as { mode?: unknown } | null
  const isMoyai = typeof config?.mode === "string"
  // Off this address, only Moyai itself or an access proxy's sign-in page can have answered.
  if (!isMoyai && hasOrigin(response.url, next)) return "That address isn’t a Moyai server."
  // An address can redirect to the deployment's main one. Everything after this compares origins, so keep that one.
  origin = (isMoyai && serverOrigin(response.url)) || next
  state.update({ origin })
  load()
  return null
}

async function changeServer() {
  attempt?.close()
  await clearSignIn()
  origin = undefined
  await local?.stop()
  resumePath = "/"
  state.update({ origin: undefined })
  focusWindow()
  showShell("connect")
}

function openExternally(url: string) {
  if (opensInBrowser(url)) void shell.openExternal(url)
}

/** Links that open a new tab in a browser: our own pages get a plain window, connector sign-ins and the rest go to the browser. */
function handleNewWindows(contents: WebContents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (hasOrigin(url, origin) && !isConnectorSignIn(url)) openPopup(url)
    else openExternally(url)
    return { action: "deny" }
  })
}

function openPopup(url: string, onReturn?: (path: string) => void) {
  // No preload: only the main window can talk to the app.
  const popup = new BrowserWindow({
    width: 980, height: 760, backgroundColor: background(), webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  handleNewWindows(popup.webContents)
  popup.webContents.on("did-navigate", (_event, current) => {
    const path = origin && onReturn && appPath(current, origin)
    if (!path) return
    onReturn!(path)
    popup.destroy()
  })
  void popup.loadURL(url).catch(() => {})
}

/** Connect flows (GitHub, Slack and similar) leave Moyai and come back. Run them beside the app, not over it. */
function leaveApp(event: { preventDefault(): void }, url: string) {
  if (hasOrigin(url, origin)) return
  event.preventDefault()
  if (isAccessLogin(url)) showShell("sign-in")
  else if (/^https?:/.test(url)) openPopup(url, load)
  else openExternally(url)
}

function background() {
  return state.current.background ?? (nativeTheme.shouldUseDarkColors ? "#0b0c10" : "#ffffff")
}

function savedBounds() {
  const { bounds } = state.current
  if (!bounds) return { width: 1360, height: 860 }
  const { workArea } = screen.getDisplayMatching(bounds)
  const visible = bounds.x < workArea.x + workArea.width - 80 && bounds.x + bounds.width > workArea.x + 80
    && bounds.y >= workArea.y - 10 && bounds.y < workArea.y + workArea.height - 80
  return visible ? bounds : { width: bounds.width, height: bounds.height }
}

function createWindow() {
  const created = win = new BrowserWindow({
    ...savedBounds(), minWidth: 800, minHeight: 520, backgroundColor: background(), title: "Moyai",
    ...(mac && { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 19 } }),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false,
      additionalArguments: local?.supported ? ["--moyai-local-sessions"] : [],
    },
  })
  if (state.current.maximized) created.maximize()
  const { webContents: contents } = created
  handleNewWindows(contents)
  contents.on("will-navigate", event => leaveApp(event, event.url))
  contents.on("will-redirect", event => { if (event.isMainFrame) leaveApp(event, event.url) })
  contents.on("did-start-navigation", event => {
    if (!event.isMainFrame || event.isSameDocument) return
    commandsReady = false
    // The count belongs to the page that is going away.
    app.setBadgeCount(0)
  })
  contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    // -3 is a navigation we or the page cancelled.
    if (isMainFrame && code !== -3) showShell("offline")
  })
  const remember = (url: string) => { if (origin) resumePath = appPath(url, origin) ?? resumePath }
  contents.on("did-navigate", (_event, url, status) => {
    remember(url)
    if (hasOrigin(url, origin) && status >= 500) showShell("offline")
    else if (hasOrigin(url, origin)) void local?.refresh(origin)
  })
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => { if (isMainFrame) remember(url) })
  contents.on("did-change-theme-color", (_event, color) => {
    if (!color || !hasOrigin(contents.getURL(), origin)) return
    created.setBackgroundColor(color)
    state.update({ background: color })
  })
  created.on("close", event => {
    state.update({ bounds: created.getNormalBounds(), maximized: created.isMaximized() })
    if (!mac || quitting) return
    // Closing the window keeps Moyai running, so it can still notify. Quit exits.
    event.preventDefault()
    if (!created.isFullScreen()) return created.hide()
    created.once("leave-full-screen", () => created.hide())
    created.setFullScreen(false)
  })
  created.on("closed", () => { if (win === created) win = undefined })
  load()
}

/** Only the main window's top frame, showing the expected page, may talk to the app. */
function from(event: IpcMainEvent | IpcMainInvokeEvent, page: "app" | "shell") {
  const frame = event.senderFrame
  if (!frame || frame !== win?.webContents.mainFrame) return false
  return page === "app" ? hasOrigin(frame.url, origin) : frame.url.split("?")[0] === pathToFileURL(shellPage).href
}

function registerMessages() {
  ipcMain.handle("sign-in", event => { if (from(event, "app") || from(event, "shell")) return signIn() })
  ipcMain.handle("shell:connect", (event, address: unknown) => from(event, "shell") ? connect(address) : null)
  ipcMain.handle("shell:retry", event => { if (from(event, "shell")) load() })
  ipcMain.handle("shell:change-server", event => { if (from(event, "shell")) return changeServer() })
  ipcMain.handle("local-sessions:enable", event =>
    from(event, "app") && origin && local ? local.enable(origin) : { ok: false, error: "Open Moyai first." })
  ipcMain.handle("local-sessions:choose-folder", event => from(event, "app") && local ? local.chooseFolder() : null)
  ipcMain.on("commands-ready", (event, ready: unknown) => { if (from(event, "app")) commandsReady = ready === true })
  ipcMain.on("badge", (event, count: unknown) => {
    if (from(event, "app") && Number.isInteger(count)) app.setBadgeCount(Math.max(0, count as number))
  })
  ipcMain.on("notify", (event, input: { title?: unknown; body?: unknown; path?: unknown } | null) => {
    if (!from(event, "app") || !origin || typeof input?.title !== "string" || typeof input.body !== "string"
      || typeof input.path !== "string") return
    const path = appPath(input.path, origin)
    if (!path) return
    const notification = new Notification({ title: input.title.slice(0, 200), body: input.body.slice(0, 500) })
    // Hold a reference, or a click after garbage collection does nothing.
    notifications.add(notification)
    notification.on("click", () => { notifications.delete(notification); openPath(path) })
    notification.on("close", () => notifications.delete(notification))
    notification.show()
  })
}

function buildMenu() {
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu", submenu: [
      { role: "about" }, { type: "separator" }, { label: "Change Server…", click: () => void changeServer() }, { type: "separator" },
      { role: "services" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
      { type: "separator" }, { role: "quit" },
    ] } satisfies MenuItemConstructorOptions] : []),
    { label: "File", submenu: [
      { label: "New Session", accelerator: "CommandOrControl+N", click: () => { focusWindow(); send({ type: "new-session" }) } },
      { label: "Search Sessions", accelerator: "CommandOrControl+K", click: () => { focusWindow(); send({ type: "search" }) } },
      { type: "separator" },
      ...(mac ? [{ role: "close" } as const] : [{ label: "Change Server…", click: () => void changeServer() }, { role: "quit" } as const]),
    ] },
    { role: "editMenu" },
    { label: "View", submenu: [
      { label: "Back", accelerator: "CommandOrControl+[", click: () => win?.webContents.navigationHistory.goBack() },
      { label: "Forward", accelerator: "CommandOrControl+]", click: () => win?.webContents.navigationHistory.goForward() },
      { type: "separator" }, { label: "Reload", accelerator: "CommandOrControl+R", click: () => load() },
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      { type: "separator" }, { role: "togglefullscreen" }, { role: "toggleDevTools" },
    ] },
    { label: "Sessions", submenu: Array.from({ length: 9 }, (_, index) => ({
      label: `Session ${index + 1}`, accelerator: `CommandOrControl+${index + 1}`, click: () => send({ type: "session", index }),
    })) },
    { role: "windowMenu" },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function restrictSession() {
  const allowed = new Set(["clipboard-read", "clipboard-sanitized-write", "fullscreen"])
  session.defaultSession.setPermissionRequestHandler((_contents, permission, done, details) =>
    done(allowed.has(permission) && hasOrigin(details.requestingUrl, origin)))
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    allowed.has(permission) && hasOrigin(requestingOrigin, origin))
  // An expired Access session redirects background requests, which the page only sees as network errors.
  session.defaultSession.webRequest.onBeforeRedirect(details => {
    if (details.resourceType !== "mainFrame" && details.webContentsId === win?.webContents.id
      && hasOrigin(details.url, origin) && isAccessLogin(details.redirectURL)) showShell("sign-in")
  })
}

function checkForUpdates() {
  if (!app.isPackaged) return
  const check = () => void autoUpdater.checkForUpdatesAndNotify().catch(error => console.warn("Update check failed:", error?.message))
  check()
  setInterval(check, UPDATE_CHECK_MS)
}

function openLinkIn(argv: string[]) {
  const path = argv.map(deepLinkPath).find(Boolean)
  if (path) resumePath = path
  return path
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  openLinkIn(process.argv)
  app.on("second-instance", (_event, argv) => {
    const path = openLinkIn(argv)
    if (path) openPath(path)
    else focusWindow()
  })
  app.on("open-url", (event, url) => {
    event.preventDefault()
    const path = deepLinkPath(url)
    if (!path) return
    if (app.isReady()) openPath(path)
    else resumePath = path
  })
  app.on("before-quit", () => { quitting = true })
  let stopped = false
  app.on("will-quit", event => {
    if (stopped || !local?.running) return
    // Stop the runners first, so no agent keeps working after the app is gone.
    event.preventDefault()
    // Electron ignores a quit made while it is still handling this one.
    void local.stop().catch(() => {}).finally(() => { stopped = true; setImmediate(() => app.quit()) })
  })
  app.on("will-quit", () => { globalShortcut.unregisterAll(); attempt?.close() })
  app.on("window-all-closed", () => { if (!mac) app.quit() })
  app.on("activate", focusWindow)
  void app.whenReady().then(() => {
    // Development builds share Electron's identity, so only a packaged app claims moyai:// links.
    if (app.isPackaged) app.setAsDefaultProtocolClient("moyai")
    // A packaged app gets its icon from the bundle. From source, the Dock would show Electron's.
    else app.dock?.setIcon(join(__dirname, "../build/icon.png"))
    local = new LocalComputer(state, () => win)
    registerMessages()
    restrictSession()
    buildMenu()
    createWindow()
    const registered = globalShortcut.register(NEW_SESSION_SHORTCUT, () => { focusWindow(); send({ type: "new-session" }) })
    if (!registered) console.warn(`${NEW_SESSION_SHORTCUT} is already used by another app.`)
    checkForUpdates()
  })
}
