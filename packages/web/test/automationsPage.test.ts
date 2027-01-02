import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AutomationSchema, BotSchema, SessionSchema, type Automation, type HarnessEntry, type Session } from "@moyai/shared"
import { createServer } from "./viteServer"
import type { AutomationRoute } from "../src/appRoute"
import type { ModelItem } from "../src/v2-api"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis }
}
const stamp = "2026-12-01T12:00:00Z"
const make = (change: Partial<Automation>) => AutomationSchema.parse({
  id: "inbox", name: "Triage inbox", ownerId: "moe", triggerType: "cron", cronExpression: "*/15 * * * *", prompt: "Read my mail", createdAt: stamp, updatedAt: stamp, ...change,
})
const bot = BotSchema.parse({ id: "bot-1", name: "Build bot", ownerId: "moe", createdAt: stamp, updatedAt: stamp })
const run = SessionSchema.parse({
  id: "sess-1", title: "Nightly run", userId: "moe", modelId: "m", harnessId: "h", blueprintId: "b", automationId: "nightly", status: "paused", createdAt: stamp, updatedAt: stamp, lastActiveAt: stamp,
})

const harnesses = [{ id: "claude-code", name: "Claude Code" }, { id: "codex", name: "Codex" }] as HarnessEntry[]
const models = [{ id: "anthropic/claude-fable-5" }, { id: "bedrock/us.anthropic.claude-opus-5-6" }, { id: "openai/gpt-6.2-sol" }] as ModelItem[]
const defaults = { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" }

async function mount(t: TestContext, options: { automations: Automation[]; route?: Partial<AutomationRoute>; fail?: () => boolean; run?: { ok: boolean; sessionId: string | null }; sessions?: Session[]; wakes?: object[]; botReach?: Record<string, object>; desktop?: Map<string, string>; models?: ModelItem[]; defaults?: typeof defaults | null }) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/automations", pretendToBeVisual: true })
  if (options.desktop) window.moyaiDesktop = { notify() {}, setBadge() {}, onCommand: () => () => {} } as unknown as typeof window.moyaiDesktop
  const cleanup: (() => unknown)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  // jsdom does not lay out, so it has no scrolling.
  window.Element.prototype.scrollIntoView = () => {}
  let automations = options.automations
  let failures = 0
  let setSessions!: (sessions: Session[]) => void
  let setModels!: (models: ModelItem[]) => void
  const requests: { method: string; path: string; body?: Record<string, unknown> }[] = []
  const fetchStub = async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET"
    if (method !== "GET") requests.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (path.startsWith("/api/bots")) return Response.json({ bots: [bot] })
    if (path === "/api/sharing-groups") return Response.json({ teams: [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }], organizations: [{ id: "org-1", name: "Acme" }, { id: "org-2", name: "Acme Labs" }] })
    if (options.fail?.()) { failures++; return Response.json({ error: "List unavailable" }, { status: 500 }) }
    if (path.endsWith("/runs")) return Response.json({ statuses: { "sess-1": "failed" } })
    if (path.startsWith("/api/automations/wakes/")) return Response.json({ ok: true })
    const id = path.split("/")[3]
    if (path.endsWith("/run")) return Response.json(options.run ?? { ok: false, sessionId: null })
    if (method === "POST") {
      automations = [make({ ...JSON.parse(String(init!.body)), id: "made" }), ...automations]
      return Response.json({ automation: automations[0] })
    }
    if (method === "PATCH") {
      automations = automations.map(item => item.id === id ? { ...item, ...JSON.parse(String(init!.body)) } : item)
      return Response.json({ automation: automations.find(item => item.id === id) })
    }
    if (method === "DELETE") { automations = automations.filter(item => item.id !== id); return Response.json({ ok: true }) }
    return Response.json({ automations, people: { ana: "Ana", ben: "Ben" }, botReach: options.botReach, nextRuns: {}, sessionWakes: requests.some(request => request.path.includes("/wakes/")) ? [] : options.wakes })
  }
  const globals = {
    window, document: window.document, Event: window.Event, CustomEvent: window.CustomEvent, Element: window.Element, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    DocumentFragment: window.DocumentFragment, fetch: fetchStub, requestAnimationFrame: window.requestAnimationFrame.bind(window),
    localStorage: options.desktop ? { getItem: (key: string) => options.desktop!.get(key) ?? null, setItem: (key: string, value: string) => void options.desktop!.set(key, value) } : window.localStorage,
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window), getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { AutomationsPage } = await server.ssrLoadModule("/components/AutomationsPage.tsx") as typeof import("../src/components/AutomationsPage")
  const { createRoot } = await import("react-dom/client")
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = createRoot(document.querySelector("#root")!)
  // A dialog still open here sends its last event on a timer, which needs this window's globals.
  cleanup.push(async () => { await act(async () => { root.unmount(); await new Promise(resolve => setTimeout(resolve, 0)) }); client.clear() })
  const opened: string[] = []
  let route: AutomationRoute = { tab: "automations", automationId: null, q: "", ...options.route }
  function Host() {
    const [current, setCurrent] = React.useState(route)
    const [sessions, updateSessions] = React.useState(options.sessions ?? [run])
    route = current
    const [catalog, updateCatalog] = React.useState(options.models ?? models)
    setSessions = updateSessions
    setModels = updateCatalog
    return React.createElement(AutomationsPage, { route: current, navigate: setCurrent, sessions, harnesses, models: catalog, defaults: options.defaults === undefined ? defaults : options.defaults ?? undefined, accountId: "moe", ownerName: "Moe", onOpenSession: id => opened.push(id), onRunStarted: () => {} })
  }
  await act(async () => root.render(React.createElement(QueryClientProvider, { client }, React.createElement(Host))))
  const page = () => document.body.textContent ?? ""
  // Bounded wait for asynchronous renders; a fixed sleep flakes on loaded CI runners.
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.ok(done(), page())
  }
  const click = (name: string) => act(async () => {
    const button = [...document.querySelectorAll("button")].filter(item => (item.getAttribute("aria-label") ?? item.textContent ?? "").includes(name)).at(-1)
    assert.ok(button, `${name}: ${page()}`)
    button.click()
  })
  await until(() => !page().includes("Loading automation"))
  // A closing dialog hands focus back a moment later, which must happen before the page goes away.
  const settled = async () => {
    await until(() => client.isFetching() === 0)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  }
  return { page, click, until, settled, requests, opened, route: () => route, failures: () => failures, setSessions: (sessions: Session[]) => act(async () => setSessions(sessions)), setModels: (models: ModelItem[]) => act(async () => setModels(models)) }
}

