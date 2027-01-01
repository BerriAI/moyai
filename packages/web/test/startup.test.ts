import assert from "node:assert/strict"
import test from "node:test"
import { runStartupFetches } from "../src/startup"
import { followSessionList, keepPendingSessions, RECENT_SESSIONS_ERROR, refreshRecentSessions, refreshSessionDetailAndList, refreshSessionRows, replaceSessionRows, sessionAlertMessage } from "../src/sessionAlerts"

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
