import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import { HarnessEntrySchema, RunSchema, SessionSchema, type Run, type Session, type SessionEvent, type SessionGoal } from "@moyai/shared"
import type { LexicalEditor } from "lexical"
import React, { act } from "react"
import { createServer } from "./viteServer"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis }
}

interface Fiber {
  tag: number; flags: number; type: unknown; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null
}

// React reports every commit to this hook when it is there before react-dom loads, which is why react-dom is only
// imported further down. A function component that ran carries the PerformedWork flag (1), and a subtree React
// skipped keeps the child it had, so walking only the children that were replaced lists what was drawn again.
const commits: string[][] = []
const drawnIn = (fiber: Fiber, previous: Fiber | null, names: string[]) => {
  const type = fiber.type as { displayName?: string; name?: string } | null
  if ([0, 11, 14, 15].includes(fiber.tag) && (!previous || fiber.flags & 1)) names.push(type?.displayName || type?.name || "Anonymous")
  if (previous && fiber.child === previous.child) return
  for (let child = fiber.child; child; child = child.sibling) drawnIn(child, child.alternate, names)
}
Object.assign(globalThis, { __REACT_DEVTOOLS_GLOBAL_HOOK__: {
  supportsFiber: true, renderers: new Map(), inject: () => 1, checkDCE() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, setStrictMode() {},
  onCommitFiberRoot(_renderer: number, root: { current: Fiber }) {
    const names: string[] = []
    drawnIn(root.current, root.current.alternate, names)
    commits.push(names)
  },
} })

// The app's timers are replaced below, so the test keeps Node's for its waits.
const pause = setTimeout

/** What a block of work drew again, by component name. */
async function drawn(work: () => unknown) {
  commits.length = 0
  await act(async () => {
    await work()
    // Lets the requests the work started come back, and the frame a streamed event waits for pass.
    for (let turn = 0; turn < 6; turn++) await new Promise(resolve => pause(resolve, 2))
  })
  return new Set(commits.flat())
}

const now = "2027-01-01T10:00:00.000Z"
const sessionRow = (id: string, extra: object = {}) => SessionSchema.parse({
  id, userId: "alex", title: `Session ${id}`, harnessId: "claude-code", modelId: "test-model", blueprintId: "portable-default",
  status: "idle", latestEventSeq: 2, createdAt: now, updatedAt: now, lastActiveAt: now, ...extra,
})
const goal = (objective: string, updatedAt: string): SessionGoal => ({
  objective, criteria: [], state: "active", note: "", ticks: 0, maxTicks: null, expiresAt: null, updatedAt,
})
const event = (seq: number, kind: SessionEvent["kind"], payload: object, runId: string | null = "run-1"): SessionEvent =>
  ({ id: `evt-${seq}`, sessionId: "one", runId, seq, kind, payload, createdAt: now }) as SessionEvent