const nightly = make({ id: "nightly", name: "Check the build", botId: "bot-1", lastRunAt: stamp, lastRunStatus: "failed", lastRunSessionId: "sess-1", lastRunError: "Could not clone" })

test("the list names who runs each automation, and a row opens its prompt and runs", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ enabled: false }), nightly] })
  await view.until(() => view.page().includes("Build bot"))
  const rows = [...document.querySelectorAll(".automation-list li")].map(row => row.textContent ?? "")
  assert.match(rows[0], /Triage inbox.*Moyai.*Every 15 minutes.*Paused.*Never run/)
  assert.match(rows[1], /Check the build.*Build bot.*Failed/)
  await view.click("Check the build")
  assert.equal(view.route().automationId, "nightly")
  assert.match(view.page(), /Could not clone.*Created by.*Moe.*Runs with.*Build bot.*Read my mail/)
  await view.until(() => /Failed.*Nightly run/.test(document.querySelector(".automation-runs li")?.textContent ?? ""))
  await view.click("Nightly run")
  assert.deepEqual(view.opened, ["sess-1"])
})

test("search matches the bot's name", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({}), nightly], route: { q: "build BOT" } })
  await view.until(() => document.querySelectorAll(".automation-list li").length === 1)
  assert.match(view.page(), /Check the build/)
})

