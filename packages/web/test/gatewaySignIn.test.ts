import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import "fake-indexeddb/auto"
import type { SessionEvent } from "@moyai/shared"
import { DeviceSessions } from "../src/deviceSessions"
import React, { act } from "react"
import { MemoryRouter, useNavigate } from "react-router"
import { createServer } from "vite"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

async function signIn(t: TestContext, { localWorkspace = true, search = "", failStart = false, authenticated = false, early }: {
  localWorkspace?: boolean; search?: string; failStart?: boolean; authenticated?: boolean
  /** Answers the page fetched before the app's script arrived, by path. */
  early?: Record<string, Response>
} = {}) {
  const { window } = new JSDOM('<div id="root"></div>', { url: `http://localhost/${search}` })
  if (early) Object.assign(window, { moyaiBoot: { requests: Object.fromEntries(Object.entries(early)
    .map(([path, response]) => [path, { at: Date.now(), response: Promise.resolve(response) }])) } })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  const navigations: string[] = []
  const calls: string[] = []
  const location = Object.assign(new URL(window.location.href), {
    replace: (url: string) => navigations.push(url), assign: (url: string) => navigations.push(url),
  })
  const state = { failStart }
  const globals = {
    window, document: window.document, location, Event: window.Event, Element: window.Element,
    HTMLElement: window.HTMLElement, Node: window.Node, MutationObserver: window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: string) => {
      calls.push(input)
      if (input === "/api/auth/config") return Response.json({ mode: "litellm", localWorkspace, setupRequired: false, passwordSignIn: false, ssoSignIn: true })
      if (input === "/api/me") return authenticated
        ? Response.json({ user: { id: "local-user", email: "user@example.test", name: "Local user" } })
        : Response.json({}, { status: 401 })
      if (input === "/api/auth/litellm/start") return state.failStart
        ? Response.json({ error: "Gateway unavailable. Try again." }, { status: 503 })
        : Response.json({ url: "https://gateway.example.test/authorize?state=local" })
      throw new Error(`Unexpected request: ${input}`)
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { GatewaySignIn } = await server.ssrLoadModule("/components/GatewaySignIn.tsx") as typeof import("../src/components/GatewaySignIn")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(async () => root.unmount()))
  let navigate!: ReturnType<typeof useNavigate>
  const SignedIn = () => {
    navigate = useNavigate()
    return "Signed in"
  }
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: [`/${search}`] }, React.createElement(GatewaySignIn, { children: () => React.createElement(SignedIn) })))
  })
  const starts = () => calls.filter(path => path === "/api/auth/litellm/start").length
  const button = () => container.querySelector("button") as HTMLButtonElement
  return { container, navigations, calls, state, starts, button, window, open: (path: string) => act(async () => { await navigate(path) }) }
}

test("local web sign-in opens gateway SSO immediately", async t => {
  const page = await signIn(t)
  assert.equal(page.starts(), 1)
  assert.deepEqual(page.navigations, ["https://gateway.example.test/authorize?state=local"])
  assert.equal(page.container.querySelector("button"), null)
  assert.ok(page.container.querySelector("[aria-busy=true]"))
})

test("opening the local UI with a valid browser session never starts gateway consent", async t => {
  const page = await signIn(t, { authenticated: true })
  assert.equal(page.container.textContent, "Signed in")
  assert.equal(page.starts(), 0)
  assert.deepEqual(page.navigations, [])
  await act(async () => { page.window.dispatchEvent(new page.window.PageTransitionEvent("pageshow", { persisted: true })) })
  assert.equal(page.container.textContent, "Signed in")
  assert.equal(page.starts(), 0)
  assert.deepEqual(page.navigations, [])
})

test("a failed local SSO start offers a retry without automatically looping", async t => {
  const page = await signIn(t, { failStart: true })
  assert.equal(page.starts(), 1)
  assert.match(page.container.querySelector("[role=alert]")!.textContent!, /Gateway unavailable/)
  assert.equal(page.button().textContent, "Continue with SSO")
  await act(async () => { page.window.dispatchEvent(new page.window.PageTransitionEvent("pageshow", { persisted: true })) })
  assert.equal(page.starts(), 1)
  page.state.failStart = false
  await act(async () => page.button().click())
  assert.equal(page.starts(), 2)
  assert.deepEqual(page.navigations, ["https://gateway.example.test/authorize?state=local"])
})

