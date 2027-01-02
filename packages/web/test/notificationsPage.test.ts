import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { SessionNotification, SessionNotifications } from "@moyai/shared"
import { createServer } from "./viteServer"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis }
}

const line = (change: Partial<SessionNotification>): SessionNotification => ({
  id: "n1", kind: "asked", sessionId: "sess-1", sessionTitle: "Fix the build", from: "Ishaan", text: "@Tin can you look?",
  eventSeq: 4, createdAt: new Date(Date.now() - 5 * 60_000).toISOString(), read: false, answered: false, ...change,
})
const listOf = (notifications: SessionNotification[]): SessionNotifications => ({ notifications, unread: notifications.filter(item => !item.read).length })

/** The Notifications page and the tab's count, both on the one read the app gives them. */
async function mount(t: TestContext, initial: SessionNotification[], options: { fail?: () => boolean; failRead?: boolean; holdRead?: (ids?: string[]) => Promise<void> | undefined; refuseRead?: () => boolean } = {}) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/notifications", pretendToBeVisual: true })
  const cleanup: (() => unknown)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  let held = initial
  const requests: { path: string; body?: { ids?: string[]; reader?: string } }[] = []
  const fetchStub = async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { ids?: string[]; reader?: string }
      requests.push({ path, body })
      if (options.failRead) return Response.json({ error: "Could not mark it read." }, { status: 500 })
      held = held.map(item => !body.ids || body.ids.includes(item.id) ? { ...item, read: true } : item)
      const answer = listOf(held)
      await options.holdRead?.(body.ids)
      if (options.refuseRead?.()) return Response.json({ error: "You are signed in as someone else now. Reload the page." }, { status: 409 })
      return Response.json(answer)
    }
    requests.push({ path })
    if (options.fail?.()) return Response.json({ error: "List unavailable" }, { status: 500 })
    return Response.json(listOf(held))
  }
  const globals = {
    window, document: window.document, Event: window.Event, CustomEvent: window.CustomEvent, Element: window.Element, HTMLElement: window.HTMLElement,
    Node: window.Node, MutationObserver: window.MutationObserver, fetch: fetchStub, localStorage: window.localStorage,
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { NotificationsPage } = await server.ssrLoadModule("/components/NotificationsPage.tsx") as typeof import("../src/components/NotificationsPage")
  const { useNotifications, NotificationCount, unreadLabel } = await server.ssrLoadModule("/components/useNotifications.tsx") as typeof import("../src/components/useNotifications")
  const { createRoot } = await import("react-dom/client")
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = createRoot(document.querySelector("#root")!)
  cleanup.push(async () => { await act(async () => { root.unmount(); await new Promise(resolve => setTimeout(resolve, 0)) }); client.clear() })
  const opened: SessionNotification[] = []
  let account = "user-1"
  function Host() {
    const notifications = useNotifications(account)
    return React.createElement(React.Fragment, null,
      React.createElement("nav", { "aria-label": unreadLabel("Notifications", notifications.unread) }, React.createElement(NotificationCount, { count: notifications.unread })),
      React.createElement(NotificationsPage, { notifications, onOpenSession: item => void opened.push(item) }))
  }
  await act(async () => root.render(React.createElement(QueryClientProvider, { client }, React.createElement(Host))))
  const page = () => document.querySelector(".notifications-page")?.textContent ?? ""
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.ok(done(), page())
  }
  await until(() => !document.querySelector(".notifications-page[aria-busy]") && !page().includes("Loading notifications"))
  return {
    page, until, requests, opened,
    /** Another account signs in, in the same page. */
    switchAccount: (id: string, lines: SessionNotification[]) => act(async () => {
      account = id
      held = lines
      root.render(React.createElement(QueryClientProvider, { client }, React.createElement(Host)))
    }),
    count: () => document.querySelector("nav .nav-count")?.textContent ?? "",
    tab: () => document.querySelector("nav")!.getAttribute("aria-label"),
    lines: () => [...document.querySelectorAll<HTMLButtonElement>(".notification-lines button")],
    click: (name: string) => act(async () => {
      const button = [...document.querySelectorAll("button")].find(item => (item.textContent ?? "").includes(name))
      assert.ok(button, `${name}: ${page()}`)
      button.click()
    }),
  }
}

test("with no notifications the page says so in one sentence, and the tab carries no count", { timeout: 20000 }, async t => {
  const view = await mount(t, [])
  assert.match(view.page(), /^NotificationsNo notificationsWhen a teammate asks you into a session or replies to you, it shows here\.$/)
  assert.equal(document.querySelectorAll("h1").length, 1)
  assert.equal(view.count(), "")
  assert.equal(view.tab(), "Notifications")
  assert.equal(view.page().includes("Mark all read"), false)
})