test("a refused run explains itself until the next action, and pausing saves", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({})], route: { automationId: "inbox" } })
  await view.click("Run now")
  await view.until(() => view.page().includes("Not started."))
  await view.click("Pause")
  await view.until(() => view.page().includes("Resume"))
  assert.deepEqual(view.requests.at(-1), { method: "PATCH", path: "/api/automations/inbox", body: { enabled: false } })
  assert.doesNotMatch(view.page(), /Not started/)
})

test("the desktop app remembers a muted automation, and the browser does not offer it", { timeout: 60000 }, async t => {
  const bells = () => document.querySelectorAll('[aria-label="Notifications muted"]').length
  const items = async () => {
    const trigger = document.querySelector<HTMLButtonElement>('[aria-label="More actions"]')!
    await act(async () => { trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  }
  const choose = async (label: string) => {
    const item = (await items()).find(item => item.textContent === label)
    assert.ok(item, label)
    await act(async () => item.click())
  }
  // Each mount loads the app afresh, so only what was saved carries over, as when the app restarts.
  const saved = new Map<string, string>()
  const open = (t: TestContext) => mount(t, { automations: [make({})], route: { automationId: "inbox" }, desktop: saved })
  await t.test("mute", async t => {
    const view = await open(t)
    assert.equal(bells(), 0)
    await choose("Mute notifications")
    assert.equal(bells(), 1)
    await view.click("Automations")
    assert.equal(bells(), 1)
    await view.settled()
  })
  await t.test("unmute after a restart", async t => {
    const view = await open(t)
    assert.equal(bells(), 1)
    await choose("Unmute notifications")
    assert.equal(bells(), 0)
    await view.settled()
  })
  await t.test("still unmuted after another restart", async t => {
    const view = await open(t)
    assert.equal(bells(), 0)
    await view.settled()
  })
  await t.test("browser", async t => {
    const view = await mount(t, { automations: [make({})], route: { automationId: "inbox" } })
    assert.deepEqual((await items()).map(item => item.textContent), ["Edit", "Share", "Remove"])
    await act(async () => { document.querySelector('[role="menu"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
    await view.settled()
  })
})

test("a failed refresh keeps known run outcomes and does not call a schedule unscheduled", { timeout: 20000 }, async t => {
  let failing = false
  const view = await mount(t, { automations: [nightly], route: { automationId: "nightly" }, fail: () => failing })
  const row = () => document.querySelector(".automation-runs li")?.textContent ?? ""
  await view.until(() => /Failed.*Nightly run/.test(row()))
  assert.match(view.page(), /Next run.*Not scheduled/)
  failing = true
  await view.setSessions([{ ...run, status: "idle" }])
  await view.until(() => view.failures() > 0)
  assert.match(row(), /Failed/)
  await view.click("Run now")
  await view.until(() => view.page().includes("List unavailable"))
  assert.match(view.page(), /Next run.*Unavailable/)
})

test("a new automation runs with Moyai by default and opens once saved", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [] })
  assert.match(view.page(), /No automations yet/)
  await view.click("New automation")
  await view.click("Weekly account brief")
  await view.click("Create automation")
  await view.until(() => view.route().automationId === "made")
  assert.equal(view.requests[0].body?.botId, null)
  assert.equal(view.requests[0].body?.modelId, null)
  assert.ok(!("harnessId" in view.requests[0].body!), "an untouched harness follows the server default")
  assert.equal(view.requests[0].body?.cronExpression, "0 9 * * 1")
  assert.match(view.page(), /Weekly account brief created/)
})

const choose = async (view: Awaited<ReturnType<typeof mount>>, picker: string, option: string) => {
  await view.click(picker)
  await view.until(() => [...document.querySelectorAll("[role=option]")].some(item => item.textContent?.includes(option)))
  await act(async () => {
    [...document.querySelectorAll<HTMLElement>("[role=option]")].find(item => item.textContent?.includes(option))!.click()
  })
  // Let Radix finish restoring focus before opening the next picker.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
}

const edit = async (view: Awaited<ReturnType<typeof mount>>) => {
  const trigger = document.querySelector<HTMLElement>('[aria-label="More actions"]')!
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  await view.until(() => !!document.querySelector("[role=menuitem]"))
  await act(async () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(item => item.textContent === "Edit")!.click())
  await view.until(() => view.page().includes("Edit automation"))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
}

test("an automation picks its own harness and model, and shows them", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({})], route: { automationId: "inbox" } })
  assert.match(view.page(), /Harness.*Claude Code.*Model.*Workspace default/)
  await edit(view)
  await choose(view, "Model", "claude-opus-5-6")
  await view.click("Save changes")
  await view.until(() => /Model.*bedrock\/us\.anthropic\.claude-opus-5-6/.test(view.page()) && view.page().includes("updated"))
  assert.equal(view.requests.at(-1)?.body?.modelId, "bedrock/us.anthropic.claude-opus-5-6")
  await view.settled()
})

