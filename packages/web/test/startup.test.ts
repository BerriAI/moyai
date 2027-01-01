import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test, { type TestContext } from "node:test"
import { BOOT_REQUEST_MAX_AGE_MS, dropBootRequests, takeBootRequest } from "../src/bootRequests"
import { afterStartupList, runStartupFetches, STARTUP_LIST_WAIT_MS } from "../src/startup"
import { api } from "../src/v2-api"
import { applySessionChanges, applySessionFrames, keepPendingSessions, keepUnchanged, listRedrawDelay, RECENT_SESSIONS_ERROR, refreshRecentSessions, refreshSessionDetailAndList, sessionAlertMessage, sessionListSync, type SessionListFrame } from "../src/sessionAlerts"

test("sessions failure preserves models and selection", async () => {
  let onModelErrorCalled = false
  let onSessionErrorCalled = false

  await runStartupFetches(
    Promise.resolve(),
    Promise.reject(new Error("network error")),
    () => { onModelErrorCalled = true },
    () => { onSessionErrorCalled = true },
  )

  assert.equal(onModelErrorCalled, false, "model state must not be cleared on sessions failure")
  assert.equal(onSessionErrorCalled, true, "session error must be surfaced")
})

test("model failure clears picker state", async () => {
  let onModelErrorCalled = false
  let onSessionErrorCalled = false

  await runStartupFetches(
    Promise.reject(new Error("gateway error")),
    Promise.resolve(),
    () => { onModelErrorCalled = true },
    () => { onSessionErrorCalled = true },
  )

  assert.equal(onModelErrorCalled, true, "model error handler must fire on model failure")
  assert.equal(onSessionErrorCalled, false, "session error must not fire when sessions succeed")
})

test("a late recent sessions warning does not replace a specific session error", () => {
  const sessionError = "Couldn’t refresh this session."
  assert.equal(sessionAlertMessage(sessionError, ""), sessionError)
  assert.equal(sessionAlertMessage(sessionError, RECENT_SESSIONS_ERROR), sessionError)
  assert.equal(sessionAlertMessage("", RECENT_SESSIONS_ERROR), RECENT_SESSIONS_ERROR)
})

test("simultaneous startup failures report the model error and recent sessions warning", async () => {
  let modelError = ""
  let recentSessionsError = ""
  await runStartupFetches(
    Promise.reject(new Error("gateway error")),
    Promise.reject(new Error("network error")),
    (error) => { modelError = error.message },
    () => { recentSessionsError = RECENT_SESSIONS_ERROR },
  )
  assert.equal(modelError, "gateway error")
  assert.equal(sessionAlertMessage("", recentSessionsError), RECENT_SESSIONS_ERROR)
})

test("an accepted recent sessions refresh clears only the list warning", async () => {
  const sessionError = "Couldn’t refresh this session."
  let recentSessionsError = RECENT_SESSIONS_ERROR
  const recentSessionsGeneration = { current: 0 }
  let sessions = ["old"]
  await refreshRecentSessions(
    async () => ({ sessions: ["new"] }),
    recentSessionsGeneration,
    () => true,
    (fresh) => { sessions = fresh },
    (message) => { recentSessionsError = message },
  )
  assert.deepEqual(sessions, ["new"])
  assert.equal(recentSessionsError, "")
  assert.equal(sessionAlertMessage(sessionError, recentSessionsError), sessionError)
})

test("an older recent sessions success does not clear a newer warning", async () => {
  let resolveOlder!: (value: { sessions: string[] }) => void
  let rejectNewer!: (reason?: unknown) => void
  const recentSessionsGeneration = { current: 0 }
  let recentSessionsError = ""
  let sessions = ["old"]

  const older = refreshRecentSessions(
    () => new Promise<{ sessions: string[] }>((resolve) => { resolveOlder = resolve }),
    recentSessionsGeneration,
    () => true,
    (fresh) => { sessions = fresh },
    (message) => { recentSessionsError = message },
  )
  const newer = refreshRecentSessions(
    () => new Promise<{ sessions: string[] }>((_, reject) => { rejectNewer = reject }),
    recentSessionsGeneration,
    () => true,
    (fresh) => { sessions = fresh },
    (message) => { recentSessionsError = message },
  ).catch(() => {})

  rejectNewer(new Error("network error"))
  await newer
  resolveOlder({ sessions: ["new"] })
  await older

  assert.deepEqual(sessions, ["old"])
  assert.equal(recentSessionsError, RECENT_SESSIONS_ERROR)
})

