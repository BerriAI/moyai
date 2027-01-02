import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test, { type TestContext } from "node:test"
import { BOOT_REQUEST_MAX_AGE_MS, dropBootRequests, takeBootRequest } from "../src/bootRequests"
import { afterStartupList, holdSessionList, OPEN_SESSION_WAIT_MS, runStartupFetches, STARTUP_LIST_WAIT_MS } from "../src/startup"
import { api } from "../src/v2-api"
import { followSessionList, keepPendingSessions, keepUnchanged, listRequestSettled, ownSessionIds, RECENT_SESSIONS_ERROR, refreshRecentSessions, refreshSessionDetailAndList, refreshSessionRows, replaceSessionRows, sessionAlertMessage, sessionListBehind } from "../src/sessionAlerts"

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

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test("list changes that arrive while a request is out fold into one more request", async () => {
  const calls: Array<string[] | "all"> = []
  const gates: Array<ReturnType<typeof deferred<boolean>>> = []
  const changed = followSessionList({
    refreshAll: () => { calls.push("all"); const gate = deferred<boolean>(); gates.push(gate); return gate.promise },
    refreshRows: ids => { calls.push(ids); const gate = deferred<boolean>(); gates.push(gate); return gate.promise },
  })
  const first = changed(["a"])
  // Five signals land while the first request is still out.
  const burst = [changed(["b"]), changed(["a"]), changed(["c"]), changed(["b"]), changed(["c"])]
  assert.deepEqual(calls, [["a"]])
  gates[0].resolve(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [["a"], ["b", "a", "c"]])
  await first
  let settled = false
  void Promise.all(burst).then(() => { settled = true })
  // A change that arrives now does not hold up the ones already on their way.
  const late = changed(["z"])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false, "a change resolves only after the request that carries it")
  gates[1].resolve(true)
  await Promise.all(burst)
  assert.deepEqual(calls, [["a"], ["b", "a", "c"], ["z"]])
  gates[2].resolve(true)
  await late
  assert.equal(calls.length, 3)

  // Once idle, the next change starts a request of its own.
  const later = changed(["d"])
  assert.deepEqual(calls.at(-1), ["d"])
  gates[3].resolve(true)
  await later
})

test("a whole-list change outranks named rows, and rows that cannot be applied load the whole list", async () => {
  const calls: Array<string[] | "all"> = []
  let rowsResult: boolean | Error = true
  const changed = followSessionList({
    refreshAll: async () => { calls.push("all") },
    refreshRows: async ids => {
      calls.push(ids)
      if (rowsResult instanceof Error) throw rowsResult
      return rowsResult
    },
  })
  const gate = deferred<boolean>()
  const holding = followSessionList({
    refreshAll: async () => { calls.push("all") },
    refreshRows: () => gate.promise,
  })
  const out = holding(["a"])
  void holding(["b"])
  void holding(null)
  void holding(["c"])
  gate.resolve(true)
  await out
  assert.deepEqual(calls, ["all"], "rows folded with a whole-list change are covered by the whole list")

  calls.length = 0
  await changed(["a"])
  assert.deepEqual(calls, [["a"]])

  calls.length = 0
  rowsResult = false
  await changed(["a"])
  assert.deepEqual(calls, [["a"], "all"], "rows that could not be applied fall back to the whole list")

  calls.length = 0
  rowsResult = new Error("offline")
  await changed(["a"])
  assert.deepEqual(calls, [["a"], "all"], "a failed row request falls back to the whole list and its retries")

  calls.length = 0
  await changed(null)
  assert.deepEqual(calls, ["all"])
})

test("a failed whole-list refresh does not stop the next change from being followed", async () => {
  let fail = true
  const calls: string[] = []
  const changed = followSessionList({
    refreshAll: async () => { calls.push("all"); if (fail) throw new Error("offline") },
    refreshRows: async () => false,
  })
  await changed(["a"])
  fail = false
  await changed(null)
  assert.deepEqual(calls, ["all", "all"])
})