const github = { triggerType: "webhook", webhookProvider: "github", cronExpression: null, botId: "bot-1", triggerFilter: { repository: "acme/app", eventType: "push", textContains: "deploy" } } as const
for (const [kind, change] of [["schedule", { webhookProvider: "slack" as const }], ["GitHub", github]] as const) {
  test(`renaming a ${kind} automation sends back no trigger settings, so ones the form does not show stay`, { timeout: 20000 }, async t => {
    const view = await mount(t, { automations: [make(change)], route: { automationId: "inbox" } })
    const type = (label: string, value: string) => act(async () => {
      const input = [...document.querySelectorAll("label")].find(item => item.textContent?.startsWith(label))!.querySelector("input")!
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value)
      input.dispatchEvent(new window.Event("input", { bubbles: true }))
    })
    await edit(view)
    await type("Name", "Renamed")
    await view.click("Save changes")
    await view.until(() => view.requests.length === 1 && !view.page().includes("Edit automation"))
    const sent = view.requests[0].body!
    assert.equal(sent.name, "Renamed")
    for (const key of ["triggerType", "webhookProvider", "triggerFilter"]) assert.ok(!(key in sent), key)
    await view.settled()
    if (kind !== "GitHub") return
    await edit(view)
    await type("Repository", "acme/other")
    await view.click("Save changes")
    await view.until(() => view.requests.length === 2 && !view.page().includes("Edit automation"))
    assert.deepEqual([view.requests[1].body?.webhookProvider, view.requests[1].body?.triggerFilter], ["github", { repository: "acme/other", eventType: "push" }])
    await view.settled()
  })
}

test("another harness gets a model it can run, and going back returns to the workspace default", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({})], route: { automationId: "inbox" } })
  await edit(view)
  await choose(view, "Harness", "Codex")
  await view.until(() => !!document.querySelector('[aria-label="Model, openai/gpt-6.2-sol"]'))
  await choose(view, "Harness", "Claude Code")
  await view.until(() => !!document.querySelector('[aria-label^="Model, Workspace default"]'))
  await choose(view, "Harness", "Codex")
  await view.click("Save changes")
  await view.until(() => view.page().includes("updated"))
  const body = view.requests.at(-1)?.body
  assert.deepEqual([body?.harnessId, body?.modelId], ["codex", "openai/gpt-6.2-sol"])
  await view.settled()
})