test("an older recent sessions failure does not replace a newer successful refresh", async () => {
  let rejectOlder!: (reason?: unknown) => void
  let resolveNewer!: (value: { sessions: string[] }) => void
  const recentSessionsGeneration = { current: 0 }
  let recentSessionsError = RECENT_SESSIONS_ERROR
  let sessions = ["old"]

  const older = refreshRecentSessions(
    () => new Promise<{ sessions: string[] }>((_, reject) => { rejectOlder = reject }),
    recentSessionsGeneration,
    () => true,
    (fresh) => { sessions = fresh },
    (message) => { recentSessionsError = message },
  ).catch(() => {})
  const newer = refreshRecentSessions(
    () => new Promise<{ sessions: string[] }>((resolve) => { resolveNewer = resolve }),
    recentSessionsGeneration,
    () => true,
    (fresh) => { sessions = fresh },
    (message) => { recentSessionsError = message },
  )

  resolveNewer({ sessions: ["new"] })
  await newer
  rejectOlder(new Error("network error"))
  await older

  assert.deepEqual(sessions, ["new"])
  assert.equal(recentSessionsError, "")
})

test("the latest recent sessions refresh survives navigation away from the active session", async () => {
  const detailRevision = { current: 0 }
  const listGeneration = { current: 0 }
  let cancelled = false
  let sessions: string[] = []
  let warning = ""
  let resolveStartup!: (value: { sessions: string[] }) => void
  let resolveStream!: (value: { sessions: string[] }) => void
  let acceptDetail!: () => boolean
  const refresh = (list: () => Promise<{ sessions: string[] }>, accept: () => boolean) =>
    refreshRecentSessions(list, listGeneration, accept, fresh => { sessions = fresh }, message => { warning = message })

  const startup = refresh(() => new Promise(resolve => { resolveStartup = resolve }), () => true)
  const stream = refreshSessionDetailAndList(
    detailRevision,
    () => cancelled,
    async (_revision, accept) => { acceptDetail = accept },
    () => refresh(() => new Promise(resolve => { resolveStream = resolve }), () => true),
  )
  cancelled = true
  assert.equal(acceptDetail(), false)

  resolveStream({ sessions: ["latest"] })
  await stream
  resolveStartup({ sessions: ["older"] })
  await startup

  assert.deepEqual(sessions, ["latest"])
  assert.equal(warning, "")
})

test("a cancelled recent sessions refresh preserves the existing warning and list", async () => {
  let accept = true
  const recentSessionsGeneration = { current: 0 }
  const pending = refreshRecentSessions(
    async () => ({ sessions: ["new"] }),
    recentSessionsGeneration,
    () => accept,
    () => assert.fail("cancelled refresh applied its list"),
    () => assert.fail("cancelled refresh cleared the warning"),
  )
  accept = false
  await pending
})

test("a detail-only revision increment does not drop the pending recent sessions refresh", async () => {
  let resolveDetail!: () => void
  let resolveList!: (value: { sessions: string[] }) => void
  const sessionRefreshRef = { current: 0 }
  const recentSessionsGeneration = { current: 0 }
  let recentSessionsError = RECENT_SESSIONS_ERROR
  let sessions = ["old"]

  const pending = refreshSessionDetailAndList(
    sessionRefreshRef,
    () => false,
    (revision, accept) => {
      assert.equal(revision, 1)
      assert.equal(accept(), true)
      return new Promise<void>((resolve) => { resolveDetail = resolve })
    },
    () => refreshRecentSessions(
      () => new Promise<{ sessions: string[] }>((resolve) => { resolveList = resolve }),
      recentSessionsGeneration,
      () => true,
      (fresh) => { sessions = fresh },
      (message) => { recentSessionsError = message },
    ),
  )

  sessionRefreshRef.current += 1
  resolveList({ sessions: ["new"] })
  resolveDetail()
  await pending

  assert.deepEqual(sessions, ["new"])
  assert.equal(recentSessionsError, "")
})

test("only rows Slack has not answered about yet outlive the next list", () => {
  const mine = { id: "mine" }, deleted = { id: "deleted" }, slow = { id: "slow" }
  assert.deepEqual(keepPendingSessions([mine, deleted, slow], [mine], ["slow", "never-shown"]), [mine, slow])
  assert.deepEqual(keepPendingSessions([mine, slow], [mine], []), [mine])
})