/** The whole app in a phone-sized page, with a server whose answers the test changes. */
async function openApp(t: TestContext) {
  // A visible page: the app asks nothing of the server while its tab is hidden.
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/sessions/one", pretendToBeVisual: true })
  // The app is never unmounted, so the timers it leaves behind are stopped here or they would outlive the test.
  const timers = new Set<NodeJS.Timeout>()
  let closed = false
  const timer = (start: typeof setTimeout | typeof setInterval) => (run: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (closed) return undefined
    const id = start(() => { if (!closed) run(...args) }, delay)
    timers.add(id)
    return id
  }
  // The mention editor listens for a connector sign-in finishing in another tab. An open channel keeps the process alive.
  const channels: BroadcastChannel[] = []
  const Channel = class extends BroadcastChannel { constructor(name: string) { super(name); channels.push(this) } }
  t.after(() => {
    closed = true
    for (const id of timers) clearTimeout(id)
    for (const channel of channels) channel.close()
    window.close()
  })
  const server = {
    sessions: [sessionRow("one"), sessionRow("two")] as Session[],
    detail: sessionRow("one") as Session,
    /** The second session as its own request answers, and a hold on that answer while a revisit waits for it. */
    two: sessionRow("two") as Session,
    hold: undefined as Promise<void> | undefined,
    runs: [] as Run[],
    gatewayConnected: false,
    profiles: {} as Record<string, { harnessId: string; modelId: string }>,
    slack: { sessions: [] as string[], thread: undefined as object | undefined },
    requests: [] as { method: string; path: string; query: string; body?: unknown }[],
  }
  const events = [
    event(1, "user_message", { text: "Fix the flaky test", userId: "alex", userAuthored: true }),
    event(2, "assistant_message", { text: "The test now waits for the server." }),
  ]
  const answer = (path: string, method: string) => {
    // A new session, as the server answers the request that creates one.
    if (path === "/api/sessions" && method === "POST") return { session: sessionRow("three"), event: null, run: null }
    if (path === "/api/sessions/three") return { session: sessionRow("three"), events: [], runs: [], approvals: [] }
    if (path === "/api/auth/config") return { mode: "accounts", setupRequired: false }
    if (path === "/api/me") return { user: { id: "alex", name: "Alex", email: "alex@example.com", role: "member" }, skillsEnabled: false, gatewayConnected: server.gatewayConnected }
    if (path === "/api/sessions") return { sessions: server.sessions, folders: [] }
    if (path === "/api/sessions/one") return { session: server.detail, events, runs: server.runs, approvals: [] }
    if (path === "/api/sessions/two") return { session: server.two, events: [], runs: [], approvals: [] }
    if (path === "/api/sessions/two/messages") return { run: null }
    if (path === "/api/harnesses") return {
      harnesses: [HarnessEntrySchema.parse({ id: "claude-code", slug: "claude-code", name: "Claude Code", version: "1", command: "claude", capabilities: {} })],
      defaults: { harnessId: "claude-code", modelId: "test-model" }, queuesFollowUps: true,
    }
    if (path === "/api/models") return { models: [{ id: "test-model", provider: "test" }] }
    if (path === "/api/profiles") return { profiles: server.profiles }
    if (path === "/api/speech") return { talk: false, dictation: false }
    if (path === "/api/integrations/slack/threads") return { sessions: server.slack.sessions }
    if (path === "/api/integrations/slack/threads/one") return server.slack.thread
    if (path === "/api/sessions/one/messages") return { run: null }
    return undefined
  }
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, "http://localhost")
    const method = init?.method ?? "GET"
    server.requests.push({ method, path: url.pathname, query: url.search, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined })
    // Named rows of the list, as the server answers a request for them.
    const rows = url.pathname === "/api/sessions" && method === "GET" ? url.searchParams.get("ids")?.split(",") : undefined
    // The server answers with the person's own rows only, never one a teammate shared.
    const body = rows ? { partial: true, sessions: server.sessions.filter(session => rows.includes(session.id) && !session.sharedBy) } : answer(url.pathname, method)
    if (url.pathname === "/api/sessions/two" && url.searchParams.has("metadataOnly")) await server.hold
    return new Response(JSON.stringify(body ?? { error: "Not found" }), { status: body ? 200 : 404, headers: { "content-type": "application/json" } })
  }
  const streams: { url: string; onmessage?: (message: { data: string }) => void; closed: boolean }[] = []
  class EventSource {
    static CONNECTING = 0; static OPEN = 1; static CLOSED = 2
    readyState = 1; closed = false
    onmessage?: (message: { data: string }) => void; onopen?: () => void; onerror?: () => void
    constructor(readonly url: string) { streams.push(this) }
    addEventListener() {}
    close() { this.closed = true; this.readyState = 2 }
  }
  const push = (path: string, data: object) => {
    const stream = streams.filter(item => item.url.startsWith(path) && !item.closed).at(-1)
    assert.ok(stream?.onmessage, `a stream is open on ${path}`)
    stream.onmessage({ data: JSON.stringify(data) })
  }
  Object.assign(window, {
    // Phone width: the menu is a drawer, closed until its button is tapped.
    matchMedia: (query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} }),
  })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const globals = { window, document: window.document, location: window.location, history: window.history, navigator: window.navigator,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage, Event: window.Event, CustomEvent: window.CustomEvent,
    XMLHttpRequest: window.XMLHttpRequest, Element: window.Element, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
    HTMLFormElement: window.HTMLFormElement, Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    FormData: window.FormData, EventSource, BroadcastChannel: Channel, fetch, matchMedia: window.matchMedia,
    setTimeout: timer(setTimeout), setInterval: timer(setInterval),
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: window.clearTimeout.bind(window), getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true }
  // They stay for the life of this file's process: the app is mounted once and never unmounted.
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  // Only server-side loading is used here. The browser dependency scan is left off: it can still be running
  // when the test ends, and closing the server then waits on it.
  const vite = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] } })
  t.after(() => vite.close())
  const { timeoutManager } = await import("@tanstack/react-query")
  // A cached query is dropped by a five-minute timer, which must end with the page too.
  timeoutManager.setTimeoutProvider({
    setTimeout: (run: () => void, delay?: number) => setTimeout(run, delay), clearTimeout: (id?: NodeJS.Timeout) => clearTimeout(id),
    setInterval: (run: () => void, delay?: number) => setInterval(run, delay), clearInterval: (id?: NodeJS.Timeout) => clearInterval(id),
  })
  // A signed-in person's composer is the mention editor, where they can ask a teammate in. Lexical's development
  // build refuses nodes without JSON import, which the composer never uses, so it is read as a production build.
  const mode = process.env.NODE_ENV
  process.env.NODE_ENV = "production"
  const { $getRoot } = await import("lexical")
  if (mode === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = mode
  // main.tsx mounts the app as it loads.
  await drawn(() => vite.ssrLoadModule("/main.tsx"))
  const page = window.document
  for (let tries = 0; tries < 50 && !page.querySelector(".assistant-message"); tries++) await drawn(() => {})
  assert.match(page.querySelector(".assistant-message")?.textContent ?? "", /waits for the server/)
  let seq = events.length
  /** What the work drew again, once it is certain the work made the page ask the server for `path`. */
  const reading = async (path: string, work: () => unknown) => {
    server.requests.length = 0
    const redrawn = await drawn(work)
    assert.ok(server.requests.some(request => request.method === "GET" && request.path === path), `the page read ${path} again`)
    return [...redrawn]
  }
  return { window, page, server, vite, reading, $getRoot,
    /** An event arriving on the open session's stream. */
    stream: (kind: SessionEvent["kind"], payload: object = {}, runId: string | null = null) => push("/api/sessions/one/events", event(++seq, kind, payload, runId)),
    refreshList: () => push("/api/sessions/stream", { sessions: [] }),
    /** The list stream naming rows, from a server that sends signals. */
    listSignal: (frame: { changed: string[]; added?: string[]; removed?: string[] }) => push("/api/sessions/stream", frame), push }
}