test("a local sign-in notice stops automatic SSO and keeps manual retry available", async t => {
  const page = await signIn(t, { search: "?signin=cancelled" })
  assert.equal(page.starts(), 0)
  assert.match(page.container.textContent!, /Sign-in cancelled/)
  assert.equal(page.button().textContent, "Continue with SSO")
  await act(async () => page.button().click())
  assert.equal(page.starts(), 1)
})

test("hosted gateway sign-in keeps its existing button", async t => {
  const page = await signIn(t, { localWorkspace: false })
  assert.equal(page.starts(), 0)
  assert.equal(page.button().textContent, "Continue with LiteLLM")
  assert.deepEqual(page.navigations, [])
})

async function deviceCopy() {
  const store = new DeviceSessions("owner")
  const event: SessionEvent = {
    id: "event-1", seq: 1, sessionId: "session", runId: null, kind: "user_message",
    payload: { text: "private words" }, createdAt: new Date(0).toISOString(),
  }
  store.saveTranscript("session", [event])
  await store.flush()
  assert.ok(await store.readTranscript("session"))
  return store
}

test("a sign-in that has ended leaves nothing of it on the device", async t => {
  const store = await deviceCopy()
  await t.test("a reload that is still signed in keeps the copy", async t => {
    const page = await signIn(t, { authenticated: true })
    assert.equal(page.container.textContent, "Signed in")
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
    assert.ok(await store.readTranscript("session"))
  })
  await t.test("an expired cookie removes it", async t => {
    // /api/me answers 401 and the sign-in screen shows.
    const page = await signIn(t, { localWorkspace: false })
    assert.equal(page.button().textContent, "Continue with LiteLLM")
    for (let turn = 0; turn < 50 && await store.readTranscript("session"); turn++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(await store.readTranscript("session"), undefined)
  })
})

test("opening a session does not check the sign-in again", async t => {
  const page = await signIn(t, { authenticated: true })
  assert.deepEqual(page.calls, ["/api/auth/config", "/api/me"])
  await page.open("/sessions/sess-1")
  await page.open("/settings")
  assert.equal(page.container.textContent, "Signed in")
  assert.deepEqual(page.calls, ["/api/auth/config", "/api/me"])
})

const config = { mode: "litellm", localWorkspace: false, setupRequired: false, passwordSignIn: false, ssoSignIn: true }
const me = { user: { id: "local-user", email: "user@example.test", name: "Local user" } }

test("answers fetched while the app downloaded open it without asking again, and leaving the page discards the rest", async t => {
  const page = await signIn(t, { early: {
    "/api/auth/config": Response.json(config), "/api/me": Response.json(me), "/api/sessions": Response.json({ sessions: [] }),
  } })
  const early = () => Object.keys((page.window as unknown as { moyaiBoot: { requests: object } }).moyaiBoot.requests)
  assert.equal(page.container.textContent, "Signed in")
  assert.deepEqual(page.calls, [])
  assert.deepEqual(early(), ["/api/sessions"], "the app takes the list when it mounts")
  await act(async () => { page.window.dispatchEvent(new page.window.PageTransitionEvent("pagehide")) })
  assert.deepEqual(early(), [], "a page restored later asks again")
})

test("a signed-out early answer is checked live and leaves nothing for the next account", async t => {
  const page = await signIn(t, { localWorkspace: false, early: {
    "/api/auth/config": Response.json(config),
    "/api/me": Response.json({}, { status: 401 }),
    "/api/sessions": Response.json({}, { status: 401 }),
    "/api/sessions/sess-1": Response.json({ session: { id: "sess-1" } }),
  } })
  assert.deepEqual(page.calls, ["/api/me"])
  assert.equal(page.button().textContent, "Continue with LiteLLM")
  assert.deepEqual(page.navigations, [])
  assert.deepEqual((page.window as unknown as { moyaiBoot: { requests: object } }).moyaiBoot.requests, {})
})

test("the page shows the loading screen before the app's script arrives", async t => {
  const page = await signIn(t)
  const html = await readFile(new URL("../src/index.html", import.meta.url), "utf8")
  const root = /<div id="root">(.*)<\/div><script type="module"/.exec(html)?.[1]
  const markup = (text: string) => text.replace(/ src="[^"]*"/, "").replace(/ ?\/>/g, ">")
  assert.ok(page.container.querySelector("[aria-busy=true]"))
  assert.equal(markup(root ?? ""), markup(page.container.innerHTML))
})
