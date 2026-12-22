import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { MemoryRouter, useNavigate } from "react-router"
import { useAppRoute, type AppNavigation } from "../src/routing"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options?: { url?: string }) => { window: Window & typeof globalThis }
}

function mountWithRouter(initialEntries: string[], isAdmin = false) {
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
    nav = useAppRoute(isAdmin)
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

test("useAppRoute derives route state from React Router and supports back/forward across tabs and filters", () => {
  const harness = mountWithRouter(["/sessions/sess-1"])
  try {
    assert.deepEqual(harness.nav.route, { tab: "sessions", sessionId: "sess-1" })

    act(() => harness.nav.navigate({ tab: "board", scope: { kind: "project", folderId: "proj-1" }, layout: "list", q: "bug", harnessId: "codex" }))
    assert.equal(harness.nav.pathname, "/board")
    assert.equal(harness.nav.search, "?project=proj-1&layout=list&q=bug&harness=codex")
    assert.deepEqual(harness.nav.route, {
      tab: "board",
      scope: { kind: "project", folderId: "proj-1" },
      layout: "list",
      q: "bug",
      harnessId: "codex",
    })

    act(() => harness.nav.navigate({ tab: "settings", section: "git" }))
    assert.equal(harness.nav.pathname, "/settings/git")
    assert.deepEqual(harness.nav.route, { tab: "settings", section: "git" })

    act(() => harness.rawNavigate(-1))
    assert.equal(harness.nav.pathname, "/board")
    assert.equal(harness.nav.search, "?project=proj-1&layout=list&q=bug&harness=codex")

    act(() => harness.rawNavigate(-1))
    assert.equal(harness.nav.pathname, "/sessions/sess-1")
    assert.deepEqual(harness.nav.route, { tab: "sessions", sessionId: "sess-1" })

    act(() => harness.rawNavigate(1))
    assert.equal(harness.nav.pathname, "/board")
  } finally {
    harness.unmount()
  }
})

test("useAppRoute replaces a legacy Board filter URL with its canonical harness URL", () => {
  const harness = mountWithRouter(["/board?layout=list&agent=codex#top"])
  try {
    assert.equal(harness.nav.search, "?layout=list&harness=codex")
    assert.equal(harness.nav.hash, "#top")
    assert.deepEqual(harness.nav.route, {
      tab: "board", scope: { kind: "all" }, layout: "list", q: "", harnessId: "codex",
    })
  } finally {
    harness.unmount()
  }
})

test("useAppRoute canonicalizes /settings/profile and normalizes OAuth return params", () => {
  const canonical = mountWithRouter(["/settings/profile#top"])
  try {
    assert.equal(canonical.nav.pathname, "/settings")
    assert.equal(canonical.nav.hash, "#top")
    assert.deepEqual(canonical.nav.route, { tab: "settings", section: "profile" })
  } finally {
    canonical.unmount()
  }

  const oauth = mountWithRouter(["/?github=connected"])
  try {
    assert.equal(oauth.nav.pathname, "/settings/git")
    assert.equal(oauth.nav.search, "")
    assert.deepEqual(oauth.nav.githubReturn, { result: "connected", error: null })
  } finally {
    oauth.unmount()
  }

  const slackErr = mountWithRouter(["/?slack_error=denied"], true)
  try {
    assert.equal(slackErr.nav.pathname, "/settings/slack")
    assert.equal(slackErr.nav.search, "?slack_error=denied")
    assert.equal(slackErr.nav.slackError, "denied")
    act(() => slackErr.nav.clearSlackError())
    assert.equal(slackErr.nav.search, "")
    assert.equal(slackErr.nav.slackError, null)
  } finally {
    slackErr.unmount()
  }
})