test("the app redraws only what an event changed", async t => {
  const { window, page, server, vite, reading, stream, refreshList, listSignal, push, $getRoot } = await openApp(t)
  const heading = () => page.querySelector(".session-heading")?.textContent ?? ""
  const chat = () => page.querySelector(".chat")?.textContent ?? ""
  const composer = () => page.querySelector<HTMLTextAreaElement>(".composer textarea")!
  // In a person's own session the composer is the mention editor, where a teammate can be asked in.
  const editor = () => (page.querySelector(".composer [contenteditable]") as unknown as { __lexicalEditor?: LexicalEditor } | null)?.__lexicalEditor
  const written = () => editor()?.getEditorState().read(() => $getRoot().getTextContent()) ?? composer().value
  const type = (text: string) => {
    const mentions = editor()
    if (mentions) return mentions.update(() => { $getRoot().clear().selectEnd().insertText(text) }, { discrete: true })
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(composer(), text)
    composer().dispatchEvent(new window.Event("input", { bubbles: true }))
  }
  // A sandbox event changes nothing on screen, and makes the page read the session and the list again.
  const readAgain = () => stream("sandbox_checkpointed")
  const open = { title: "Renamed by the agent" }

  await t.test("a list read again draws nothing until a row changes, and a rename then reaches the conversation", async () => {
    assert.deepEqual(await reading("/api/sessions", refreshList), [])
    server.sessions = [sessionRow("one", open), sessionRow("two")]
    const redrawn = await drawn(refreshList)
    assert.match(heading(), /Renamed by the agent/)
    assert.ok(redrawn.has("Sidebar") && redrawn.has("SessionView"))
  })

  await t.test("a session read again draws nothing until it changes, and a new status then shows", async () => {
    assert.deepEqual(await reading("/api/sessions/one", readAgain), [])
    server.detail = sessionRow("one", { status: "paused" })
    server.sessions = [sessionRow("one", { ...open, status: "paused" }), sessionRow("two")]
    await drawn(readAgain)
    assert.match(heading(), /Paused/)
  })

  await t.test("typing redraws the composer and not the conversation, and what was typed is what gets sent", async () => {
    const redrawn = await drawn(() => type("ship it"))
    assert.equal(written(), "ship it")
    assert.ok(redrawn.has("SessionView"))
    assert.ok(!redrawn.has("Transcript"), "the conversation was drawn again")
    server.requests.length = 0
    await drawn(() => page.querySelector<HTMLFormElement>("form.composer")!.requestSubmit())
    const sent = server.requests.find(request => request.method === "POST" && request.path === "/api/sessions/one/messages")
    assert.equal((sent?.body as { content?: string } | undefined)?.content, "ship it")
  })

  await t.test("a streamed word redraws the conversation and not the list, and a queued message shows its place until it starts", async () => {
    const redrawn = await drawn(() => stream("assistant_delta", { text: "One more thing." }, "run-2"))
    assert.match(chat(), /One more thing\./)
    assert.ok(redrawn.has("Transcript"))
    assert.ok(!redrawn.has("Sidebar"), "the list was drawn again")
    // The place in the queue comes from the runs the server lists and from what the stream has said about them.
    server.runs = [RunSchema.parse({ id: "run-3", sessionId: "one", operationKey: "op-3", status: "queued", prompt: "Then deploy it",
      harnessId: "claude-code", modelId: "test-model", writerEpoch: 1, startedAt: now })]
    await drawn(() => stream("user_message", { text: "Then deploy it", userId: "alex", userAuthored: true }, "run-3"))
    assert.match(chat(), /Queued · 1 of 1/)
    const started = await drawn(() => stream("status", { status: "running" }, "run-3"))
    assert.doesNotMatch(chat(), /Queued · /)
    assert.ok(!started.has("Sidebar"), "the list was drawn again")
    server.runs = []
    await drawn(() => stream("assistant_message", { text: "Deployed." }, "run-3"))
    // The list sat out all of that, and its rows still open their session.
    await drawn(() => page.querySelector<HTMLButtonElement>(".mobile-menu button")!.click())
    const row = [...page.querySelectorAll<HTMLElement>(".mobile-sidebar .sidebar-session-link")].find(link => /Session two/.test(link.textContent ?? ""))
    assert.ok(row, "the other session is listed in the menu")
    await drawn(() => row.click())
    assert.equal(window.location.pathname, "/sessions/two")
    await drawn(() => window.history.back())
    for (let tries = 0; tries < 50 && !page.querySelector(".assistant-message"); tries++) await drawn(() => {})
    assert.equal(window.location.pathname, "/sessions/one")
  })

  await t.test("the same profiles on window focus draw nothing, and new ones reach the composer", async () => {
    assert.deepEqual(await reading("/api/profiles", () => window.dispatchEvent(new window.Event("focus"))), [])
    server.profiles = { Careful: { harnessId: "claude-code", modelId: "test-model" } }
    const redrawn = await drawn(() => window.dispatchEvent(new window.Event("focus")))
    assert.ok(redrawn.has("SessionView"))
  })

  await t.test("returning to the tab with nothing new draws nothing", async () => {
    const returned = () => page.dispatchEvent(new window.Event("visibilitychange"))
    assert.deepEqual(await reading("/api/speech", returned), [])
    assert.deepEqual(await reading("/api/integrations/slack/threads", returned), [])
  })

  await t.test("the newer goal shows whichever read arrives last, and an unchanged list row does not bring back one the session dropped", async () => {
    const newer = goal("Ship the fix", "2027-01-01T10:05:00.000Z")
    server.sessions = [sessionRow("one", { ...open, status: "paused", goal: newer }), sessionRow("two")]
    server.detail = sessionRow("one", { status: "paused", goal: newer })
    await drawn(refreshList)
    assert.match(page.querySelector(".composer-wrap")?.textContent ?? "", /Ship the fix/)
    // The list does not change from here on, so its row stays the same object while the session is read again.
    server.detail = sessionRow("one", { status: "paused", goal: goal("Investigate", "2027-01-01T10:01:00.000Z") })
    await drawn(readAgain)
    assert.match(page.querySelector(".composer-wrap")?.textContent ?? "", /Ship the fix/)
    server.detail = sessionRow("one", { status: "paused" })
    await drawn(readAgain)
    assert.doesNotMatch(page.querySelector(".composer-wrap")?.textContent ?? "", /Ship the fix/)
    // Dropped for good: the list catches up and nothing changes on screen.
    server.sessions = [sessionRow("one", { ...open, status: "paused" }), sessionRow("two")]
    await drawn(refreshList)
    assert.doesNotMatch(page.querySelector(".composer-wrap")?.textContent ?? "", /Ship the fix/)
  })

  await t.test("a list that changed elsewhere does not bring back a goal the open session dropped", async () => {
    const ended = goal("Write the notes", "2027-01-01T10:09:00.000Z")
    server.sessions = [sessionRow("one", { ...open, status: "paused", goal: ended }), sessionRow("two")]
    server.detail = sessionRow("one", { status: "paused", goal: ended })
    await drawn(refreshList)
    assert.match(page.querySelector(".composer-wrap")?.textContent ?? "", /Write the notes/)
    // The goal ends and the session is read again before the list catches up.
    server.detail = sessionRow("one", { status: "paused" })
    await drawn(readAgain)
    assert.doesNotMatch(page.querySelector(".composer-wrap")?.textContent ?? "", /Write the notes/)
    // Another session changes. The open session's row says what it said before, so it is not news.
    server.sessions = [sessionRow("one", { ...open, status: "paused", goal: ended }), sessionRow("two", { title: "Another session, renamed" })]
    await drawn(refreshList)
    assert.doesNotMatch(page.querySelector(".composer-wrap")?.textContent ?? "", /Write the notes/)
    server.sessions = [sessionRow("one", { ...open, status: "paused" }), sessionRow("two", { title: "Another session, renamed" })]
    await drawn(refreshList)
    assert.doesNotMatch(page.querySelector(".composer-wrap")?.textContent ?? "", /Write the notes/)
  })

  await t.test("an unchanged Slack thread does not rebuild the conversation on return to the tab", async () => {
    server.slack = { sessions: ["one"], thread: { channel: "C1", channelName: "eng", threadTs: "1.1", senderId: "U1", botUserId: "B1", users: {}, avatars: {},
      messages: [{ ts: "1.1", author: "Sam", senderId: "U2", text: "Can someone look at the failing check?" }] } }
    await drawn(() => page.dispatchEvent(new window.Event("visibilitychange")))
    for (let tries = 0; tries < 50 && !/failing check/.test(chat()); tries++) await drawn(() => {})
    assert.match(chat(), /failing check/)
    assert.deepEqual(await reading("/api/integrations/slack/threads/one", () => page.dispatchEvent(new window.Event("visibilitychange"))), [])
  })

  await t.test("a send that waited on an upload acts for the page it was sent from, not the one the person moved to", async s => {
    const place = (name: string) => [...page.querySelectorAll<HTMLButtonElement>(".mobile-places button")].find(button => button.textContent === name)!
    await drawn(() => page.querySelector<HTMLButtonElement>(".mobile-menu button")!.click())
    await drawn(() => place("New session").click())
    assert.equal(window.location.pathname, "/")
    assert.deepEqual(await reading("/api/sessions", refreshList), [])
    const uploads: XMLHttpRequest[] = []
    s.mock.method(window.XMLHttpRequest.prototype, "send", function (this: XMLHttpRequest) { uploads.push(this) })
    await drawn(() => type("start it"))
    await drawn(() => {
      const picker = page.querySelector<HTMLInputElement>('form.composer input[type="file"]')!
      Object.defineProperty(picker, "files", { value: [new window.File(["a"], "a.txt")] })
      picker.dispatchEvent(new window.Event("change", { bubbles: true }))
    })
    await drawn(() => page.querySelector<HTMLButtonElement>('form.composer button[type="submit"]')!.click())
    assert.equal(uploads.length, 1)
    // Home stays mounted but hidden, and the app goes on rendering with handlers made for the new page.
    await drawn(() => page.querySelector<HTMLButtonElement>(".mobile-menu button")!.click())
    await drawn(() => place("Automations").click())
    assert.equal(window.location.pathname, "/automations")
    server.requests.length = 0
    await drawn(() => {
      Object.defineProperties(uploads[0], { status: { value: 201 }, response: { value: { id: "file-a", name: "a.txt", size: 1 } } })
      uploads[0].dispatchEvent(new window.Event("loadend"))
    })
    assert.ok(server.requests.some(request => request.method === "POST" && request.path === "/api/sessions"), "the session was started")
    assert.equal(window.location.pathname, "/automations")
  })

  await t.test("an account that comes back saying a gateway was connected loads the models again", async () => {
    const returned = () => page.dispatchEvent(new window.Event("visibilitychange"))
    const models = () => server.requests.filter(request => request.path === "/api/models").length
    server.requests.length = 0
    await drawn(returned)
    assert.equal(models(), 0, "nothing changed, so the models are not asked for")
    server.gatewayConnected = true
    await drawn(returned)
    for (let tries = 0; tries < 20 && !models(); tries++) await drawn(() => {})
    assert.equal(models(), 1)
  })

  await t.test("a session the stream says is new is fetched alone and listed, and one it says is gone leaves, without the whole list", async () => {
    const listed = (title: RegExp) => [...page.querySelectorAll<HTMLElement>(".mobile-sidebar .sidebar-session-link")].some(row => title.test(row.textContent ?? ""))
    const listRequests = () => server.requests.filter(request => request.method === "GET" && request.path === "/api/sessions").map(request => request.query)
    await drawn(() => page.querySelector<HTMLButtonElement>(".mobile-menu button")!.click())
    // An agent starts a session elsewhere: a child, an automation run, a Slack thread.
    server.sessions = [...server.sessions, sessionRow("four", { title: "Started from Slack", updatedAt: "2027-01-01T10:30:00.000Z" })]
    server.requests.length = 0
    await drawn(() => listSignal({ changed: [], added: ["four"] }))
    for (let tries = 0; tries < 50 && !listed(/Started from Slack/); tries++) await drawn(() => {})
    assert.ok(listed(/Started from Slack/), "the new session is in the menu")
    assert.deepEqual(listRequests(), ["?ids=four"], "only its row was asked for")
    // It changes, like any row the list holds now.
    server.sessions = server.sessions.map(session => session.id === "four" ? sessionRow("four", { title: "Started from Slack, renamed", updatedAt: "2027-01-01T10:31:00.000Z" }) : session)
    await drawn(() => listSignal({ changed: ["four"] }))
    for (let tries = 0; tries < 50 && !listed(/Started from Slack, renamed/); tries++) await drawn(() => {})
    assert.deepEqual(listRequests(), ["?ids=four", "?ids=four"])
    // It is deleted: the row leaves and nothing is asked for.
    server.sessions = server.sessions.filter(session => session.id !== "four")
    server.requests.length = 0
    await drawn(() => listSignal({ changed: [], removed: ["four"] }))
    for (let tries = 0; tries < 50 && listed(/Started from Slack/); tries++) await drawn(() => {})
    assert.ok(!listed(/Started from Slack/), "the removed session left the menu")
    assert.deepEqual(listRequests(), [])
  })

  await t.test("a session a teammate shared is never asked for by id, stays listed whatever the stream names, and follows the whole list", async () => {
    const listed = (title: RegExp) => [...page.querySelectorAll<HTMLElement>(".mobile-sidebar .sidebar-session-link")].some(row => title.test(row.textContent ?? ""))
    const listRequests = () => server.requests.filter(request => request.method === "GET" && request.path === "/api/sessions").map(request => request.query)
    const until = async (done: () => boolean) => { for (let tries = 0; tries < 50 && !done(); tries++) await drawn(() => {}) }
    const mine = server.sessions
    const shared = (title: string, id = "theirs") => sessionRow(id, { userId: "sam", sharedBy: "Sam", title, updatedAt: "2027-01-01T10:40:00.000Z" })
    if (!page.querySelector(".mobile-sidebar")) await drawn(() => page.querySelector<HTMLButtonElement>(".mobile-menu button")!.click())

    // A teammate's session becomes shared with this person while the page is open. The server says "everything".
    server.sessions = [...mine, shared("Sam's release notes")]
    server.requests.length = 0
    await drawn(() => push("/api/sessions/stream", { changed: "all" }))
    await until(() => listed(/Sam's release notes/))
    assert.ok(listed(/Sam's release notes/), "the shared session is listed")
    assert.deepEqual(listRequests(), [""], "by one whole-list request")

    // It changes, and a signal names it like one of this person's own rows. No row request goes out for it: the
    // server would answer with nothing. The whole list is read and the row is brought up to date.
    server.sessions = [...mine, shared("Sam's release notes, shipped")]
    server.requests.length = 0
    await drawn(() => listSignal({ changed: ["theirs"] }))
    await until(() => listed(/Sam's release notes, shipped/))
    assert.ok(listed(/Sam's release notes, shipped/), "the shared row is not left stale")
    assert.deepEqual(listRequests(), [""])

    // A signal calls another shared session new. Its row is asked for, comes back missing, and the whole list answers.
    server.sessions = [...mine, shared("Sam's release notes, shipped"), shared("Sam's second session", "theirs-too")]
    server.requests.length = 0
    await drawn(() => listSignal({ changed: [], added: ["theirs-too"] }))
    await until(() => listed(/Sam's second session/))
    assert.ok(listed(/Sam's second session/))
    assert.deepEqual(listRequests(), ["?ids=theirs-too", ""])
    assert.ok(listed(/Sam's release notes, shipped/), "and the row already shared is still listed")

    // A signal calls a shared session removed while the list still holds it. The stream does not speak for it, so it stays.
    server.requests.length = 0
    await drawn(() => listSignal({ changed: [], removed: ["theirs"] }))
    for (let turn = 0; turn < 5; turn++) await drawn(() => {})
    assert.ok(listed(/Sam's release notes, shipped/), "a shared row is not dropped by a signal")
    assert.deepEqual(listRequests(), [])

    // The teammate deletes it, or this person loses access: the whole list no longer holds it, and the row leaves.
    server.sessions = [...mine, shared("Sam's second session", "theirs-too")]
    await drawn(() => push("/api/sessions/stream", { changed: "all" }))
    await until(() => !listed(/Sam's release notes, shipped/))
    assert.ok(!listed(/Sam's release notes, shipped/))
    assert.ok(listed(/Sam's second session/))
    server.sessions = mine
    await drawn(() => push("/api/sessions/stream", { changed: "all" }))
    await until(() => !listed(/Sam's second session/))
  })

  await t.test("a saved task started while a revisited session waits for its answer names no model the list row brought", async () => {
    const go = (path: string) => drawn(() => {
      window.history.pushState({}, "", path)
      window.dispatchEvent(new window.PopStateEvent("popstate"))
    })
    const start = () => [...page.querySelectorAll<HTMLButtonElement>(".backlog-draft button")].find(button => button.textContent === "Start task")
    const task = (extra: object = {}) => sessionRow("two", { latestEventSeq: 0, backlogDraft: { content: "Write the release notes" }, ...extra })
    const rows = (two: Session) => [...server.sessions.filter(session => session.id !== "two"), two]
    server.two = task()
    server.sessions = rows(task())
    await drawn(refreshList)
    // A first visit reads the session whole, and leaving keeps its (empty) transcript.
    await go("/sessions/two")
    for (let tries = 0; tries < 50 && !start(); tries++) await drawn(() => {})
    assert.ok(start(), "the saved task offers to start")
    await go("/sessions/one")
    // The list row falls behind: it names a model the session is no longer on.
    server.sessions = rows(task({ modelId: "row-model" }))
    await drawn(refreshList)
    let answer!: () => void
    server.hold = new Promise(resolve => { answer = resolve })
    server.requests.length = 0
    await go("/sessions/two")
    for (let tries = 0; tries < 50 && !start(); tries++) await drawn(() => {})
    assert.ok(start(), "the kept session is on screen before its answer")
    assert.ok(server.requests.some(request => request.path === "/api/sessions/two" && request.query.includes("metadataOnly")), "and its answer is still out")
    await drawn(() => start()!.click())
    const sent = server.requests.find(request => request.method === "POST" && request.path === "/api/sessions/two/messages")
    assert.ok(sent, "the task was started")
    assert.equal((sent.body as { modelId?: string }).modelId, undefined, "the server keeps the session's own model")
    answer()
    server.hold = undefined
    await drawn(() => {})
  })

  await t.test("a memoized component handed new handlers is not drawn again, and the one it holds runs the newest on screen", async () => {
    const { withLatestHandlers } = await vite.ssrLoadModule("/latestHandlers.ts") as typeof import("../src/latestHandlers")
    const { createRoot } = await import("react-dom/client")
    let draws = 0
    let held: (() => string) | undefined
    const Row = withLatestHandlers(function Row({ label, onPress }: { label: string; onPress?: () => string }) {
      draws++
      held = onPress
      return React.createElement("p", null, label)
    })
    const pending = new Promise<never>(() => {})
    function Waiting(): never { throw pending }
    const root = createRoot(page.body.appendChild(page.createElement("div")))
    const tree = (label: string, onPress?: () => string, mode: "visible" | "hidden" = "visible", waiting = false) =>
      React.createElement(React.Suspense, { fallback: null },
        React.createElement(React.Activity, { mode, children: React.createElement(Row, { label, onPress }) }), waiting && React.createElement(Waiting))
    const render = (...props: Parameters<typeof tree>) => act(() => root.render(tree(...props)))
    await render("Save", () => "first")
    const first = held!
    await render("Save", () => "second")
    assert.equal(draws, 1)
    assert.equal(first(), "second")
    await render("Saved", () => "third")
    assert.equal(draws, 2)
    assert.equal(held, first)
    // A render that is waiting on something is not on screen yet, so what is on screen keeps its handler.
    await act(async () => React.startTransition(() => root.render(tree("Saved", () => "never shown", "visible", true))))
    assert.equal(first(), "third")
    // A hidden page is rendered with what comes next but keeps acting as it did when it was last shown.
    await render("Saved", () => "third", "hidden")
    await render("Saved", () => "while hidden", "hidden")
    assert.equal(first(), "third")
    await render("Saved", () => "shown again")
    assert.equal(first(), "shown again")
    // Taking a handler away is a change the component must see, and the one it held does nothing from then on.
    const before = draws
    await render("Saved")
    assert.equal(draws, before + 1)
    assert.equal(held, undefined)
    assert.equal(first(), undefined)
    await act(() => root.unmount())
  })
})