test("a new list keeps the object of every session that did not change, and the list itself when none did", () => {
  const session = (id: string, change: object = {}) => ({
    id, title: `Session ${id}`, pinned: false, needsYou: null as string | null,
    lastUserMessage: { at: "2026-12-01T12:00:00Z", text: "Go" }, pullRequests: [{ repository: "acme/app", prNumber: 7, status: "open" }], ...change,
  })
  const previous = [session("a"), session("b"), session("c")]
  // The same data read again from a new response: nothing on the page has to be worked out again.
  assert.equal(keepUnchanged(previous, [session("a"), session("b"), session("c")]), previous)
  const changed = session("b", { pullRequests: [{ repository: "acme/app", prNumber: 7, status: "merged" }] })
  const next = keepUnchanged(previous, [session("a"), changed, session("c")])
  assert.deepEqual([next[0] === previous[0], next[1] === changed, next[2] === previous[2]], [true, true, true])
  // A field that appears, goes away or turns null is a change, and so is one more or one fewer pull request.
  for (const other of [session("b", { goal: undefined }), session("b", { needsYou: "Pick" }), session("b", { lastUserMessage: null }),
    session("b", { pullRequests: [] }), session("b", { pullRequests: [...previous[1].pullRequests, { repository: "acme/app", prNumber: 8, status: "open" }] }),
    (({ pinned: _pinned, ...rest }) => rest)(session("b"))]) {
    assert.equal(keepUnchanged(previous, [session("a"), other as typeof changed, session("c")])[1], other)
  }
  // The new list decides what is listed and in which order.
  const reordered = keepUnchanged(previous, [session("c"), session("d"), session("a")])
  assert.deepEqual(reordered.map(item => item.id), ["c", "d", "a"])
  assert.deepEqual([reordered[0] === previous[2], reordered[2] === previous[0]], [true, true])
  assert.deepEqual(keepUnchanged(previous, [session("a"), session("b")]), [previous[0], previous[1]])
  assert.deepEqual(keepUnchanged(previous, []), [])
  assert.deepEqual(keepUnchanged([], [changed]), [changed])
})

test("a superseded list never reports its pending sessions", async () => {
  const generation = { current: 0 }
  const applied: string[][] = []
  let answer!: (list: { sessions: never[]; sharedPending: string[] }) => void
  const older = refreshRecentSessions(() => new Promise<{ sessions: never[]; sharedPending: string[] }>(resolve => { answer = resolve }),
    generation, () => true, (_sessions, _folders, pending) => { applied.push(pending) }, () => {})
  await refreshRecentSessions(async () => ({ sessions: [], sharedPending: ["slow"] }),
    generation, () => true, (_sessions, _folders, pending) => { applied.push(pending) }, () => {})
  answer({ sessions: [], sharedPending: [] })
  await older
  assert.deepEqual(applied, [["slow"]])
})

const never = new Promise<void>(() => {})

test("a refresh asked for while the first session list loads runs once, after it", async () => {
  let loaded!: () => void
  let refreshes = 0
  const refresh = afterStartupList(new Promise<void>(resolve => { loaded = resolve }), () => { refreshes += 1 }, never)
  refresh()
  refresh()
  assert.equal(refreshes, 0, "the first list must not be discarded by a second request")
  loaded()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(refreshes, 1)
  refresh()
  assert.equal(refreshes, 2, "later stream frames refresh at once")
})

test("a failed first session list still lets the stream refresh it, and a quiet stream asks for nothing", async () => {
  let refreshes = 0
  let quiet = 0
  const refresh = afterStartupList(Promise.reject(new Error("network error")), () => { refreshes += 1 }, never)
  afterStartupList(Promise.resolve(), () => { quiet += 1 }, Promise.resolve())
  refresh()
  assert.equal(refreshes, 0)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(refreshes, 1)
  assert.equal(quiet, 0)
})

test("a first session list that stalls stops holding refreshes once the wait is over", async () => {
  let waitOver!: () => void
  let loaded!: () => void
  let refreshes = 0
  const refresh = afterStartupList(new Promise<void>(resolve => { loaded = resolve }), () => { refreshes += 1 },
    new Promise<void>(resolve => { waitOver = resolve }))
  refresh()
  assert.equal(refreshes, 0)
  waitOver()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(refreshes, 1)
  refresh()
  assert.equal(refreshes, 2)
  loaded()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(refreshes, 2, "the late list does not refresh a second time")
  assert.ok(STARTUP_LIST_WAIT_MS >= 5_000, "a slow phone download must fit inside the wait")
})

function bootWindow(t: TestContext, requests: Record<string, { at: number; response: Promise<Response> }>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  const page = { moyaiBoot: { requests } }
  Object.defineProperty(globalThis, "window", { configurable: true, value: page })
  t.after(() => previous ? Object.defineProperty(globalThis, "window", previous) : Reflect.deleteProperty(globalThis, "window"))
  return page
}

test("an answer the page fetched early is handed out once", async t => {
  bootWindow(t, { "/api/sessions": { at: 1_000, response: Promise.resolve(Response.json({ sessions: [] })) } })
  const first = await takeBootRequest("/api/sessions", 2_000)
  assert.deepEqual(await first?.json(), { sessions: [] })
  assert.equal(await takeBootRequest("/api/sessions", 2_000), undefined)
  assert.equal(await takeBootRequest("/api/me", 2_000), undefined)
})

