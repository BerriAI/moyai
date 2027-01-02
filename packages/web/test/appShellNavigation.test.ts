// Characterization tests for the app shell: they start the real entry module named by index.html in jsdom, with
// only the network faked, and pin which page each URL shows, what the rail opens and what each kind of user can
// reach in Settings. They assert on the address bar and the rendered page, so moving the code (see #2114) keeps
// them green and changing what a tab does turns them red.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import test, { after, type TestContext } from "node:test"
import { act, createElement } from "react"
import { createServer, type ViteDevServer } from "./viteServer"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis }
}
type StartTimer = (run: () => void, delay?: number) => NodeJS.Timeout
const realSetTimeout: StartTimer = globalThis.setTimeout
const realSetInterval: StartTimer = globalThis.setInterval

let server: ViteDevServer | undefined
after(() => server?.close())

interface Visitor {
  /** The sign-in mode the server reports. */
  mode: "accounts" | "dev"
  /** The signed-in user's role and, for a custom role, exactly the permissions it holds. Null when nobody is signed in. */
  me: { role: string; permissions?: string[] } | null
  folders?: Array<{ id: string; name: string; isDefault: boolean }>
}

async function openApp(t: TestContext, path: string, { mode, me, folders = [] }: Visitor) {
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost" + path, pretendToBeVisual: true })
  // The app polls and debounces for as long as it is open, and nothing here can unmount it, so every timer it
  // starts is stopped when the test ends.
  const timers = new Set<NodeJS.Timeout>()
  const tracked = (start: StartTimer): StartTimer => (run, delay) => {
    const id = start(run, delay)
    timers.add(id)
    return id
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  const fetch = async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    switch (url.split("?")[0]) {
      case "/api/auth/config": return json({ mode, setupRequired: false })
      case "/api/me": return me
        // Skills stay off: with them on the composer loads its rich editor, which these tests do not need.
        ? json({ user: { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, ...me }, skillsEnabled: false })
        : json({ error: "Not signed in" }, 404)
      case "/api/sessions": return json({ sessions: [], folders })
      case "/api/profiles": return json({ profiles: {} })
      case "/api/models": return json({ models: [] })
      case "/api/speech": return json({ talk: false, dictation: false })
      case "/api/usage/page": return json({ counted: true })
      case "/api/notifications": return json({ notifications: [], unread: 0 })
      default: return json({ error: "Not found" }, 404)
    }
  }
  // A desktop-width window: the rail is always drawn and the phone drawer is not used.
  const matchMedia = (query: string) => ({ matches: query.includes("min-width"), media: query, addEventListener() {}, removeEventListener() {} })
  Object.assign(window, { matchMedia })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const globals: Record<string, unknown> = {
    window, document: window.document, location: window.location, history: window.history, navigator: window.navigator,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    Event: window.Event, CustomEvent: window.CustomEvent, Element: window.Element, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLFormElement: window.HTMLFormElement, Node: window.Node, NodeFilter: window.NodeFilter,
    MutationObserver: window.MutationObserver, FormData: window.FormData, XMLHttpRequest: window.XMLHttpRequest,
    requestAnimationFrame: (callback: FrameRequestCallback) => tracked(realSetTimeout)(() => callback(performance.now()), 0),
    cancelAnimationFrame: clearTimeout, getComputedStyle: window.getComputedStyle.bind(window), matchMedia, fetch,
    setTimeout: tracked(realSetTimeout), setInterval: tracked(realSetInterval), IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.after(() => {
    for (const id of timers) clearTimeout(id)
    window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const { document } = window
  const tick = () => act(async () => { await new Promise<void>(resolve => { realSetTimeout(resolve, 10) }) })
  const url = () => window.location.pathname + window.location.search + window.location.hash
  const main = () => document.querySelector("main")
  /** The page filling the main area, by its layout class. The open chat stays mounted but hidden under other tabs. */
  const page = () => [...main()?.children ?? []]
    .filter(child => !child.matches(".mobile-menu, .app-alerts") && (child as HTMLElement).style.display !== "none")
    .map(child => child.className).join(" + ")
  const headings = () => [...main()?.querySelectorAll("h1, h2") ?? []]
    .filter(heading => !heading.closest('[style*="display: none"]')).map(heading => heading.textContent)
  const rail = () => [...document.querySelectorAll(".sidebar-rail .rail-button")].map(button => button.getAttribute("aria-label"))
  const railCurrent = () => [...document.querySelectorAll('.sidebar-rail .rail-button[aria-current="page"]')].map(button => button.getAttribute("aria-label"))
  const state = () => JSON.stringify({ url: url(), page: page(), headings: headings() })

  /** Waits for the app to reach `reached`, then checks it holds once everything pending has run. */
  async function settled(reached: () => boolean, what: string) {
    const deadline = Date.now() + 20_000
    while (!reached()) {
      if (Date.now() > deadline) assert.fail(`${what}: still at ${state()}`)
      await tick()
    }
    for (let round = 0; round < 5; round++) await tick()
    assert.ok(reached(), `${what}: moved on to ${state()}`)
  }

  // A second app in the same process must run the entry module again, not reuse the first one's.
  server ??= await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom", logLevel: "silent" })
  server.moduleGraph.invalidateAll()
  const entry = /<script type="module" src="([^"]+)"/.exec(await readFile("src/index.html", "utf8"))?.[1]
  assert.ok(entry, "index.html names the entry module")
  await act(async () => { await server!.ssrLoadModule(entry) })
  await settled(() => rail().length > 0, "the app starts")

  return {
    window, document, url, page, headings, rail, railCurrent, settled,
    /** Goes to `path` as the browser's back and forward buttons do, and waits for the address and page given. */
    async visit(path: string, expected: { url: string; page?: string; heading?: string }) {
      await act(async () => {
        window.history.pushState(null, "", path)
        window.dispatchEvent(new window.PopStateEvent("popstate", { state: null }))
      })
      await settled(() => url() === expected.url && (expected.page === undefined || page() === expected.page) &&
        (expected.heading === undefined || headings().includes(expected.heading)), `${path} -> ${JSON.stringify(expected)}`)
    },
    async click(element: Element | null | undefined, what: string) {
      assert.ok(element, `${what} is on the page`)
      await act(async () => { (element as HTMLElement).click() })
    },
    railButton: (label: string) => document.querySelector(`.sidebar-rail [aria-label="${label}"]`),
    settingsGroups: () => [...document.querySelectorAll('.settings-nav [role="group"]')].map(group => [
      group.getAttribute("aria-label"), ...[...group.querySelectorAll("button")].map(button => button.textContent),
    ]),
    peopleTabs: () => [...document.querySelectorAll('main [role="tab"]')].map(tab => tab.textContent),
    /** The settings section on screen: the item marked in the settings menu, and the name above the section's content. */
    settingsSection: () => ({
      menu: [...document.querySelectorAll('.settings-nav [aria-current="page"]')].map(item => item.textContent),
      shown: document.querySelector('main .settings-location [aria-current="page"]')?.textContent,
    }),
    /** Opens each section by URL and checks that it, and not another section, is the one marked and drawn. */
    async opensSettingsSections(sections: Record<string, string>, contentHeadings: Record<string, string> = {}) {
      for (const [section, label] of Object.entries(sections)) {
        await this.visit("/settings/" + section, { url: "/settings/" + section, page: "settings-layout", heading: contentHeadings[section] ?? label })
        assert.deepEqual(this.settingsSection(), { menu: [label], shown: label }, section)
      }
    },
  }
}

const admin: Visitor = { mode: "accounts", me: { role: "admin" } }

test("each tab's URL shows that tab's page, names it in the title and marks it in the rail", { timeout: 120_000 }, async t => {
  const app = await openApp(t, "/", admin)
  assert.equal(app.url(), "/")
  assert.equal(app.page(), "home")
  assert.deepEqual(app.rail(), ["Sessions", "Bots", "Automations", "Notifications", "Customizations"])
  assert.deepEqual(app.railCurrent(), ["Sessions"])

  for (const [path, url, page, heading, current, title] of [
    ["/board", "/board", "kanban-panel", "All projects", null, "Board"],
    ["/board?view=unassigned&q=bug", "/board?view=unassigned&q=bug", "kanban-panel", undefined, null, "Board"],
    ["/bots", "/bots", "management-panel", undefined, "Bots", "Bots"],
    ["/bots?outcome=out_1", "/bots?outcome=out_1", "management-panel outcomes-panel", undefined, "Bots", "Bots"],
    ["/outcomes/out_1", "/bots?outcome=out_1", "management-panel outcomes-panel", undefined, "Bots", "Bots"],
    ["/automations", "/automations", "management-panel automations-page", "Automations", "Automations", "Automations"],
    ["/notifications", "/notifications", "management-panel notifications-page", "Notifications", "Notifications", "Notifications"],
    ["/artifacts", "/artifacts", "artifact-library", undefined, null, "Artifacts"],
    ["/customizations", "/customizations/knowledge", "customizations-layout", "Knowledge", "Customizations", "Customizations"],
    ["/customizations/mcp", "/customizations/mcp", "customizations-layout", "MCPs", "Customizations", "Customizations"],
    ["/customizations/agents", "/customizations/agents", "customizations-layout", "Agents", "Customizations", "Customizations"],
    ["/customizations/skills", "/customizations/skills", "customizations-layout", "Skills", "Customizations", "Customizations"],
    ["/settings", "/settings", "settings-layout", "Profile", null, "Settings"],
    ["/settings/gateway", "/settings/gateway", "settings-layout", "AI Gateway", null, "Settings"],
    ["/settings/people-and-access?tab=roles", "/settings/people-and-access?tab=roles", "settings-layout", "Roles & permissions", null, "Settings"],
  ] as const) {
    await app.visit(path, { url, page, heading })
    assert.deepEqual(app.railCurrent(), current ? [current] : [], path)
    assert.equal(app.document.title, `${title} · Moyai`, path)
  }
  // Inside Customizations and Settings, the section in the URL is the one marked current.
  await app.visit("/customizations/mcp", { url: "/customizations/mcp", heading: "MCPs" })
  assert.deepEqual([...app.document.querySelectorAll('.customizations-nav [aria-current="page"]')].map(link => link.textContent), ["MCPs"])
  await app.visit("/settings/usage", { url: "/settings/usage", heading: "Usage analytics" })
  assert.deepEqual(app.settingsSection(), { menu: ["Usage"], shown: "Usage" })

  // Anything that is not a page is a new session, as is the old list URL.
  for (const path of ["/made-up", "/board/extra", "/sessions"]) {
    await app.visit("/bots", { url: "/bots", page: "management-panel" })
    await app.visit(path, { url: "/", page: "home", heading: "What are we building?" })
    assert.deepEqual(app.railCurrent(), ["Sessions"], path)
  }
})

test("the rail opens each tab at its default, and Settings and the board reopen where they were left", { timeout: 120_000 }, async t => {
  const app = await openApp(t, "/board?project=p1&q=bug&harness=codex", { ...admin, folders: [{ id: "p1", name: "Launch", isDefault: false }] })
  await app.settled(() => app.url() === "/board?project=p1&q=bug&harness=codex" && app.page() === "kanban-panel", "a board link with a project that exists is kept")

  const entries = () => app.window.history.length
  const before = entries()
  assert.equal(before, 1, "opening a link the app keeps as it is adds no history")
  await app.click(app.railButton("Automations"), "Automations")
  await app.settled(() => app.url() === "/automations" && app.page() === "management-panel automations-page", "Automations opens")
  assert.equal(entries(), before + 1, "opening a tab is one step back in the browser")
  await app.click(app.railButton("Automations"), "Automations")
  await app.settled(() => app.url() === "/automations", "Automations stays")
  assert.equal(entries(), before + 1, "opening the tab that is already open adds no history")

  await app.click(app.railButton("Bots"), "Bots")
  await app.settled(() => app.url() === "/bots" && app.page() === "management-panel", "Bots opens")
  await app.click(app.railButton("Customizations"), "Customizations")
  await app.settled(() => app.url() === "/customizations/knowledge" && app.page() === "customizations-layout", "Customizations opens on Knowledge")

  // Settings opens on Profile the first time, and afterwards on the section and tab last shown.
  const openSettings = async () => {
    const menu = app.document.querySelector<HTMLElement>('button[aria-label="Account, Alex"]')
    assert.ok(menu)
    await act(async () => { menu.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    await app.click(app.document.querySelector('[role="menuitem"]'), "Settings in the account menu")
  }
  await openSettings()
  await app.settled(() => app.url() === "/settings" && app.headings().includes("Profile"), "Settings opens on Profile")
  await app.visit("/settings/people-and-access?tab=roles", { url: "/settings/people-and-access?tab=roles", heading: "Roles & permissions" })
  await app.click(app.railButton("Bots"), "Bots")
  await app.settled(() => app.url() === "/bots", "Bots opens")
  await openSettings()
  await app.settled(() => app.url() === "/settings/people-and-access?tab=roles" && app.headings().includes("Roles & permissions"), "Settings reopens where it was left")

  // The board reopens on the project last shown, with its search and harness filter cleared.
  await app.click(app.railButton("Sessions"), "Sessions")
  await app.settled(() => app.url() === "/" && app.page() === "home", "Sessions opens a new session")
  await app.click(app.document.querySelector('button[aria-label="Expand sessions to full screen"]'), "Expand")
  await app.settled(() => app.url() === "/board?project=p1" && app.page() === "kanban-panel", "the board reopens on its project")

  // A board link to a project that is gone falls back to every project and keeps the rest of the link.
  await app.visit("/board?project=gone&q=bug&agent=codex", { url: "/board?q=bug&harness=codex", page: "kanban-panel" })
})

test("a member sees only personal and workspace settings, and admin-only links fall back to Profile", { timeout: 120_000 }, async t => {
  const app = await openApp(t, "/settings/gateway", { mode: "accounts", me: { role: "member" } })
  await app.settled(() => app.url() === "/settings" && app.headings().includes("Profile"), "an admin-only section opens Profile")
  assert.deepEqual(app.settingsSection(), { menu: ["Profile"], shown: "Profile" })
  // The link is corrected in place: the tab still holds the one history entry it opened with, so Back does not
  // return to a page the member cannot open.
  assert.equal(app.window.history.length, 1)
  assert.deepEqual(app.settingsGroups(), [
    ["Personal", "Profile", "Session preferences", "Personal credentials"],
    ["Workspace", "People & access", "Usage", "Connections"],
  ])
  for (const section of ["session-execution", "harnesses", "gateway", "security-privacy", "notifications", "not-a-section"]) {
    await app.visit("/settings/usage", { url: "/settings/usage", heading: "Usage analytics" })
    await app.visit("/settings/" + section, { url: "/settings", heading: "Profile" })
  }
  await app.opensSettingsSections({
    "session-preferences": "Session preferences", "personal-credentials": "Personal credentials", usage: "Usage",
    "people-and-access": "People & access", connections: "Connections",
  }, { usage: "Usage analytics" })
  // People & access shows a member the team and the roles, and drops a tab it does not offer from the link.
  await app.visit("/settings/people-and-access?tab=roles", { url: "/settings/people-and-access?tab=roles", heading: "Roles & permissions" })
  assert.deepEqual(app.peopleTabs(), ["Team members", "Roles & permissions"])
  for (const tab of ["users", "teams", "sso"]) {
    await app.visit("/settings/people-and-access?tab=" + tab, { url: "/settings/people-and-access", heading: "Team members" })
  }
  // A link to an app's workspace view opens the member's own account view of it.
  await app.visit("/settings/connections?provider=slack&view=workspace", { url: "/settings/connections?provider=slack&view=account", heading: "Slack" })
  await app.visit("/settings/connections?provider=github&view=workspace", { url: "/settings/connections?provider=github&view=account", heading: "GitHub" })
  await app.visit("/settings/connections?provider=onepassword&view=workspace", { url: "/settings/connections", heading: "Connections" })
  // A workspace Slack return is not the member's to handle, so it does not take them to Settings.
  await app.visit("/?slack=connected", { url: "/?slack=connected", page: "home" })
})

test("a custom role reaches exactly the settings and workspace apps its permissions name", { timeout: 120_000 }, async t => {
  const app = await openApp(t, "/settings/gateway", { mode: "accounts", me: { role: "platform", permissions: ["gateway.manage", "github.manage"] } })
  await app.settled(() => app.url() === "/settings/gateway" && app.headings().includes("AI Gateway"), "a granted section opens")
  assert.deepEqual(app.settingsSection(), { menu: ["AI Gateway"], shown: "AI Gateway" })
  assert.deepEqual(app.settingsGroups(), [
    ["Personal", "Profile", "Session preferences", "Personal credentials"],
    ["Workspace", "People & access", "Usage", "Connections"],
    ["Administration", "AI Gateway"],
  ])
  for (const section of ["session-execution", "harnesses", "security-privacy"]) {
    await app.visit("/settings/" + section, { url: "/settings", heading: "Profile" })
  }
  await app.visit("/settings/connections?provider=github&view=workspace", { url: "/settings/connections?provider=github&view=workspace", heading: "GitHub App" })
  await app.visit("/settings/connections?provider=slack&view=workspace", { url: "/settings/connections?provider=slack&view=account", heading: "Slack" })
  await app.visit("/settings/connections?provider=onepassword&view=workspace", { url: "/settings/connections", heading: "Connections" })
  await app.visit("/?github=installed", { url: "/settings/connections?provider=github&view=workspace", heading: "GitHub App" })
  await app.visit("/?slack=connected", { url: "/?slack=connected", page: "home" })
})

test("an admin sees every settings group, and People & access only where the workspace has a directory", { timeout: 120_000 }, async t => {
  const withDirectory = await openApp(t, "/settings/people-and-access?tab=sso", admin)
  await withDirectory.settled(() => withDirectory.url() === "/settings/people-and-access?tab=sso" && withDirectory.headings().includes("People & access"), "the SSO tab opens")
  assert.deepEqual(withDirectory.settingsGroups(), [
    ["Personal", "Profile", "Session preferences", "Personal credentials"],
    ["Workspace", "People & access", "Usage", "Connections"],
    ["Administration", "Session execution", "Harnesses", "AI Gateway", "Security & privacy"],
  ])
  assert.deepEqual(withDirectory.peopleTabs(), ["Users", "Team members", "Teams", "Roles & permissions", "Single sign-on"])
  await withDirectory.opensSettingsSections({
    "session-preferences": "Session preferences", "personal-credentials": "Personal credentials", usage: "Usage",
    "people-and-access": "People & access", connections: "Connections",
    "session-execution": "Session execution", harnesses: "Harnesses", gateway: "AI Gateway", "security-privacy": "Security & privacy",
  }, { harnesses: "Coding harnesses", usage: "Usage analytics" })
  await withDirectory.visit("/settings/connections?provider=onepassword&view=workspace", { url: "/settings/connections?provider=onepassword&view=workspace", page: "settings-layout" })
  await withDirectory.visit("/?slack=connected", { url: "/settings/connections?provider=slack&view=workspace", heading: "Slack" })

  const withoutDirectory = await openApp(t, "/settings/people-and-access", { mode: "dev", me: { role: "admin" } })
  await withoutDirectory.settled(() => withoutDirectory.url() === "/settings" && withoutDirectory.headings().includes("Profile"), "People & access falls back to Profile")
  assert.deepEqual(withoutDirectory.settingsSection(), { menu: ["Profile"], shown: "Profile" })
  assert.equal(withoutDirectory.window.history.length, 1)
  assert.deepEqual(withoutDirectory.settingsGroups(), [
    ["Personal", "Profile", "Session preferences", "Personal credentials"],
    ["Workspace", "Usage", "Connections"],
    ["Administration", "Session execution", "Harnesses", "AI Gateway", "Security & privacy"],
  ])
})

test("with nobody signed in, every tab still opens, Settings shows nothing and Knowledge asks for an account", { timeout: 120_000 }, async t => {
  const app = await openApp(t, "/settings/gateway", { mode: "dev", me: null })
  // No account menu to open Settings from; the theme toggle takes its place.
  assert.deepEqual(app.rail(), ["Sessions", "Bots", "Automations", "Notifications", "Dark mode", "Customizations"])
  assert.equal(app.document.querySelector(".sidebar-rail .account-menu"), null)
  // The settings URL is kept as it is and no page is drawn for it.
  await app.settled(() => app.url() === "/settings/gateway" && app.page() === "", "Settings stays empty")
  assert.equal(app.document.title, "Settings · Moyai")
  await app.visit("/settings/connections?provider=github&view=workspace", { url: "/settings/connections?provider=github&view=account", page: "" })

  await app.visit("/board", { url: "/board", page: "kanban-panel" })
  await app.visit("/bots", { url: "/bots", page: "management-panel" })
  await app.visit("/automations", { url: "/automations", page: "management-panel automations-page" })
  await app.visit("/artifacts", { url: "/artifacts", page: "artifact-library" })
  await app.visit("/customizations/mcp", { url: "/customizations/mcp", heading: "MCPs" })
  await app.visit("/customizations/knowledge", { url: "/customizations/knowledge", heading: "Knowledge" })
  assert.match(app.document.querySelector("main")?.textContent ?? "", /Knowledge requires an account/)
  await app.visit("/", { url: "/", page: "home", heading: "What are we building?" })
})

test("an account without skills is not offered Skills in Customizations, but a Skills link still opens and says why", { timeout: 120_000 }, async t => {
  const app = await openApp(t, "/customizations/knowledge", admin)
  const links = () => [...app.document.querySelectorAll(".customizations-nav a")].map(link => `${link.textContent} ${link.getAttribute("href")}`)
  await app.settled(() => app.headings().includes("Knowledge"), "Knowledge opens")
  assert.deepEqual(links(), ["Knowledge /customizations/knowledge", "MCPs /customizations/mcp", "Agents /customizations/agents"])
  await app.visit("/customizations/skills", { url: "/customizations/skills", heading: "Skills" })
  assert.deepEqual(links(), ["Knowledge /customizations/knowledge", "Skills /customizations/skills", "MCPs /customizations/mcp", "Agents /customizations/agents"])
  assert.match(app.document.querySelector("main")?.textContent ?? "", /Skills aren’t enabled for this account/)
  await app.visit("/skills/helper", { url: "/customizations/skills/helper", heading: "Skills" })
  // Following a section link changes the address and the page.
  await app.click(app.document.querySelector('.customizations-nav a[href="/customizations/agents"]'), "Agents")
  await app.settled(() => app.url() === "/customizations/agents" && app.headings().includes("Agents"), "Agents opens")
})

test("a plugin's settings section may share a name with a property every object inherits", { timeout: 120_000 }, async t => {
  const app = await openApp(t, "/", admin)
  // The slot module the running app loaded, so these sections join the ones it draws.
  const { settingsSection } = await server!.ssrLoadModule("/settingsSection.ts") as typeof import("../src/settingsSection")
  const names = ["constructor", "toString"]
  const removals = names.map(id => settingsSection.register({ id, label: "Plugin " + id, icon: (() => null) as never, component: () => createElement("h2", null, "Page of " + id) }))
  t.after(() => removals.forEach(remove => remove()))

  // Opened first, so Settings looks the name up to wait for its code, and looks up every listed name to fetch ahead.
  await app.visit("/settings/constructor", { url: "/settings/constructor", page: "settings-layout", heading: "Page of constructor" })
  assert.deepEqual(app.settingsSection(), { menu: ["Plugin constructor"], shown: "Plugin constructor" })
  await app.visit("/settings/toString", { url: "/settings/toString", page: "settings-layout", heading: "Page of toString" })
  assert.deepEqual(app.settingsSection(), { menu: ["Plugin toString"], shown: "Plugin toString" })
  // The built-in sections still open beside them.
  await app.visit("/settings/usage", { url: "/settings/usage", page: "settings-layout", heading: "Usage analytics" })
  assert.deepEqual(app.settingsSection(), { menu: ["Usage"], shown: "Usage" })
})
