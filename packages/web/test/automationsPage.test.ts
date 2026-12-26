import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AutomationSchema, BotSchema, SessionSchema, type Automation, type Session } from "@moyai/shared"
import { createServer } from "vite"
import type { AutomationRoute } from "../src/appRoute"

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

async function mount(t: TestContext, options: { automations: Automation[]; route?: Partial<AutomationRoute>; fail?: () => boolean }) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/automations", pretendToBeVisual: true })
  const cleanup: (() => unknown)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  let automations = options.automations
  let failures = 0
  let setSessions!: (sessions: Session[]) => void
  const requests: { method: string; path: string; body?: Record<string, unknown> }[] = []
  const fetchStub = async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET"
    if (method !== "GET") requests.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (path.startsWith("/api/bots")) return Response.json({ bots: [bot] })
    if (options.fail?.()) { failures++; return Response.json({ error: "List unavailable" }, { status: 500 }) }
    if (path.endsWith("/runs")) return Response.json({ statuses: { "sess-1": "failed" } })
    const id = path.split("/")[3]
    if (path.endsWith("/run")) return Response.json({ ok: false, sessionId: null })
    if (method === "POST") {
      automations = [make({ ...JSON.parse(String(init!.body)), id: "made" }), ...automations]
      return Response.json({ automation: automations[0] })
    }
    if (method === "PATCH") {
      automations = automations.map(item => item.id === id ? { ...item, ...JSON.parse(String(init!.body)) } : item)
      return Response.json({ automation: automations.find(item => item.id === id) })
    }
    if (method === "DELETE") { automations = automations.filter(item => item.id !== id); return Response.json({ ok: true }) }
    return Response.json({ automations, nextRuns: {} })
  }
  const globals = {
    window, document: window.document, Event: window.Event, CustomEvent: window.CustomEvent, Element: window.Element, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    DocumentFragment: window.DocumentFragment, fetch: fetchStub, requestAnimationFrame: window.requestAnimationFrame.bind(window),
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
  cleanup.push(async () => { await act(async () => root.unmount()); client.clear() })
  const opened: string[] = []
  let route: AutomationRoute = { tab: "automations", automationId: null, q: "", ...options.route }
  function Host() {
    const [current, setCurrent] = React.useState(route)
    const [sessions, updateSessions] = React.useState([run])
    route = current
    setSessions = updateSessions
    return React.createElement(AutomationsPage, { route: current, navigate: setCurrent, sessions, ownerName: "Moe", onOpenSession: id => opened.push(id), onRunStarted: () => {} })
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
  return { page, click, until, requests, opened, route: () => route, failures: () => failures, setSessions: (sessions: Session[]) => act(async () => setSessions(sessions)) }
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
  assert.equal(view.requests[0].body?.cronExpression, "0 9 * * 1")
  assert.match(view.page(), /Weekly account brief created/)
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