test("a list request that never answers does not stop later changes from being followed", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const calls: Array<string[] | "all"> = []
  const never = new Promise<never>(() => {})
  let rows: Promise<boolean> = never
  let whole: Promise<void> = never
  const wanted: Array<() => boolean> = []
  const changed = followSessionList({
    refreshAll: () => { calls.push("all"); return whole },
    refreshRows: (ids, stillWanted) => { calls.push(ids); wanted.push(stillWanted); return rows },
  })
  // The phone changed network under this row request: its connection is dead and no error ever comes.
  const stalled = changed(["a"])
  void changed(["b"])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [["a"]])
  t.mock.timers.tick(29_999)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [["a"]])
  assert.equal(wanted[0](), true)
  // Past the wait the rows are given up for the whole list, which is dead too.
  t.mock.timers.tick(1)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [["a"], "all"])
  assert.equal(wanted[0](), false, "rows given up on must not land later, over newer ones")
  // The connection works again. The change that arrived meanwhile is followed as soon as the wait is over.
  rows = Promise.resolve(true)
  whole = Promise.resolve()
  t.mock.timers.tick(30_000)
  await stalled
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [["a"], "all", ["b"]])
  assert.equal(wanted[1](), false, "rows that were applied are done")
  await changed(null)
  assert.deepEqual(calls, [["a"], "all", ["b"], "all"])
})

test("rows that stopped being wanted while they waited are neither fetched nor applied", async () => {
  // The rows wait for a whole-list request that is still out. The wait for them ends meanwhile.
  const list = heldList(["a"])
  const whole = deferred()
  list.out.current = whole.promise
  let wanted = true
  let asked = 0
  let applied = 0
  const waiting = refreshSessionRows(async () => { asked += 1; return { partial: true, sessions: [{ id: "a" }] } }, ["a"], list, () => wanted, () => { applied += 1 })
  wanted = false
  whole.resolve()
  assert.equal(await waiting, true)
  assert.deepEqual([asked, applied], [0, 0])

  // The wait ends while the row request itself is out: its answer is dropped.
  const rows = deferred<{ partial: boolean; sessions: { id: string }[] }>()
  wanted = true
  const fetching = refreshSessionRows(() => { asked += 1; return rows.promise }, ["a"], heldList(["a"]), () => wanted, () => { applied += 1 })
  await new Promise(resolve => setImmediate(resolve))
  wanted = false
  rows.resolve({ partial: true, sessions: [{ id: "a" }] })
  assert.equal(await fetching, true)
  assert.deepEqual([asked, applied], [1, 0])
})

test("the stream's whole-list refresh goes out after one that is still out, and not later than the wait", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  // The first list is still downloading when the stream says the list changed.
  const first = deferred()
  const out = { current: first.promise as Promise<unknown> }
  let settled = 0
  void listRequestSettled(out).then(() => { settled += 1 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, 0, "asking now would download the list a second time beside the first")
  // Another whole-list request goes out before the first has answered: that one is waited for too.
  const second = deferred()
  out.current = second.promise
  first.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, 0)
  second.reject(new Error("offline"))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, 1, "a failed request is settled too")

  // A request on a dead connection is waited for 30 seconds and no longer.
  const dead = { current: new Promise<unknown>(() => {}) }
  void listRequestSettled(dead).then(() => { settled += 1 })
  t.mock.timers.tick(29_999)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, 1)
  t.mock.timers.tick(1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, 2)

  // Nothing out: nothing to wait for.
  await listRequestSettled({ current: Promise.resolve() })
})

test("an overtaken list refresh waits for the newer request before it decides to retry", async () => {
  // Request 4 was given up on after its wait and request 5 went out. Request 4 now answers, too late to apply.
  const newer = deferred()
  const list = { applied: { current: 3 }, out: { current: newer.promise as Promise<unknown> } }
  let behind: boolean | undefined
  void sessionListBehind(4, list).then(value => { behind = value })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(behind, undefined, "retrying now would discard the newer request's answer")
  list.applied.current = 5
  newer.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(behind, false)

  // The newer request failed, so the list is still behind and the retry is due.
  const failing = deferred()
  const failed = { applied: { current: 3 }, out: { current: failing.promise as Promise<unknown> } }
  const stillBehind = sessionListBehind(4, failed)
  failing.reject(new Error("offline"))
  assert.equal(await stillBehind, true)

  // Another request went out while this one waited: it is waited for as well.
  const first = deferred()
  const second = deferred()
  const chained = { applied: { current: 3 }, out: { current: first.promise as Promise<unknown> } }
  const waiting = sessionListBehind(4, chained)
  chained.out.current = second.promise
  first.resolve()
  await new Promise(resolve => setImmediate(resolve))
  chained.applied.current = 6
  second.resolve()
  assert.equal(await waiting, false)

  // A list that is already up to date needs nothing.
  assert.equal(await sessionListBehind(3, { applied: { current: 3 }, out: { current: new Promise(() => {}) } }), false)
})