test("a harness tried on the way does not pin a model, even when the default is not the first match", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({})], route: { automationId: "inbox" }, defaults: { harnessId: "claude-code", modelId: "bedrock/us.anthropic.claude-opus-5-6" } })
  await edit(view)
  await choose(view, "Harness", "Codex")
  await view.until(() => !!document.querySelector('[aria-label="Model, openai/gpt-6.2-sol"]'))
  await choose(view, "Harness", "Claude Code")
  await view.until(() => !!document.querySelector('[aria-label^="Model, Workspace default"]'))
  await view.click("Save changes")
  await view.until(() => view.page().includes("updated"))
  assert.equal(view.requests.at(-1)?.body?.modelId, null)
  await view.settled()
})

for (const [missing, options] of [["models", { models: [] as ModelItem[] }], ["workspace defaults", { defaults: null }]] as const) {
  test(`without the ${missing}, a save leaves the harness and model alone`, { timeout: 20000 }, async t => {
    const view = await mount(t, { automations: [make({ harnessId: "codex", modelId: "openai/gpt-6.2-sol" })], ...options })
    await view.click("Triage inbox")
    await edit(view)
    assert.equal(document.querySelector('[aria-label^="Harness,"]'), null)
    assert.match(view.page(), /Saving keeps the current harness/)
    await view.click("Save changes")
    await view.until(() => view.page().includes("updated"))
    await view.click("Automations")
    await view.click("New automation")
    await view.click("Weekly account brief")
    assert.equal(document.querySelector('[aria-label^="Harness,"], [aria-label^="Model,"]'), null)
    assert.match(view.page(), /uses the workspace defaults/)
    await view.click("Create automation")
    await view.until(() => view.route().automationId === "made")
    for (const { body } of view.requests) assert.ok(!("harnessId" in body!) && !("modelId" in body!))
    await view.settled()
  })

  test(`without the ${missing}, a saved model can still go back to the workspace default`, { timeout: 20000 }, async t => {
    const view = await mount(t, { automations: [make({ modelId: "gone/model" })], route: { automationId: "inbox" }, ...options })
    await edit(view)
    await choose(view, "Model", "Workspace default")
    await choose(view, "Model", "gone/model")
    await choose(view, "Model", "Workspace default")
    await view.click("Save changes")
    await view.until(() => view.page().includes("updated"))
    assert.equal(view.requests.at(-1)?.body?.modelId, null)
    assert.ok(!("harnessId" in view.requests.at(-1)!.body!))
    await view.settled()
  })
}

test("harness and model appear once the models load", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({})], route: { automationId: "inbox" }, models: [] })
  await edit(view)
  await view.setModels(models)
  await choose(view, "Harness", "Codex")
  await view.click("Save changes")
  await view.until(() => view.page().includes("updated"))
  assert.deepEqual([view.requests.at(-1)?.body?.harnessId, view.requests.at(-1)?.body?.modelId], ["codex", "openai/gpt-6.2-sol"])
  await view.settled()
})

test("a saved model that cannot run on the workspace harness gives way to the workspace default", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ harnessId: "codex", modelId: "openai/gpt-6.2-sol" })], route: { automationId: "inbox" } })
  await edit(view)
  await choose(view, "Harness", "Claude Code")
  await view.click("Save changes")
  await view.until(() => view.page().includes("updated"))
  assert.deepEqual([view.requests.at(-1)?.body?.harnessId, view.requests.at(-1)?.body?.modelId], ["claude-code", null])
  await view.settled()
})

test("a bot's automation offers no harness or model and leaves the saved ones alone", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ botId: "bot-1", modelId: "openai/gpt-6.2-sol" })], route: { automationId: "inbox" } })
  await view.until(() => view.page().includes("Build bot"))
  assert.doesNotMatch(view.page(), /Harness/)
  await edit(view)
  assert.match(view.page(), /this bot’s harness, model and tools/)
  assert.equal(document.querySelector('[aria-label^="Model"]'), null)
  await view.click("Save changes")
  await view.until(() => view.page().includes("updated"))
  assert.ok(!("modelId" in view.requests.at(-1)!.body!) && !("harnessId" in view.requests.at(-1)!.body!))
  await view.settled()
})

