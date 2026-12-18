import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { MemoryRouter, useNavigate } from "react-router"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options?: { url?: string }) => { window: Window & typeof globalThis }
}
import {
  SETTINGS_SECTIONS,
  clearSlackReturn,
  consumePendingRoute,
  parseRoute,
  parseSessionId,
  readSlackReturn,
  routePath,
  savePendingRoute,
  sessionPath,
  useAppRoute,
  type AppNavigation,
} from "../src/routing"

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) },
  }
}

function mountWithRouter(initialEntries: string[]) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "https://moyai.example.com/",
  })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
  globalThis.window = dom.window as unknown as Window & typeof globalThis
  globalThis.document = dom.window.document
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let nav!: AppNavigation
  let rawNavigate!: ReturnType<typeof useNavigate>

  function Probe() {
    nav = useAppRoute()
    rawNavigate = useNavigate()
    return null
  }

  const container = dom.window.document.getElementById("root")!
  const root = createRoot(container)
  act(() => {
    root.render(
      React.createElement(MemoryRouter, { initialEntries }, React.createElement(Probe)),
    )
  })

  return {
    get nav() { return nav },
    get rawNavigate() { return rawNavigate },
    unmount() {
      act(() => root.unmount())
      globalThis.window = prevWindow
      globalThis.document = prevDocument
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv
      dom.window.close()
    },
  }
}

test("parseRoute and routePath round-trip every tab, session, and settings section", () => {
  assert.deepEqual(parseRoute("/"), { tab: "sessions", sessionId: null })
  assert.deepEqual(parseRoute("/sessions/sess-123"), { tab: "sessions", sessionId: "sess-123" })
  assert.deepEqual(parseRoute("/sessions/sess-123/"), { tab: "sessions", sessionId: "sess-123" })
  assert.deepEqual(parseRoute("/sessions/sess%2Fwith%20space"), { tab: "sessions", sessionId: "sess/with space" })
  assert.deepEqual(parseRoute("/sessions/%E0%A4%A"), { tab: "sessions", sessionId: null })
  assert.deepEqual(parseRoute("/sessions/%20%20"), { tab: "sessions", sessionId: null })
  assert.deepEqual(parseRoute("/sessions"), { tab: "sessions", sessionId: null })
  assert.deepEqual(parseRoute("/sessions/sess-123/extra"), { tab: "sessions", sessionId: null })

  for (const tab of ["bots", "automations", "skills", "integrations"] as const) {
    assert.deepEqual(parseRoute(`/${tab}`), { tab })
    assert.deepEqual(parseRoute(`/${tab}/`), { tab })
    assert.equal(routePath({ tab }), `/${tab}`)
  }

  assert.deepEqual(parseRoute("/settings"), { tab: "settings", section: "profile" })
  assert.deepEqual(parseRoute("/settings/"), { tab: "settings", section: "profile" })
  assert.deepEqual(parseRoute("/settings/unknown"), { tab: "settings", section: "profile" })
  assert.equal(routePath({ tab: "settings", section: "profile" }), "/settings")

  for (const section of SETTINGS_SECTIONS) {
    assert.deepEqual(parseRoute(`/settings/${section}`), { tab: "settings", section })
    if (section !== "profile") {
      assert.equal(routePath({ tab: "settings", section }), `/settings/${section}`)
    }
  }

  assert.deepEqual(parseRoute("/unknown"), { tab: "sessions", sessionId: null })
  assert.equal(sessionPath(null), "/")
  assert.equal(sessionPath("sess/with space"), "/sessions/sess%2Fwith%20space")
  assert.equal(parseSessionId("/sessions/sess-42"), "sess-42")
  assert.equal(parseSessionId("/skills"), null)
})

test("savePendingRoute and consumePendingRoute preserve tabs, settings, and sessions across SSO redirects", () => {
  const storage = memoryStorage()
  for (const path of ["/sessions/sess-abc", "/skills", "/automations", "/settings/harnesses"]) {
    savePendingRoute(path, storage)
    assert.equal(consumePendingRoute("/", storage), path)
    assert.equal(consumePendingRoute("/", storage), null)
  }

  savePendingRoute("/settings/profile", storage)
  assert.equal(consumePendingRoute("/", storage), "/settings")

  savePendingRoute("/sessions/sess-abc", storage)
  assert.equal(consumePendingRoute("/sessions/sess-other", storage), null)
  assert.equal(consumePendingRoute("/", storage), null)

  savePendingRoute("/skills", storage)
  savePendingRoute("/", storage)
  assert.equal(consumePendingRoute("/", storage), null)

  // Legacy key written before the refactor still restores cleanly once.
  storage.setItem("moyai:sign-in-session", "sess-legacy")
  assert.equal(consumePendingRoute("/", storage), "/sessions/sess-legacy")
  assert.equal(consumePendingRoute("/", storage), null)
})