test("a newer list request that never answers does not keep an overtaken refresh from retrying", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  // The newer request is stuck on a dead connection: no answer and no error will ever come.
  const list = { applied: { current: 3 }, out: { current: new Promise<unknown>(() => {}) } }
  let behind: boolean | undefined
  void sessionListBehind(4, list).then(value => { behind = value })
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(29_999)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(behind, undefined)
  t.mock.timers.tick(1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(behind, true, "the retry is due once the wait is over")
})

function heldList(ids: string[], generation = 3) {
  return {
    issued: { current: generation }, applied: { current: generation },
    out: { current: Promise.resolve() as Promise<unknown> }, has: (id: string) => ids.includes(id),
  }
}

test("fresh rows replace only the rows they name", async () => {
  const list = heldList(["a", "b"])
  let applied: Map<string, { id: string; title: string }> | undefined
  const asked: string[][] = []
  assert.equal(await refreshSessionRows(
    async ids => { asked.push(ids); return { partial: true, sessions: [{ id: "a", title: "new" }] } },
    ["a"], list, () => true, rows => { applied = rows },
  ), true)
  assert.deepEqual(asked, [["a"]])
  assert.deepEqual([...applied!], [["a", { id: "a", title: "new" }]])
  assert.equal(list.issued.current, 3, "a row refresh never supersedes a whole-list request")
})