test("a failed load offers a retry, and an unknown link says so", { timeout: 20000 }, async t => {
  let failing = true
  const view = await mount(t, { automations: [make({})], route: { automationId: "gone" }, fail: () => failing })
  await view.until(() => view.page().includes("List unavailable"))
  assert.doesNotMatch(view.page(), /not found/)
  failing = false
  await view.click("Retry")
  await view.until(() => view.page().includes("Automation not found"))
})

test("a recurring timer set in a bot's chat is listed with that bot, opens the chat and can be removed", { timeout: 20000 }, async t => {
  const chat = SessionSchema.parse({ ...run, id: "chat", title: "Build bot", botId: bot.id, isBotChat: true, automationId: null })
  const wake = { id: "wake-1", sessionId: "chat", sessionTitle: "Build bot", prompt: "Check mobile\nThen report", dueAt: "2026-12-02T09:00:00Z", cron: "0 9 * * *", timezone: "UTC", watch: null, destination: "session" }
  const once = { ...wake, id: "wake-2", prompt: "Look again later", cron: null }
  const view = await mount(t, { automations: [], sessions: [chat], wakes: [wake, once] })
  await view.until(() => /Check mobile.*Build bot/.test(view.page()))
  const rows = [...document.querySelectorAll(".automation-list li")].map(row => row.textContent ?? "")
  assert.equal(rows.length, 1, "a one-time reminder isn't an automation")
  assert.match(rows[0], /Check mobile.*Build bot.*Every day at/)
  await view.click("Check mobile")
  assert.match(view.page(), /Then report/)
  await view.click("Open chat")
  assert.deepEqual(view.opened, ["chat"])
  await view.click("Remove")
  await view.click("Remove schedule")
  await view.until(() => view.page().includes("No automations yet"))
  await view.settled()
  assert.deepEqual(view.requests.map(request => `${request.method} ${request.path}`), ["DELETE /api/automations/wakes/wake-1"])
})

const openMenu = (label: string) => act(async () => {
  document.querySelector(`[aria-label="${label}"]`)!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
})
const chooseItem = (name: string) => act(async () => {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(value => value.textContent === name)
  assert.ok(item, name)
  item.click()
})

const openLabelled = (prefix: string) => act(async () => {
  document.querySelector(`[aria-label^="${prefix}"]`)!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
})
const items = (role: string) => [...document.querySelectorAll<HTMLElement>(`[role="${role}"]`)]
const pick = (role: string, name: string) => act(async () => {
  const item = items(role).find(value => value.textContent === name)
  assert.ok(item, `${name} in ${items(role).map(value => value.textContent)}`)
  item.click()
})
const saveButton = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Save")!

test("sharing picks several teams or one organization by name", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({})], route: { automationId: "inbox" } })
  await openMenu("More actions")
  await chooseItem("Share")
  await view.until(() => !!document.querySelector('[aria-label="Who can use it, Only me"]'))
  await openLabelled("Who can use it")
  assert.deepEqual(items("menuitemradio").map(item => item.textContent), ["Only me", "Certain teams", "Acme", "Acme Labs"])
  await pick("menuitemradio", "Certain teams")
  assert.match(view.page(), /People in these teams can see, edit, pause and run it/)
  assert.equal(saveButton().disabled, true, "a team has to be chosen")
  await openLabelled("Teams, none chosen")
  await pick("menuitemcheckbox", "Alpha")
  await pick("menuitemcheckbox", "Beta")
  assert.equal(items("menuitemcheckbox").length, 2, "the list stays open for the next team")
  await act(async () => { document.querySelector('[role="menu"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
  await act(async () => saveButton().click())
  await view.until(() => /Shared withAlpha, Beta.*Runs useYour access/.test(view.page()))
  assert.deepEqual(view.requests.at(-1)?.body, { visibility: "team", teamIds: ["alpha", "beta"] })
  await view.settled()
  await openMenu("More actions")
  await chooseItem("Share")
  await openLabelled("Who can use it")
  await pick("menuitemradio", "Acme")
  await act(async () => saveButton().click())
  await view.until(() => /Shared withAcme/.test(view.page()))
  assert.deepEqual(view.requests.at(-1)?.body, { visibility: "organization", organizationId: "org-1" })
  await view.settled()
})

test("a teammate's run counts as started without a session to open", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ ownerId: "ana", sharedBy: "ana", visibility: "team", teamIds: ["alpha"] })], route: { automationId: "inbox" }, run: { ok: true, sessionId: null } })
  await view.click("Run now")
  await view.until(() => view.page().includes("Triage inbox is running."))
  assert.doesNotMatch(view.page(), /Not started/)
  await view.settled()
})

