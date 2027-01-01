import assert from "node:assert/strict"
import test from "node:test"
import { runStartupFetches } from "../src/startup"
import { firstCheck, keepPendingSessions, keepUnchanged, RECENT_SESSIONS_ERROR, refreshRecentSessions, refreshSessionDetailAndList, sessionAlertMessage } from "../src/sessionAlerts"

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

test("each list that arrives is checked once against the open session, even when it changed nothing", () => {
  const last: { current?: { item: { id: string }; list: number } } = {}
  const listed = { id: "open" }
  assert.deepEqual([firstCheck(last, listed, 1), firstCheck(last, listed, 1)], [true, false], "another render of the same list is not a new check")
  // The next list kept the session's object because nothing about it changed. It is still a new arrival.
  assert.deepEqual([firstCheck(last, listed, 2), firstCheck(last, listed, 2)], [true, false])
  // A change made on the page replaces the object without a new list.
  assert.deepEqual([firstCheck(last, { ...listed }, 2), firstCheck(last, listed, 2)], [true, true])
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