test("an early answer that failed, was refused or is old is asked again", async t => {
  const page = bootWindow(t, {
    "/api/me": { at: 1_000, response: Promise.resolve(Response.json({}, { status: 401 })) },
    "/api/auth/config": { at: 1_000, response: Promise.reject(new TypeError("Failed to fetch")) },
    "/api/sessions": { at: 1_000, response: Promise.resolve(Response.json({ sessions: [] })) },
  })
  assert.equal(await takeBootRequest("/api/me", 2_000), undefined)
  assert.equal(await takeBootRequest("/api/auth/config", 2_000), undefined)
  assert.equal(await takeBootRequest("/api/sessions", 1_000 + BOOT_REQUEST_MAX_AGE_MS + 1), undefined)
  assert.deepEqual(page.moyaiBoot.requests, {})
})

test("early answers are dropped before someone else signs in", async t => {
  const page = bootWindow(t, { "/api/sessions/sess-1": { at: 1_000, response: Promise.resolve(Response.json({})) } })
  dropBootRequests()
  assert.deepEqual(page.moyaiBoot.requests, {})
  assert.equal(await takeBootRequest("/api/sessions/sess-1", 1_000), undefined)
})

/** Runs the script at the top of index.html against a fake page and reports what it asked for. */
async function bootPage(url: string, { tag = true } = {}) {
  const html = await readFile(new URL("../src/index.html", import.meta.url), "utf8")
  // The page's own script is the only one without attributes. It is read by position, since nothing here filters HTML.
  const from = html.indexOf("<script>")
  assert.ok(from >= 0, "index.html starts the first requests itself")
  const script = html.slice(from + "<script>".length, html.indexOf("</script>", from))
  const asked: { path: string; cache?: string }[] = []
  const listeners: Record<string, (() => void)[]> = { load: [], DOMContentLoaded: [] }
  let observed: ((entries: { getEntries(): { name: string }[] }) => void) | undefined
  let observing = false
  const app = { src: "http://localhost/assets/index-abc.js" }
  const page = {
    window: {} as { moyaiBoot?: { requests: Record<string, { at: number; response: Promise<Response> }> } },
    location: new URL(url),
    fetch: (path: string, init?: RequestInit) => {
      asked.push({ path, cache: init?.cache })
      return Promise.reject(new TypeError("offline"))
    },
    document: {
      querySelector: () => tag ? app : null,
      addEventListener: (type: string, listener: () => void) => listeners[type].push(listener),
      removeEventListener: (type: string, listener: () => void) => { listeners[type] = listeners[type].filter(item => item !== listener) },
    },
    PerformanceObserver: class {
      constructor(callback: typeof observed) { observed = callback }
      observe() { observing = true }
      disconnect() { observing = false }
    },
  }
  new Function(...Object.keys(page), script)(...Object.values(page))
  // A rejected early request stays quiet here and is asked again by the app.
  await new Promise(resolve => setImmediate(resolve))
  return {
    asked: () => asked.map(request => request.path),
    cache: () => asked.map(request => request.cache),
    requests: () => page.window.moyaiBoot?.requests,
    downloaded: (name: string) => { if (observing) observed?.({ getEntries: () => [{ name }] }) },
    parsed: () => listeners.DOMContentLoaded.forEach(listener => listener()),
    /** The stylesheet after the script's tag has loaded, so the tag is parsed. */
    stylesheetLoaded: () => { tag = true; listeners.load.forEach(listener => listener()) },
    watching: () => listeners.load.length > 0,
    observing: () => observing,
    app,
  }
}

test("the page asks for sign-in settings and the account at once, and the large reads once the app has downloaded", async t => {
  const page = await bootPage("http://localhost/")
  assert.deepEqual(page.asked(), ["/api/auth/config", "/api/me"])
  assert.deepEqual(page.cache(), ["no-store", "no-store"])
  page.downloaded("http://localhost/assets/index-abc.css")
  assert.deepEqual(page.asked(), ["/api/auth/config", "/api/me"], "the list must not compete with the app's script")
  page.downloaded(page.app.src)
  page.downloaded(page.app.src)
  page.parsed()
  assert.deepEqual(page.asked(), ["/api/auth/config", "/api/me", "/api/sessions"])
  assert.deepEqual(Object.keys(page.requests()!), ["/api/auth/config", "/api/me", "/api/sessions"])
  assert.equal(page.observing(), false, "the page stops watching downloads once it has asked")

  const id = "sess-2c30b586-ec15-4724-be1c-fb30c435ef35"
  const link = await bootPage(`http://localhost/sessions/${id}`)
  assert.deepEqual(link.asked(), ["/api/auth/config", "/api/me"], "a long session must not compete with the app's script")
  link.downloaded(link.app.src)
  assert.deepEqual(link.asked(), ["/api/auth/config", "/api/me", `/api/sessions/${id}`], "the list is not what a session link waits for")
  // The app reads the session from this same path, which is how it finds the early answer.
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => Response.json({}))
  await api.getSession(id)
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [link.asked()[2]])
})