test("a teammate's automation names whose access runs use, and can be taken over but not removed", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ ownerId: "ana", sharedBy: "ana", visibility: "team", teamIds: ["alpha", "secret"] })], route: { automationId: "inbox" } })
  await view.until(() => /Shared withAlpha and 1 more.*Runs useAna’s access/.test(view.page()))
  await openMenu("More actions")
  assert.deepEqual([...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent), ["Edit", "Run with my access"])
  await chooseItem("Edit")
  assert.match(view.page(), /If you change anything except the name or schedule times, later runs use yours instead/)
  await view.click("Save changes")
  await view.until(() => view.page().includes("updated"))
  assert.equal(view.requests.at(-1)?.body?.expectedUpdatedAt, stamp)
  await view.settled()
  await openMenu("More actions")
  await chooseItem("Run with my access")
  await view.click("Use my access")
  await view.until(() => view.requests.at(-1)?.body?.takeOver === true)
  await view.settled()
})

const lent = { lends: true, tools: ["notion-search", "linear-read"], secrets: true, github: "app" }
const teamShare: Partial<Automation> = { visibility: "team", teamIds: ["alpha"], sharedBy: "ana", botId: "ana-bot" }

test("someone who can edit a lent bot's automation is told what they can reach, and it keeps that bot", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ ownerId: "ana", ...teamShare })], route: { automationId: "inbox" }, botReach: { "ana-bot": lent } })
  await edit(view)
  const page = view.page()
  assert.match(page, /You can change what this does. It keeps running with Ana’s bot/)
  assert.match(page, /make it use, or show them, everything the bot can reach/)
  for (const part of [/secrets saved on the bot/, /through Ana’s sign-in: notion-search, linear-read/, /Moyai GitHub App, on repositories Ana can see/, /Slack app, instructions and memory/]) assert.match(page, part)
  assert.doesNotMatch(page, /later runs use your/)
  await view.click("Trigger")
  assert.deepEqual([...document.querySelectorAll('[role="option"]')].map(option => option.textContent), ["Schedule", "GitHub event"], "a new webhook's token would be shown to nobody")
  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click())
  await view.click("Save changes")
  await view.until(() => view.page().includes("updated"))
  assert.equal(view.requests.at(-1)?.body?.expectedUpdatedAt, stamp)
  await view.settled()
})

test("a bot nobody chose to lend still can't have its work changed by others", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ ownerId: "ana", ...teamShare })], route: { automationId: "inbox" }, botReach: { "ana-bot": { lends: false } } })
  await edit(view)
  assert.match(view.page(), /This runs with Ana’s bot. You can change its name and schedule/)
  assert.doesNotMatch(view.page(), /everything the bot can reach/)
  await view.settled()
})