test("useAppRoute derives state from URL, supports back/forward, and retains active session behind other tabs", () => {
  const harness = mountWithRouter(["/sessions/sess-1"])
  try {
    assert.deepEqual(harness.nav.route, { tab: "sessions", sessionId: "sess-1" })
    assert.equal(harness.nav.activeSessionId, "sess-1")

    // Switching to another tab updates the URL while keeping activeSessionId for React.Activity draft preservation.
    act(() => harness.nav.selectTab("skills"))
    assert.equal(harness.nav.pathname, "/skills")
    assert.deepEqual(harness.nav.route, { tab: "skills" })
    assert.equal(harness.nav.activeSessionId, "sess-1")

    // Navigating into a specific settings section puts the section in the URL.
    act(() => harness.nav.openSettings("github"))
    assert.equal(harness.nav.pathname, "/settings/github")
    assert.deepEqual(harness.nav.route, { tab: "settings", section: "github" })
    assert.equal(harness.nav.activeSessionId, "sess-1")

    act(() => harness.nav.openSettings("slack"))
    assert.equal(harness.nav.pathname, "/settings/slack")
    assert.deepEqual(harness.nav.route, { tab: "settings", section: "slack" })

    // Browser back walks settings/slack -> settings/github -> skills -> sessions/sess-1.
    act(() => { void harness.rawNavigate(-1) })
    assert.deepEqual(harness.nav.route, { tab: "settings", section: "github" })

    act(() => { void harness.rawNavigate(-1) })
    assert.deepEqual(harness.nav.route, { tab: "skills" })

    act(() => { void harness.rawNavigate(-1) })
    assert.deepEqual(harness.nav.route, { tab: "sessions", sessionId: "sess-1" })

    // Browser forward returns to /skills.
    act(() => { void harness.rawNavigate(1) })
    assert.deepEqual(harness.nav.route, { tab: "skills" })

    // Opening Home clears activeSessionId.
    act(() => harness.nav.openSession(null))
    assert.equal(harness.nav.pathname, "/")
    assert.deepEqual(harness.nav.route, { tab: "sessions", sessionId: null })
    assert.equal(harness.nav.activeSessionId, null)
  } finally {
    harness.unmount()
  }
})

test("useAppRoute canonicalizes trailing slashes and /settings/profile without dropping search or hash", () => {
  const harness = mountWithRouter(["/settings/profile?x=1#top"])
  try {
    assert.equal(harness.nav.pathname, "/settings")
    assert.equal(harness.nav.search, "?x=1")
    assert.equal(harness.nav.hash, "#top")
    assert.deepEqual(harness.nav.route, { tab: "settings", section: "profile" })
  } finally {
    harness.unmount()
  }
})

test("a Slack link stays in the tab through reloads and failed sign-ins until its page clears it", () => {
  const storage = memoryStorage()
  const signIn = { signIn: true, token: "sealed-token" }
  assert.deepEqual(readSlackReturn("slack_sign_in=sealed-token", storage), signIn)
  // Every later load of the tab still has it: a reload, a failed attempt, the retry.
  for (let load = 0; load < 3; load++) assert.deepEqual(readSlackReturn("", storage), signIn)
  assert.deepEqual(readSlackReturn("slack_profile_link=payload.signature", storage), { signIn: false, token: "payload.signature" })
  assert.deepEqual(readSlackReturn("unrelated=1", storage), { signIn: false, token: "payload.signature" })
  clearSlackReturn(storage)
  assert.equal(readSlackReturn("", storage), null)
  const blocked = () => { throw new Error("Storage is blocked") }
  for (const none of [null, { getItem: blocked, setItem: blocked, removeItem: blocked }]) {
    assert.deepEqual(readSlackReturn("slack_sign_in=sealed-token", none), signIn)
    assert.equal(readSlackReturn("", none), null)
    clearSlackReturn(none)
  }
})