test("a script that downloaded before its tag was parsed still starts the large read before it runs", async () => {
  const page = await bootPage("http://localhost/", { tag: false })
  page.downloaded(page.app.src)
  assert.deepEqual(page.asked(), ["/api/auth/config", "/api/me"])
  page.stylesheetLoaded()
  assert.deepEqual(page.asked(), ["/api/auth/config", "/api/me", "/api/sessions"])
  assert.equal(page.observing(), false)
  assert.equal(page.watching(), false, "the page stops listening for loads once it has asked")
})

test("a download the page did not see is asked for when the app's script has run, and only once", async () => {
  const page = await bootPage("http://localhost/")
  page.parsed()
  assert.deepEqual(page.asked(), ["/api/auth/config", "/api/me", "/api/sessions"])
  assert.equal(page.observing(), false)
  page.downloaded(page.app.src)
  page.parsed()
  assert.deepEqual(page.asked(), ["/api/auth/config", "/api/me", "/api/sessions"])
})

test("sign-in and consent entry points ask only for sign-in settings and the account", async () => {
  for (const url of [
    "http://localhost/#slack_sign_in=token", "http://localhost/sessions/sess-1#slack_profile_link=token",
    "http://localhost/connect/mcp?client_id=app", "http://localhost/desktop/sign-in?port=1", "http://localhost/settings/profile",
    "http://localhost/sessions/a%2Fb", "http://localhost/sessions/sess-1/extra",
  ]) {
    const page = await bootPage(url)
    page.downloaded(page.app.src)
    page.parsed()
    assert.deepEqual(page.asked(), ["/api/auth/config", "/api/me"], url)
  }
})

type Listed = { id: string; updatedAt: string; title?: string; sharedBy?: string }
const listed = (id: string, updatedAt: string, more: Partial<Listed> = {}): Listed => ({ id, updatedAt, ...more })
const ids = (sessions: Listed[]) => sessions.map(session => session.id)

test("a stream message changes only the sessions it names and keeps the list in the server's order", () => {
  const a = listed("a", "2027-01-05"), b = listed("b", "2027-01-04"), c = listed("c", "2027-01-03")
  const joined = listed("joined", "2027-01-09", { sharedBy: "Ada" })
  const previous = [a, b, c, joined]

  const next = applySessionChanges(previous, [listed("c", "2027-01-06", { title: "now running" }), listed("new", "2027-01-02")], ["b"])
  // The changed session moves to the front as the newest, the new one lands by its time, and joined sessions stay last.
  assert.deepEqual(ids(next), ["c", "a", "new", "joined"])
  assert.equal(next[0].title, "now running")
  // Sessions the message does not name are the same objects, so nothing that reads them has to work again.
  assert.equal(next[1], a)
  assert.equal(next[3], joined)
  assert.deepEqual(ids(previous), ["a", "b", "c", "joined"], "the list given is left alone")

  assert.equal(applySessionChanges(previous, [], []), previous, "an empty message changes nothing")
  assert.deepEqual(ids(applySessionChanges(previous, [listed("a", "2027-01-05", { title: "renamed" })], [])), ["a", "b", "c", "joined"])
  assert.deepEqual(ids(applySessionChanges([], [listed("x", "2027-01-01"), listed("y", "2027-01-02")], ["gone"])), ["y", "x"])
})

function followedList(start = 1_000) {
  let clock = start
  let reads = 0
  let checks: (() => void)[] = []
  const sync = sessionListSync<Listed, { id: string }>(() => { reads++ }, () => clock, run => { checks.push(run) })
  return { sync, reads: () => reads, wait(ms: number) { clock += ms },
    /** Runs what the sync asked to look at again later. */
    later() {
      const due = checks
      checks = []
      for (const run of due) run()
    } }
}
const frame = (more: Partial<SessionListFrame<Listed, { id: string }>> = {}): SessionListFrame<Listed, { id: string }> =>
  ({ sessions: [], removed: [], ...more })

test("the page reads the list once at startup when the stream starts from the list it just read", () => {
  const { sync, reads } = followedList()
  const request = sync.request()
  assert.equal(sync.following(), false)
  // The stream's first message arrives while the first request is still in flight.
  assert.equal(sync.receive(frame({ stamp: "s0", refetch: true })), false, "the first message carries no changes")
  assert.equal(reads(), 0, "the request in flight may bring that very list")
  request.apply([listed("a", "2027-01-01")], [], "s0")
  request.done()
  assert.equal(reads(), 0)
  assert.equal(sync.following(), true)
})

