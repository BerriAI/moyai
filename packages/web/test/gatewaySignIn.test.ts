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
import type { AccountUpdate, GatewayAccount } from "../src/components/GatewaySignIn"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

const held = async (hold: Promise<void> | undefined, response: Response) => { await hold; return response }

async function signIn(t: TestContext, { localWorkspace = true, search = "", failStart = false, authenticated = false, early, children, mode = "litellm" }: {
  localWorkspace?: boolean; search?: string; failStart?: boolean; authenticated?: boolean
  /** How the deployment signs people in. `dev` has no sign-in at all. */
  mode?: string
  /** What the signed-in app draws, given the account. */
  children?: (account: GatewayAccount | undefined, update: AccountUpdate) => React.ReactNode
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
  const state = { failStart, authenticated, id: "local-user", role: "member", teamId: null as string | null, hold: undefined as Promise<void> | undefined }
  const globals = {
    window, document: window.document, location, Event: window.Event, Element: window.Element,
    HTMLElement: window.HTMLElement, Node: window.Node, MutationObserver: window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: string) => {
      calls.push(input)
      if (input === "/api/auth/config") return Response.json({ mode, localWorkspace, setupRequired: false, passwordSignIn: false, ssoSignIn: mode === "litellm" })
      // The answer is made when the request arrives, and a test can hold it back on its way to the page.
      if (input === "/api/me") return held(state.hold, state.authenticated
        ? Response.json({ user: { id: state.id, email: "user@example.test", name: "Local user", role: state.role, teamId: state.teamId } })
        : Response.json({}, { status: 401 }))
      if (input === "/api/auth/logout") return Response.json({})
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
    root.render(React.createElement(MemoryRouter, { initialEntries: [`/${search}`] }, React.createElement(GatewaySignIn, { children: children ?? (() => React.createElement(SignedIn)) })))
  })
  const starts = () => calls.filter(path => path === "/api/auth/litellm/start").length
  const button = () => container.querySelector("button") as HTMLButtonElement
  const { api } = await server.ssrLoadModule("/v2-api.ts") as typeof import("../src/v2-api")
  return { container, navigations, calls, state, starts, button, window, api, open: (path: string) => act(async () => { await navigate(path) }) }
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

/** A signed-in app that records each account it is drawn with and can be sent to another page. */
function signedInApp() {
  const drawn: (GatewayAccount | undefined)[] = []
  const app = {
    drawn, go: (_path: string) => {}, update: (() => {}) as AccountUpdate,
    children: (account: GatewayAccount | undefined, update: AccountUpdate) => { app.update = update; return React.createElement(Page, { account }) },
  }
  function Page({ account }: { account?: GatewayAccount }) {
    drawn.push(account)
    app.go = useNavigate()
    return `Signed in as ${account?.role}${account?.teamId ? ` in ${account.teamId}` : ""}`
  }
  return app
}

test("coming back to the tab reads the account again: the same one changes nothing, a new role shows, and an ended login goes to sign-in", async t => {
  const app = signedInApp()
  const page = await signIn(t, { localWorkspace: false, authenticated: true, children: app.children })
  let visibility = "hidden"
  Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => visibility })
  const back = () => act(async () => {
    page.window.document.dispatchEvent(new page.window.Event("visibilitychange"))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const reads = () => page.calls.filter(path => path === "/api/me").length
  await back()
  assert.equal(reads(), 1, "a hidden tab asks nothing")
  visibility = "visible"
  const draws = app.drawn.length
  await back()
  assert.equal(reads(), 2)
  assert.equal(app.drawn.length, draws, "the same account draws nothing again")
  page.state.role = "admin"
  await back()
  assert.match(page.container.textContent!, /Signed in as admin/)
  page.state.authenticated = false
  await back()
  assert.equal(page.button().textContent, "Continue with LiteLLM")
  assert.deepEqual(page.calls.filter(path => path === "/api/auth/config"), ["/api/auth/config"])
})

test("a read that started before the app changed the account does not put the old value back", async t => {
  const app = signedInApp()
  const page = await signIn(t, { localWorkspace: false, authenticated: true, children: app.children })
  Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => "visible" })
  let arrive = () => {}
  page.state.hold = new Promise<void>(resolve => { arrive = resolve })
  // The read will answer with the old role and a team the person was moved to while away.
  page.state.teamId = "team-b"
  await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")) })
  // While that read is on its way, the app records a change of its own on the account.
  await act(async () => app.update({ role: "admin" }))
  assert.match(page.container.textContent!, /Signed in as admin$/)
  await act(async () => { arrive(); await new Promise(resolve => setTimeout(resolve, 0)) })
  // Only the field the app changed is kept. The rest of the answer is taken.
  assert.match(page.container.textContent!, /Signed in as admin in team-b/)
  // The next return to the tab reads again and takes what the server says.
  page.state.hold = undefined
  await act(async () => {
    page.window.document.dispatchEvent(new page.window.Event("visibilitychange"))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.match(page.container.textContent!, /Signed in as member in team-b/)
})

test("signing out while the tab comes back is not taken for a login that ended", async t => {
  const app = signedInApp()
  const page = await signIn(t, { localWorkspace: false, authenticated: true, children: app.children })
  Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => "visible" })
  // The person chose Sign out. The app leaves for the signed-out page once the server has answered.
  await act(() => page.api.logout())
  page.state.authenticated = false
  await act(async () => {
    page.window.document.dispatchEvent(new page.window.Event("visibilitychange"))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(page.calls.filter(path => path === "/api/me").length, 2)
  assert.equal(page.starts(), 0)
  assert.deepEqual(page.navigations, [])
  assert.match(page.container.textContent!, /Signed in as member/)
})

test("a deployment without sign-in takes a changed account on return to the tab too", async t => {
  const app = signedInApp()
  const page = await signIn(t, { mode: "dev", authenticated: true, children: app.children })
  Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => "visible" })
  const back = () => act(async () => {
    page.window.document.dispatchEvent(new page.window.Event("visibilitychange"))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  // A default saved in another tab comes with the account, like the role here.
  page.state.role = "admin"
  await back()
  assert.match(page.container.textContent!, /Signed in as admin/)
})

test("a page with no account asks for none on return to the tab", async t => {
  const none = signedInApp()
  const open = await signIn(t, { mode: "dev", children: none.children })
  Object.defineProperty(open.window.document, "visibilityState", { configurable: true, get: () => "visible" })
  assert.match(open.container.textContent!, /Signed in as undefined/)
  await act(async () => {
    open.window.document.dispatchEvent(new open.window.Event("visibilitychange"))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.deepEqual(open.calls, ["/api/auth/config", "/api/me"])
  assert.match(open.container.textContent!, /Signed in as undefined/)
})

test("an answer for someone else who signed in meanwhile is taken whole", async t => {
  const app = signedInApp()
  const page = await signIn(t, { localWorkspace: false, authenticated: true, children: app.children })
  Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => "visible" })
  let arrive = () => {}
  page.state.hold = new Promise<void>(resolve => { arrive = resolve })
  // Another tab signed a different person in, a member of another team.
  page.state.id = "other-user"
  page.state.teamId = "team-b"
  await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")) })
  await act(async () => app.update({ role: "admin" }))
  await act(async () => { arrive(); await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.equal(app.drawn.at(-1)?.id, "other-user")
  assert.match(page.container.textContent!, /Signed in as member in team-b/)
})
