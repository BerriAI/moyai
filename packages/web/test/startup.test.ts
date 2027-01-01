import assert from "node:assert/strict"
import test from "node:test"
import { runStartupFetches } from "../src/startup"
import { applySessionChanges, applySessionFrames, keepPendingSessions, listRedrawDelay, RECENT_SESSIONS_ERROR, refreshRecentSessions, refreshSessionDetailAndList, sessionAlertMessage, sessionListSync, type SessionListFrame } from "../src/sessionAlerts"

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
  const sync = sessionListSync<Listed, { id: string }>(() => { reads++ }, () => clock)
  return { sync, reads: () => reads, wait(ms: number) { clock += ms } }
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
  const { sync, reads, wait } = followedList()
  const hung = sync.request()
  wait(5_000)
  sync.receive(frame({ stamp: "s1", refetch: true }))
  assert.equal(reads(), 0, "a request five seconds old may still answer")
  wait(6_000)
  sync.receive(frame({ stamp: "s2", refetch: true }))
  assert.equal(reads(), 1, "after ten seconds the list is read anyway")
  const read = sync.request()
  read.apply([], [], "s2")
  read.done()
  assert.equal(sync.following(), true)
  hung.done()
  assert.equal(reads(), 1, "the list is already current when the old request gives up")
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
  assert.equal(reads(), 2, "nothing was read in between, so the list is asked for again")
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
