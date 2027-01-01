import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test, { type TestContext } from "node:test"
import { BOOT_REQUEST_MAX_AGE_MS, dropBootRequests, takeBootRequest } from "../src/bootRequests"
import { afterStartupList, holdSessionList, OPEN_SESSION_WAIT_MS, runStartupFetches, STARTUP_LIST_WAIT_MS } from "../src/startup"
import { api } from "../src/v2-api"
import { keepPendingSessions, keepUnchanged, RECENT_SESSIONS_ERROR, refreshRecentSessions, refreshSessionDetailAndList, sessionAlertMessage } from "../src/sessionAlerts"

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

test("a phone's session link holds the session list until the session arrives, and nothing else holds it", async () => {
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const never = new Promise<never>(() => {})
  const asked: string[] = []

  // Home, a wide screen, or any page other than a session link asks for the list at once.
  void holdSessionList(false, never).released.then(() => asked.push("home"))
  await tick()
  assert.deepEqual(asked, ["home"])

  // A session link on a phone asks only once the session has arrived, failed, or the menu was opened.
  const link = holdSessionList(true, never)
  void link.released.then(() => asked.push("link"))
  // A refresh the stream asks for meanwhile waits behind the held list, and then for that list's own download,
  // instead of downloading beside the session or beside the first list.
  let refreshes = 0
  let listed!: () => void
  const list = link.released.then(() => new Promise<void>(resolve => { listed = resolve }))
  const fromStream = afterStartupList(list, () => { refreshes += 1 }, link.released.then(() => never))
  fromStream()
  await tick()
  assert.deepEqual(asked, ["home"], "the list stays back while the session downloads")
  assert.equal(refreshes, 0)
  assert.equal(link.release(), true, "the call that lets the list go says so")
  assert.equal(link.release(), false, "so a caller that would also ask for the list knows not to")
  assert.equal(holdSessionList(false, never).release(), false, "a list that was never held was already asked for")
  await tick()
  assert.deepEqual(asked, ["home", "link"])
  assert.equal(refreshes, 0, "the first list is still downloading")
  listed()
  await tick()
  assert.equal(refreshes, 1)

  // The wait for a stalled list starts when the list is asked for, so a long session download does not use it up.
  const slow = holdSessionList(true, never)
  let stalled!: () => void
  let late = 0
  const afterSlow = afterStartupList(slow.released.then(() => never), () => { late += 1 },
    slow.released.then(() => new Promise<void>(resolve => { stalled = resolve })))
  afterSlow()
  await tick()
  assert.equal(late, 0)
  slow.release()
  await tick()
  assert.equal(late, 0, "released, and the stalled list still has its full wait")
  stalled()
  await tick()
  assert.equal(late, 1)

  // A session that stalls gives the list up when the wait is over.
  let over!: () => void
  void holdSessionList(true, new Promise<void>(resolve => { over = resolve })).released.then(() => asked.push("stalled"))
  await tick()
  assert.equal(asked.includes("stalled"), false)
  over()
  await tick()
  assert.equal(asked.at(-1), "stalled")
  assert.ok(OPEN_SESSION_WAIT_MS >= STARTUP_LIST_WAIT_MS)
})