for (const [name, reach, expected] of [
  ["what a lent bot can reach", lent, /everything the bot can reach.*secrets saved on the bot.*through your sign-in: notion-search, linear-read.*repositories you can see.*anything added to the bot later/],
  ["how to lend a bot on everything", { lends: false, tools: "all", github: "owner" }, /can use all your connectors and your GitHub account.*choose Manual under Tools and pick its connectors, then set GitHub for automations to Moyai GitHub App/],
  ["how to lend a bot on all connectors", { lends: false, tools: "all", github: "app" }, /can use all your connectors\. To let them.*pick its connectors\./],
  ["how to lend a bot on the owner's GitHub", { lends: false, tools: [], github: "owner" }, /uses your GitHub account\. To let them, open the bot’s settings\s+and set GitHub/],
  ["no more than it knows", undefined, /Runs keep using the bot and its owner’s access, so other people can’t change the prompt or trigger/],
] as const) test(`the share dialog says ${name}`, { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ botId: "bot-1" })], route: { automationId: "inbox" }, botReach: reach && { "bot-1": reach } })
  await openMenu("More actions")
  await chooseItem("Share")
  assert.doesNotMatch(view.page(), /everything the bot can reach|To let them/, "nothing is shared yet")
  await openLabelled("Who can use it")
  await pick("menuitemradio", "Acme")
  assert.match(view.page(), expected)
  await view.settled()
})

test("the owner sees who last changed the work before taking it back", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ botId: "bot-1", visibility: "team", teamIds: ["alpha"], sharedBy: "moe", editedBy: "ben" })], route: { automationId: "inbox" }, botReach: { "bot-1": lent } })
  await view.until(() => /Last changed byBen/.test(view.page()))
  await edit(view)
  assert.match(view.page(), /Ben last changed what this does. Read the prompt and script first: saving makes this version yours/)
  assert.match(view.page(), /through your sign-in/)
  await view.settled()
})

test("local automation models follow the selected harness source", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({})], route: { automationId: "inbox" },
    defaults: { harnessId: "claude-code", modelId: "native-default" },
    models: [
      { id: "native-default", provider: "local", harnessIds: ["claude-code"] },
      { id: "openai/gpt-6.2-sol", provider: "openai", harnessIds: ["codex"] },
    ] })
  await edit(view)
  await view.click("Model")
  const options = () => [...document.querySelectorAll('[role="option"]')].map(option => option.textContent)
  assert.deepEqual(options(), ["Workspace default (Agent’s configured model)", "Agent’s configured model"])
  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  await choose(view, "Harness", "Codex")
  await view.click("Model")
  assert.deepEqual(options(), ["Workspace default (openai/gpt-6.2-sol)", "openai/gpt-6.2-sol"])
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].at(-1)!.click())
  await view.click("Save changes")
  await view.until(() => view.page().includes("updated"))
  assert.deepEqual([view.requests.at(-1)?.body?.harnessId, view.requests.at(-1)?.body?.modelId], ["codex", "openai/gpt-6.2-sol"])
  await view.settled()
})

test("the person it runs as can end the say of someone who shared and then unshared it", { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make({ sharedBy: "ana" })], route: { automationId: "inbox" } })
  await openMenu("More actions")
  await chooseItem("Share")
  assert.match(view.page(), /The person who shared it can still see and change it while they’re in a team or organization it was shared with/)
  assert.equal(saveButton().disabled, false)
  await act(async () => saveButton().click())
  await view.until(() => view.requests.length === 1)
  assert.deepEqual(view.requests[0].body, { visibility: "private" })
  await view.settled()
})

for (const [name, change] of [
  ["runs what they shared and unshared", { sharedBy: "moe" }],
  ["never shared it", {}],
  ["shared and unshared what someone else runs", { sharedBy: "moe", ownerId: "ben" }],
] as const) test(`someone who ${name} is not warned about another sharer`, { timeout: 20000 }, async t => {
  const view = await mount(t, { automations: [make(change)], route: { automationId: "inbox" } })
  await openMenu("More actions")
  await chooseItem("Share")
  assert.doesNotMatch(view.page(), /The person who shared it/)
  assert.equal(saveButton().disabled, true)
  await view.settled()
})