test("the page reads the list again when the stream starts from a different list", () => {
  const { sync, reads } = followedList()
  const early = sync.request()
  sync.receive(frame({ stamp: "s1", refetch: true }))
  early.apply([listed("a", "2027-01-01")], [], "s0")
  assert.equal(sync.following(), false)
  early.done()
  assert.equal(reads(), 1)
  // A request that began after the message is current whatever its stamp.
  const late = sync.request()
  late.apply([listed("a", "2027-01-02")], [], "s2")
  late.done()
  assert.equal(reads(), 1)
  assert.equal(sync.following(), true)
})

test("a first message naming the list already held needs no request, and any other one does", () => {
  const { sync, reads } = followedList()
  const request = sync.request()
  request.apply([], [], "s0")
  request.done()
  assert.equal(sync.following(), false, "nothing is followed before the stream has spoken")
  sync.receive(frame({ stamp: "s0", refetch: true }))
  assert.equal(reads(), 0)
  assert.equal(sync.following(), true)

  // A change to the person's own sessions moves the name of the list along with it.
  sync.receive(frame({ sessions: [listed("a", "2027-01-03")], stamp: "s1" }))
  sync.lost()
  assert.equal(sync.following(), false)
  sync.receive(frame({ stamp: "s1", refetch: true }))
  assert.equal(reads(), 0, "reconnecting to the list already held reads nothing")
  assert.equal(sync.following(), true)

  sync.lost()
  sync.receive(frame({ stamp: "s2", refetch: true }))
  assert.equal(reads(), 1, "the list changed while the stream was away")
  assert.equal(sync.following(), false)
})

test("a change to a joined session, or a server that sends whole lists, makes the page read the list", () => {
  const { sync, reads } = followedList()
  const request = sync.request()
  sync.receive(frame({ stamp: "s0", refetch: true }))
  request.apply([], [], "s0")
  request.done()
  assert.equal(sync.following(), true)

  sync.receive(frame({ stamp: "s1", refetch: true }))
  assert.equal(reads(), 1)
  assert.equal(sync.following(), false)
  const again = sync.request()
  again.apply([], [], "s1")
  again.done()
  assert.equal(sync.following(), true)

  // A server from before changes were sent has no `removed`. Its message carries the whole list and is not applied.
  assert.equal(sync.receive({ sessions: [listed("a", "2027-01-01")] }), false)
  assert.deepEqual(sync.take(), [])
  assert.equal(reads(), 2)
  assert.equal(sync.following(), false)
})

test("changes that arrive while the list is being read are put back on top of the response", () => {
  const { sync } = followedList()
  const first = sync.request()
  sync.receive(frame({ stamp: "s0", refetch: true }))
  first.apply([listed("a", "2027-01-01"), listed("b", "2027-01-01")], [], "s0")
  first.done()

  sync.receive(frame({ sessions: [listed("a", "2027-01-02", { title: "before the request" })], stamp: "s1" }))
  const request = sync.request()
  sync.receive(frame({ sessions: [listed("b", "2027-01-03", { title: "during the request" })], removed: ["a"], folders: [{ id: "f" }], stamp: "s2" }))
  // The response was read before that message, so on its own it would bring "a" back and lose the new "b".
  const { sessions, folders } = request.apply([listed("a", "2027-01-02"), listed("b", "2027-01-01")], [], "s1")
  request.done()
  assert.deepEqual(sessions, [listed("b", "2027-01-03", { title: "during the request" })])
  assert.deepEqual(folders, [{ id: "f" }])
  assert.equal(sync.following(), true)

  // Messages from before a later request are not applied to its response.
  const later = sync.request()
  assert.deepEqual(later.apply([listed("c", "2027-01-04")], [], "s3").sessions, [listed("c", "2027-01-04")])
  later.done()
})

test("a stream that goes quiet or drops stops being trusted", () => {
  const { sync, reads, wait } = followedList()
  const request = sync.request()
  sync.receive(frame({ stamp: "s0", refetch: true }))
  request.apply([], [], "s0")
  request.done()
  assert.equal(sync.following(), true)

  wait(30_000)
  sync.heard()
  wait(30_000)
  assert.equal(sync.following(), true, "a ping keeps the stream trusted")
  wait(46_000)
  assert.equal(sync.following(), false, "three missed pings: the connection died without an error")
  sync.heard()
  assert.equal(sync.following(), true)

  sync.lost()
  assert.equal(sync.following(), false)
  // A list read while the stream is down cannot be followed until the stream says which list it starts from.
  const offline = sync.request()
  offline.apply([], [], "s5")
  offline.done()
  assert.equal(sync.following(), false)
  assert.equal(reads(), 0)
})