test("a row refresh lands after a whole-list request that is still out", async () => {
  const list = heldList([])
  const whole = deferred()
  list.out.current = whole.promise
  list.issued.current = 4
  let asked = 0
  let applied = 0
  const rows = refreshSessionRows(async () => { asked += 1; return { partial: true, sessions: [{ id: "a" }] } }, ["a"], list, () => true, () => { applied += 1 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(asked, 0, "the rows wait instead of starting a second whole-list request")
  // The whole list lands, holding the row.
  list.applied.current = 4
  list.has = id => id === "a"
  whole.resolve()
  assert.equal(await rows, true)
  assert.deepEqual([asked, applied], [1, 1])

  // A whole-list request that failed leaves nothing to merge rows into.
  const failed = heldList(["a"])
  failed.out.current = Promise.reject(new Error("offline"))
  failed.issued.current = 4
  assert.equal(await refreshSessionRows(async () => { asked += 1; return { partial: true, sessions: [{ id: "a" }] } }, ["a"], failed, () => true, () => { applied += 1 }), false)
  assert.deepEqual([asked, applied], [1, 1])
})

test("rows that cannot be trusted ask for the whole list instead", async () => {
  const list = heldList(["a"])
  let applied = 0
  let asked = 0
  const apply = () => { applied += 1 }
  // An older server ignores the row request and sends the whole list.
  assert.equal(await refreshSessionRows(async () => ({ sessions: [{ id: "a" }, { id: "b" }] }), ["a"], list, () => true, apply), false)
  // A row the list does not hold is never fetched alone.
  assert.equal(await refreshSessionRows(async () => { asked += 1; return { partial: true, sessions: [{ id: "new" }] } }, ["new"], list, () => true, apply), false)
  // Nor are more rows than one request should name.
  const many = Array.from({ length: 21 }, (_, index) => `s${index}`)
  assert.equal(await refreshSessionRows(async () => { asked += 1; return { partial: true, sessions: [] } }, many, heldList(many), () => true, apply), false)
  assert.equal(asked, 0)
  // A row the server no longer lists, such as a deleted session.
  assert.equal(await refreshSessionRows(async () => ({ partial: true, sessions: [] }), ["a"], list, () => true, apply), false)
  // A whole-list request issued while the rows were out can land later with older rows.
  const rows = deferred<{ partial: boolean; sessions: { id: string }[] }>()
  const racing = refreshSessionRows(() => rows.promise, ["a"], list, () => true, apply)
  await new Promise(resolve => setImmediate(resolve))
  list.issued.current += 1
  rows.resolve({ partial: true, sessions: [{ id: "a" }] })
  assert.equal(await racing, false)
  assert.equal(applied, 0)
  // A view that went away has nothing left to refresh.
  assert.equal(await refreshSessionRows(async () => ({ partial: true, sessions: [{ id: "a" }] }), ["a"], heldList(["a"]), () => false, apply), true)
  assert.equal(applied, 0)
})

test("a row that did not change leaves the list as it was", () => {
  const a = { id: "a", title: "A", pinned: false }
  const b = { id: "b", title: "B", pinned: false }
  const list = [a, b]
  // The same row again: React sees the same list and draws nothing.
  assert.equal(replaceSessionRows(list, new Map([["a", { ...a }]])), list)
  assert.equal(replaceSessionRows(list, new Map([["missing", { id: "missing", title: "", pinned: false }]])), list)
  const renamed = { ...b, title: "B, renamed" }
  const next = replaceSessionRows(list, new Map([["a", { ...a }], ["b", renamed]]))
  assert.notEqual(next, list)
  assert.deepEqual(next, [a, renamed])
  assert.equal(next[0], a, "an unchanged row keeps its identity")
})

test("a new session is fetched and placed, and a removed one is dropped, without the whole list", async () => {
  const list = heldList(["a", "b"])
  const asked: string[][] = []
  let applied: { rows: string[]; added: string[]; removed: string[] } | undefined
  const apply = (rows: Map<string, { id: string }>, also: { added: string[]; removed: string[] }) => { applied = { rows: [...rows.keys()], ...also } }
  const listRows = async (ids: string[]) => { asked.push(ids); return { partial: true, sessions: ids.map(id => ({ id })) } }
  // The stream named "a" as changed, "new" as new and "b" as gone.
  assert.equal(await refreshSessionRows(listRows, ["a"], list, () => true, apply, { added: ["new"], removed: ["b"] }), true)
  assert.deepEqual(asked, [["a", "new"]], "the new row is fetched with the changed one")
  assert.deepEqual(applied, { rows: ["a", "new"], added: ["new"], removed: ["b"] })

  // A session that only went away needs no request at all.
  asked.length = 0
  assert.equal(await refreshSessionRows(listRows, [], list, () => true, apply, { added: [], removed: ["a"] }), true)
  assert.deepEqual(asked, [])
  assert.deepEqual(applied, { rows: [], added: [], removed: ["a"] })

  // It still waits for a whole-list request that is out, and gives way to the whole list when that is the safer answer.
  applied = undefined
  const behind = heldList(["a"])
  behind.issued.current += 1
  assert.equal(await refreshSessionRows(listRows, [], behind, () => true, apply, { added: [], removed: ["a"] }), false)
  // A new session the server does not list for this person, such as one hidden since.
  assert.equal(await refreshSessionRows(async () => ({ partial: true, sessions: [] }), [], list, () => true, apply, { added: ["new"], removed: [] }), false)
  // An older server answers a row request with the whole list.
  assert.equal(await refreshSessionRows(async () => ({ sessions: [{ id: "new" }] }), [], list, () => true, apply, { added: ["new"], removed: [] }), false)
  // More sessions than one request should name.
  const many = Array.from({ length: 21 }, (_, index) => `s${index}`)
  assert.equal(await refreshSessionRows(listRows, [], list, () => true, apply, { added: many.slice(0, 11), removed: many.slice(11) }), false)
  assert.equal(applied, undefined)
  assert.deepEqual(asked, [])
})

test("a new row goes where the server lists it, and a removed row leaves", () => {
  type Row = { id: string; updatedAt: string; title?: string; sharedBy?: string }
  const row = (id: string, updatedAt: string, more: Partial<Row> = {}): Row => ({ id, updatedAt, ...more })
  const a = row("a", "2027-01-05"), b = row("b", "2027-01-03"), joined = row("joined", "2027-01-09", { sharedBy: "Ada" })
  const list = [a, b, joined]
  // The person's own sessions are listed newest first, ahead of the ones they joined.
  const newest = row("newest", "2027-01-06"), middle = row("middle", "2027-01-04"), oldest = row("oldest", "2027-01-01")
  const place = (rows: Row[], removed: string[] = [], held = list) =>
    replaceSessionRows(held, new Map(rows.map(item => [item.id, item])), { added: rows.map(item => item.id), removed })
  assert.deepEqual(place([newest]), [newest, a, b, joined])
  assert.deepEqual(place([middle]), [a, middle, b, joined])
  assert.deepEqual(place([oldest]), [a, b, oldest, joined])
  assert.deepEqual(place([oldest, newest], [], []), [newest, oldest])
  // A row the stream did not call new is not placed: the list is only patched with what it was told about.
  assert.equal(replaceSessionRows(list, new Map([["middle", middle]])), list)

  const next = replaceSessionRows(list, new Map([["middle", middle], ["b", { ...b, title: "renamed" }]]), { added: ["middle"], removed: ["a"] })
  assert.deepEqual(next, [middle, { ...b, title: "renamed" }, joined])
  assert.equal(next[2], joined, "a row that did not change keeps its identity")
  // The stream speaks for the person's own sessions, so it never drops one a teammate shared.
  assert.equal(place([], ["joined", "unknown"]), list)
  assert.deepEqual(place([], ["b"]), [a, joined])
  // A session named new that the list already holds is just brought up to date.
  assert.deepEqual(place([{ ...a, title: "again" }]), [{ ...a, title: "again" }, b, joined])
})

test("new and removed sessions fold into the next request like changed rows", async () => {
  const calls: Array<{ ids: string[]; added: string[]; removed: string[] }> = []
  const gates: Array<ReturnType<typeof deferred<boolean>>> = []
  const changed = followSessionList({
    refreshAll: async () => { calls.push({ ids: ["all"], added: [], removed: [] }) },
    refreshRows: (ids, _wanted, also) => { calls.push({ ids, ...also }); const gate = deferred<boolean>(); gates.push(gate); return gate.promise },
  })
  const first = changed(["a"])
  // While that request is out: a session appears and changes at once, another goes away, and one comes and goes.
  void changed([], { added: ["new"], removed: [] })
  void changed(["new", "b"], { added: [], removed: [] })
  void changed([], { added: [], removed: ["b"] })
  void changed([], { added: ["brief"], removed: [] })
  const last = changed([], { added: [], removed: ["brief"] })
  assert.deepEqual(calls, [{ ids: ["a"], added: [], removed: [] }])
  gates[0].resolve(true)
  await first
  await new Promise(resolve => setImmediate(resolve))
  // The new session is asked for once, as new. The removed ones are not asked for at all.
  assert.deepEqual(calls[1], { ids: [], added: ["new"], removed: ["b", "brief"] })
  gates[1].resolve(true)
  await last
  assert.equal(calls.length, 2)

  // A removal alone is carried too, and rows that cannot be applied still fall back to the whole list.
  const gone = changed([], { added: [], removed: ["a"] })
  assert.deepEqual(calls[2], { ids: [], added: [], removed: ["a"] })
  gates[2].resolve(false)
  await gone
  assert.deepEqual(calls[3], { ids: ["all"], added: [], removed: [] })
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

test("an early answer nobody reads is cancelled, and one that is read is left whole", async t => {
  const cancelled: string[] = []
  const answer = (name: string, status = 200) => {
    const response = Response.json({ name }, { status })
    const cancel = response.body!.cancel.bind(response.body)
    response.body!.cancel = reason => { cancelled.push(name); return cancel(reason) }
    return Promise.resolve(response)
  }
  // The page's script quiets a request that failed, as here.
  const failed = Promise.reject<Response>(new TypeError("Failed to fetch"))
  failed.catch(() => {})
  bootWindow(t, {
    "/api/me": { at: 1_000, response: answer("refused", 401) },
    "/api/sessions": { at: 1_000, response: answer("old") },
    "/api/sessions/sess-1": { at: 1_000, response: answer("read") },
    "/api/sessions/sess-2": { at: 1_000, response: answer("left behind") },
    "/api/auth/config": { at: 1_000, response: failed },
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  assert.equal(await takeBootRequest("/api/me", 2_000), undefined)
  assert.equal(await takeBootRequest("/api/sessions", 1_000 + BOOT_REQUEST_MAX_AGE_MS + 1), undefined)
  const read = await takeBootRequest("/api/sessions/sess-1", 2_000)
  await tick()
  assert.deepEqual(cancelled.sort(), ["old", "refused"])
  // Leaving the page or showing the sign-in screen drops what is left, including a request that failed.
  dropBootRequests()
  await tick()
  assert.deepEqual(cancelled.sort(), ["left behind", "old", "refused"])
  assert.deepEqual(await read?.json(), { name: "read" })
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
  assert.deepEqual(link.asked(), ["/api/auth/config", "/api/me", `/api/sessions/${id}?tail=100`], "the list is not what a session link waits for")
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
    // The list's event stream lives at this name on the API. Fetched as a session, it would never end.
    "http://localhost/sessions/stream",
  ]) {
    const page = await bootPage(url)
    page.downloaded(page.app.src)
    page.parsed()
    assert.deepEqual(page.asked(), ["/api/auth/config", "/api/me"], url)
  }
})

test("a phone's session link holds the session list until the session arrives, and nothing else holds it", async t => {
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const never = new Promise<never>(() => {})
  const asked: string[] = []

  // Home, a wide screen, or any page other than a session link asks for the list at once.
  void holdSessionList(false).released.then(() => asked.push("home"))
  await tick()
  assert.deepEqual(asked, ["home"])

  // A session link on a phone asks only once the session has arrived, failed, or the menu was opened.
  const link = holdSessionList(true)
  void link.released.then(() => asked.push("link"))
  // A refresh the stream asks for meanwhile waits behind the held list, and then for that list's own download,
  // instead of downloading beside the session or beside the first list.
  let refreshes = 0
  let listed!: () => void
  const list = link.released.then(() => new Promise<void>(resolve => { listed = resolve }))
  const fromStream = afterStartupList(list, () => { refreshes += 1 }, never)
  fromStream()
  await tick()
  assert.deepEqual(asked, ["home"], "the list stays back while the session downloads")
  assert.equal(refreshes, 0)
  assert.equal(link.holding(), true, "a refresh of the open session leaves the list to the hold")
  assert.equal(link.release(), true, "the call that lets the list go says so")
  assert.equal(link.holding(), false)
  assert.equal(link.release(), false, "so a caller that would also ask for the list knows not to")
  assert.equal(holdSessionList(false).release(), false, "a list that was never held was already asked for")
  await tick()
  assert.deepEqual(asked, ["home", "link"])
  assert.equal(refreshes, 0, "the first list is still downloading")
  listed()
  await tick()
  assert.equal(refreshes, 1)

  // A session that stalls gives the list up when the wait is over.
  void holdSessionList(true, 20).released.then(() => asked.push("stalled"))
  await tick()
  assert.equal(asked.includes("stalled"), false)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(asked.at(-1), "stalled")
  assert.ok(OPEN_SESSION_WAIT_MS >= STARTUP_LIST_WAIT_MS)
  // Letting a list go ends its wait, so nothing is left running behind a page that is done.
  const start = Date.now()
  holdSessionList(true).release()
  t.after(() => assert.ok(Date.now() - start < 5_000))
})

test("the list stream speaks only for the person's own sessions", () => {
  // A teammate's shared session wakes its owner's list stream, not the viewer's, so its events still reload the list.
  const own = ownSessionIds([{ id: "mine" }, { id: "theirs", sharedBy: "Sam" }, { id: "also-mine", sharedBy: undefined }])
  assert.deepEqual([...own], ["mine", "also-mine"])
})