test("an unread line is marked as unread, a read one is not, and opening a line opens its session and marks it read", { timeout: 20000 }, async t => {
  const title = "Investigate why the nightly build of the billing service fails on the retry path after the cache is cleared"
  const from = "Bartholomew Featherstonehaugh-Cholmondeley"
  const view = await mount(t, [
    line({ id: "n1", from, sessionTitle: title }),
    line({ id: "n2", kind: "replied", from: "Moe", text: "Looks right to me.", sessionId: "sess-2", sessionTitle: "Plan the launch", read: true }),
  ])
  const [unread, read] = view.lines()
  // The whole name and title are there to be read: nothing is cut off in the words themselves.
  assert.equal(unread.querySelector(".notification-what")?.textContent, `${from} asked you into ${title}`)
  assert.equal(unread.getAttribute("aria-label"), `Unread. ${from} asked you into ${title}`)
  assert.equal(unread.dataset.unread, "true")
  assert.equal(unread.querySelector("time")?.textContent, "5m ago")
  assert.equal(read.querySelector(".notification-what")?.textContent, "Moe replied in Plan the launch")
  assert.equal(read.dataset.unread, undefined)
  assert.equal(read.getAttribute("aria-label"), "Moe replied in Plan the launch")
  // No chips, headings or urgency words.
  assert.equal(/waiting on|new\b/i.test(view.page()), false)
  assert.equal(view.count(), "1")
  assert.equal(view.tab(), "Notifications, 1 unread")

  await act(async () => unread.click())
  assert.deepEqual(view.opened.map(item => item.sessionId), ["sess-1"])
  await view.until(() => view.count() === "")
  assert.deepEqual(view.requests.filter(request => request.body).map(request => request.body), [{ ids: ["n1"], reader: "user-1" }])
  assert.equal(view.lines()[0].dataset.unread, undefined)
  assert.equal(view.page().includes("Mark all read"), false)

  // A line already read opens its session and sends nothing.
  await act(async () => view.lines()[1].click())
  assert.deepEqual(view.opened.map(item => item.sessionId), ["sess-1", "sess-2"])
  assert.equal(view.requests.filter(request => request.body).length, 1)
})

test("Mark all read clears every line and the count together", { timeout: 20000 }, async t => {
  const view = await mount(t, Array.from({ length: 120 }, (_, index) => line({ id: `n${index}`, sessionId: `s${index}` })))
  assert.equal(view.lines().length, 120)
  assert.equal(view.count(), "99+")
  assert.equal(view.tab(), "Notifications, 120 unread")
  await view.click("Mark all read")
  await view.until(() => view.count() === "")
  assert.deepEqual(view.requests.at(-1), { path: "/api/notifications/read", body: { reader: "user-1" } })
  assert.equal(view.lines().every(item => item.dataset.unread === undefined), true)
  assert.equal(view.opened.length, 0)
})

test("a list that cannot be read says why and can be asked for again, and a failed mark is said", { timeout: 20000 }, async t => {
  let failing = true
  const view = await mount(t, [line({})], { fail: () => failing, failRead: true })
  assert.match(view.page(), /List unavailable/)
  assert.equal(view.page().includes("No notifications"), false)
  failing = false
  await view.click("Retry")
  await view.until(() => view.lines().length === 1)
  await view.click("Mark all read")
  await view.until(() => view.page().includes("Could not mark it read."))
  assert.equal(view.count(), "1")
})

test("a slow answer to an earlier mark never makes lines marked after it unread again", { timeout: 20000 }, async t => {
  let release = () => {}
  const first = new Promise<void>(resolve => { release = resolve })
  const view = await mount(t, [line({ id: "n1" }), line({ id: "n2", sessionId: "sess-2" })], { holdRead: ids => ids?.includes("n1") ? first : undefined })
  await act(async () => view.lines()[0].click())
  await view.click("Mark all read")
  // The second mark waits for the first, so the answers land in the order they were asked for.
  assert.equal(view.requests.filter(request => request.body).length, 1)
  await act(async () => release())
  await view.until(() => view.count() === "")
  assert.deepEqual(view.requests.filter(request => request.body).map(request => request.body), [{ ids: ["n1"], reader: "user-1" }, { reader: "user-1" }])
  assert.equal(view.lines().every(item => item.dataset.unread === undefined), true)
})

test("another account in the same page never sees the last account's lines", { timeout: 20000 }, async t => {
  const view = await mount(t, [line({ sessionTitle: "Private to the first account" })])
  assert.equal(view.count(), "1")
  await view.switchAccount("user-2", [])
  assert.equal(view.page().includes("Private to the first account"), false)
  assert.equal(view.count(), "")
  await view.until(() => view.page().includes("No notifications"))
})

test("a mark still waiting its turn when the account changes is never sent for the next account", { timeout: 20000 }, async t => {
  let release = () => {}
  const first = new Promise<void>(resolve => { release = resolve })
  const view = await mount(t, [line({ id: "n1" }), line({ id: "n2", sessionId: "sess-2" })], { holdRead: ids => ids?.includes("n1") ? first : undefined })
  await act(async () => view.lines()[0].click())
  await view.click("Mark all read")
  await view.switchAccount("user-2", [line({ id: "n9", sessionTitle: "The next account's own line" })])
  await view.until(() => view.page().includes("The next account's own line"))
  await act(async () => release())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
  // Only the first mark was sent, and its late answer does not replace what the next account sees.
  assert.deepEqual(view.requests.filter(request => request.body).map(request => request.body), [{ ids: ["n1"], reader: "user-1" }])
  assert.equal(view.count(), "1")
  assert.equal(view.lines()[0].dataset.unread, "true")
})

test("a mark refused after the account changed says nothing to the next account", { timeout: 20000 }, async t => {
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  let refuse = false
  const view = await mount(t, [line({ id: "n1" })], { holdRead: () => held, refuseRead: () => refuse })
  await act(async () => view.lines()[0].click())
  await view.switchAccount("user-2", [line({ id: "n9", sessionTitle: "The next account's own line" })])
  await view.until(() => view.page().includes("The next account's own line"))
  refuse = true
  await act(async () => release())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
  assert.equal(view.page().includes("signed in as someone else"), false)
  assert.equal(view.count(), "1")
})