test("a list request that never answers is not waited for", () => {
  const { sync, reads, wait, later } = followedList()
  // The first list hangs, and the stream's first message arrives while it may still answer.
  const hung = sync.request()
  wait(5_000)
  sync.receive(frame({ stamp: "s1", refetch: true }))
  assert.equal(reads(), 0, "a request five seconds old may still answer")
  // No other message asks for the list: a quiet account sends only pings. The page still gets its list.
  wait(10_000)
  sync.heard()
  later()
  assert.equal(reads(), 1, "the list is read once the request has had its time")
  const read = sync.request()
  read.apply([], [], "s1")
  read.done()
  assert.equal(sync.following(), true)
  hung.done()
  later()
  assert.equal(reads(), 1, "the list is already current when the old request gives up")
})

test("a request that answers in time is not followed by another", () => {
  const { sync, reads, wait, later } = followedList()
  const request = sync.request()
  sync.receive(frame({ stamp: "s1", refetch: true }))
  request.apply([], [], "s1")
  request.done()
  wait(10_000)
  sync.heard()
  later()
  assert.equal(reads(), 0)
  assert.equal(sync.following(), true)
})

test("a change from a connection since dropped is not put on top of the newer list that follows it", () => {
  const { sync, reads } = followedList()
  const request = sync.request()
  // An update to "a" arrives, then the stream drops and comes back naming a newer list.
  sync.receive(frame({ sessions: [listed("a", "2027-01-02", { title: "older" })], stamp: "s1" }))
  sync.lost()
  sync.receive(frame({ stamp: "s2", refetch: true }))
  sync.receive(frame({ sessions: [listed("b", "2027-01-04")], stamp: "s3" }))
  // The response is the list the new connection named, so it already holds everything up to that message.
  const { sessions } = request.apply([listed("a", "2027-01-03", { title: "newer" })], [], "s2")
  request.done()
  assert.deepEqual(sessions, [listed("b", "2027-01-04"), listed("a", "2027-01-03", { title: "newer" })],
    "the older update is left out, and the change that came after the named list is kept")
  assert.equal(sync.following(), true)
  assert.equal(reads(), 0)
})

test("a list that could not be named is read again with every change, as it was before changes were sent", () => {
  const { sync, reads } = followedList()
  const first = sync.request()
  sync.receive(frame({ stamp: "s0", refetch: true }))
  // Slack gave no answer about a joined session, so the list came without a stamp. Only a request asks Slack again.
  first.apply([], [], undefined)
  first.done()
  assert.equal(reads(), 1)
  const second = sync.request()
  second.apply([], [], undefined)
  second.done()
  assert.equal(sync.receive(frame({ sessions: [listed("a", "2027-01-02")], stamp: "s1" })), true, "the change is still put into the list")
  assert.equal(reads(), 2, "and the list is read, which asks Slack again")
  // Slack answers: the list is named, followed, and a change no longer reads it.
  const third = sync.request()
  third.apply([listed("a", "2027-01-02")], [], "s1")
  third.done()
  assert.equal(sync.following(), true)
  sync.receive(frame({ sessions: [listed("a", "2027-01-03")], stamp: "s2" }))
  assert.equal(reads(), 2)
})

test("changes to a list that is not being followed leave its name unknown", () => {
  const { sync, reads } = followedList()
  const request = sync.request()
  request.apply([], [], "s0")
  request.done()
  // The change lands on a list read before the stream said where it starts, so "s1" may not describe it.
  sync.receive(frame({ sessions: [listed("a", "2027-01-01")], stamp: "s1" }))
  sync.lost()
  sync.receive(frame({ stamp: "s1", refetch: true }))
  assert.equal(reads(), 1)
  assert.equal(sync.following(), false)
})

test("a message that asks for the list without naming one is always answered by a read", () => {
  const { sync, reads } = followedList()
  const request = sync.request()
  sync.receive(frame({ stamp: "s0", refetch: true }))
  request.apply([], [], "s0")
  request.done()
  // The server could not read goals, so it names no list.
  sync.receive(frame({ refetch: true }))
  assert.equal(reads(), 1)
  assert.equal(sync.following(), false)
  const waited = sync.request()
  sync.receive(frame({ refetch: true }))
  waited.apply([], [], undefined)
  assert.equal(sync.following(), false, "a response from before the message cannot be known to hold what it asked for")
  waited.done()
  assert.equal(reads(), 2)
})

test("a list that comes without a name is never followed", () => {
  // A server from before stamps, or one that could not check the joined sessions, so the page keeps asking.
  const { sync, reads } = followedList()
  const request = sync.request()
  sync.receive(frame({ stamp: "s0", refetch: true }))
  request.apply([], [], undefined)
  request.done()
  assert.equal(reads(), 1, "the stream named a list and the response could not say it was that one")
  const again = sync.request()
  again.apply([], [], undefined)
  again.done()
  assert.equal(sync.following(), false)
  assert.equal(reads(), 1, "and it does not ask in a loop")
})

test("a finished request does not wait on one that hangs", () => {
  const { sync, reads, wait } = followedList()
  const hung = sync.request()
  wait(11_000)
  const recent = sync.request()
  sync.receive(frame({ stamp: "s1", refetch: true }))
  assert.equal(reads(), 0, "the recent request may bring the list")
  recent.apply([], [], "s0")
  recent.done()
  assert.equal(reads(), 1, "it did not, and the hung one is not worth waiting for")
  hung.done()
  assert.equal(reads(), 1, "the hung one was given up on, so its end asks for nothing more")
})

test("a request given up on is not waited for, and an answer that comes after all is not trusted", () => {
  const { sync, reads, wait } = followedList()
  const hung = sync.request()
  wait(11_000)
  // The page follows the stream from a later request, as if the hung one were not there.
  const request = sync.request()
  sync.receive(frame({ stamp: "s1", refetch: true }))
  request.apply([listed("a", "2027-01-02")], [], "s1")
  request.done()
  assert.equal(sync.following(), true)
  sync.lost()
  sync.receive(frame({ stamp: "s1", refetch: true }))
  assert.equal(reads(), 0, "the stream came back to the list held, and nothing in flight is waited for")
  assert.equal(sync.following(), true)
  sync.receive(frame({ sessions: [listed("a", "2027-01-03")], stamp: "s2" }))
  // The old request answers with a list from before all of that. The changes since were not kept for it.
  assert.deepEqual(hung.apply([listed("a", "2027-01-01")], [], "s0").sessions, [listed("a", "2027-01-01")])
  assert.equal(sync.following(), false)
  hung.done()
  hung.done()
  assert.equal(reads(), 1, "so the list is read again")
})

test("of two requests in flight, the later one decides", () => {
  const { sync, reads } = followedList()
  const early = sync.request()
  sync.receive(frame({ stamp: "s1", refetch: true }))
  const late = sync.request()
  early.done()
  assert.equal(reads(), 0, "the later request began after the message and is still to come")
  late.apply([], [], "s9")
  late.done()
  assert.equal(reads(), 0)
  assert.equal(sync.following(), true)
})

test("a request that was waited for and did not bring the wanted list is followed by one read", () => {
  const { sync, reads } = followedList()
  const superseded = sync.request()
  sync.receive(frame({ stamp: "s1", refetch: true }))
  sync.receive(frame({ stamp: "s2", refetch: true }))
  // Its response is never used: a failure, or a newer request took its place.
  superseded.done()
  superseded.done()
  assert.equal(reads(), 1)
})

test("a burst of messages is handed over once, in order, and a list response takes its place", () => {
  const { sync } = followedList()
  const first = sync.request()
  sync.receive(frame({ stamp: "s0", refetch: true }))
  first.apply([listed("a", "2027-01-01")], [], "s0")
  first.done()

  const running = frame({ sessions: [listed("a", "2027-01-02", { title: "running" })], stamp: "s1" })
  const idle = frame({ sessions: [listed("a", "2027-01-03", { title: "idle" })], stamp: "s2" })
  assert.equal(sync.waiting(), false)
  assert.equal(sync.receive(running), true)
  assert.equal(sync.receive(idle), true)
  assert.equal(sync.waiting(), true)
  const burst = sync.take()
  assert.deepEqual(burst, [running, idle])
  assert.deepEqual(applySessionFrames([listed("a", "2027-01-01"), listed("b", "2027-01-01")], burst),
    [listed("a", "2027-01-03", { title: "idle" }), listed("b", "2027-01-01")], "the latest state of the session wins")
  assert.deepEqual(sync.take(), [], "nothing is applied twice")

  // A change still waiting when a newer list is read must not be put on top of it afterwards.
  sync.receive(frame({ sessions: [listed("a", "2027-01-04", { title: "stale by the time the list arrives" })], stamp: "s3" }))
  const request = sync.request()
  request.apply([listed("a", "2027-01-05")], [], "s4")
  request.done()
  assert.deepEqual(sync.take(), [])
})

test("a list that is slow to draw rests before it is drawn again", () => {
  // A quick list only gathers the changes of one burst.
  assert.equal(listRedrawDelay(0, 0), 100)
  assert.equal(listRedrawDelay(20, 5_000), 100)
  // Seven seconds of drawing earn fourteen of rest, counted from when the drawing ended.
  assert.equal(listRedrawDelay(7_000, 0), 14_000)
  assert.equal(listRedrawDelay(7_000, 4_000), 10_000)
  assert.equal(listRedrawDelay(7_000, 20_000), 100, "the rest is already over")
  // However slow, the list is never left more than fifteen seconds behind.
  assert.equal(listRedrawDelay(60_000, 0), 15_000)
})
