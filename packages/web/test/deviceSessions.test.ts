import assert from "node:assert/strict"
import test from "node:test"
import "fake-indexeddb/auto"
import { IDBFactory, IDBObjectStore } from "fake-indexeddb"
import type { Session, SessionEvent } from "@moyai/shared"
import { clearDeviceSessions, DEVICE_SESSION_LIMITS, deviceOwner, DeviceSessions, keptOnDevice } from "../src/deviceSessions"
import { api } from "../src/v2-api"

const DAY = 24 * 60 * 60 * 1000

function event(sessionId: string, seq: number, text = `${sessionId}-${seq}`): SessionEvent {
  return {
    id: `${sessionId}-event-${seq}`, seq, sessionId, runId: null, kind: "user_message",
    payload: { text }, createdAt: new Date(0).toISOString(),
  }
}
const events = (sessionId: string, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => event(sessionId, from + index))
const session = (id: string, extra: Partial<Session> = {}) => ({ id, title: id, status: "idle", ...extra }) as Session
// Resolves once the store has opened its database and read what earlier visits left.
const opened = (store: DeviceSessions) => store.readTranscript("nothing stored under this name")
const seqs = (list?: SessionEvent[] | "slow") => Array.isArray(list) ? list.map(item => item.seq) : list

// One browser profile: its IndexedDB and the localStorage beside it.
const storage = new WeakMap<IDBFactory, Map<string, string>>()
function profile(indexedDB: IDBFactory) {
  const map = storage.get(indexedDB) ?? new Map<string, string>()
  storage.set(indexedDB, map)
  return {
    indexedDB, local: map,
    hints: { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value), removeItem: (key: string) => void map.delete(key) },
  }
}
const clear = (indexedDB: IDBFactory) => clearDeviceSessions(indexedDB, undefined, profile(indexedDB).hints)
/** Whose transcripts the note beside the database names. */
function note(indexedDB: IDBFactory) {
  const { owner, ids } = JSON.parse(profile(indexedDB).local.get("moyai-device-sessions")!) as { owner: string; ids: string[] }
  return { owner, ids }
}

const held: { forgotten?: number[] } = {}
/** The sessions the database names as removed for good. */
async function forgottenIn(factory: IDBFactory): Promise<number[] | undefined> {
  held.forgotten = undefined
  await stored(factory)
  return (held as { forgotten?: number[] }).forgotten
}

/** Everything the database holds, read without going through the class under test. */
async function stored(factory: IDBFactory) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open("moyai-device-sessions")
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    if (!db.objectStoreNames.length) return { state: [], transcripts: [], events: [] }
    const tx = db.transaction(["state", "transcripts", "events"])
    const all = (name: string) => new Promise<unknown[]>((resolve, reject) => {
      const request = tx.objectStore(name).getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const [state, transcripts, chunks] = await Promise.all([all("state"), all("transcripts"), all("events")])
    held.forgotten = (state as unknown[]).find(record => Array.isArray(record)) as number[] | undefined
    return {
      // The owner record. `forgottenIn` reads the other thing the state store holds.
      state: (state as { owner?: string }[]).flatMap(record => record.owner ?? []),
      transcripts: (transcripts as { id: string }[]).map(record => record.id), events: chunks as string[],
    }
  } finally {
    db.close()
  }
}
const holdsNothing = async (factory: IDBFactory) => {
  const all = await stored(factory)
  return !all.state.length && !all.transcripts.length && !all.events.length
}

async function save(store: DeviceSessions, id: string, list: SessionEvent[]) {
  store.saveTranscript(id, list)
  await store.flush()
}

test("a reload finds the transcript that was saved", async () => {
  const indexedDB = new IDBFactory()
  const before = new DeviceSessions("owner", profile(indexedDB))
  await save(before, "a", events("a", 1, 600))

  const after = new DeviceSessions("owner", profile(indexedDB))
  assert.equal(after.hasTranscript("a"), true, "known at once, before the database has opened")
  assert.equal(after.hasTranscript("b"), false)
  assert.deepEqual(await after.readTranscript("a"), events("a", 1, 600))
  assert.equal((await stored(indexedDB)).events.length, 3, "600 events are stored 250 to a record")
})

test("an incognito, unpersonalized or shared session may not be kept", () => {
  assert.equal(keptOnDevice(session("plain")), true)
  assert.equal(keptOnDevice(session("incognito", { incognito: true })), false)
  assert.equal(keptOnDevice(session("unpersonalized", { unpersonalized: true })), false)
  assert.equal(keptOnDevice(session("shared", { sharedBy: "Someone" })), false)
})

test("nobody signed in stores nothing", async () => {
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions(undefined, profile(indexedDB))
  await save(store, "a", events("a", 1, 3))
  await store.flush()
  assert.equal(await store.hasTranscript("a"), false)
  assert.equal(await store.readTranscript("a"), undefined)
  assert.equal(await holdsNothing(indexedDB), true)
  assert.equal(deviceOwner(undefined), undefined)
})

test("signing out removes everything, and a tab left open on that account cannot write it back", async () => {
  const indexedDB = new IDBFactory()
  const tab = new DeviceSessions("owner", profile(indexedDB))
  await save(tab, "a", events("a", 1, 3))
  await tab.flush()

  await clear(indexedDB)
  assert.equal(await holdsNothing(indexedDB), true)

  await save(tab, "a", events("a", 1, 4))
  await tab.flush()
  assert.equal(await tab.readTranscript("a"), undefined)
  assert.equal(await holdsNothing(indexedDB), true)
  assert.equal(profile(indexedDB).local.size, 0, "nor does it put back the note of what was stored")

  // A tab whose hint was written after the sign-out (it was mid-write) removes it on its next turn.
  const other = new DeviceSessions("owner", profile(indexedDB))
  await save(other, "a", events("a", 1, 3))
  await clear(indexedDB)
  profile(indexedDB).local.set("moyai-device-sessions", JSON.stringify({ owner: "owner", ids: ["a"] }))
  await save(other, "a", events("a", 1, 4))
  assert.equal(profile(indexedDB).local.size, 0)
  // The same account signs in again. A tab that slept through the sign-out belongs to the old sign-in, and
  // what it still holds is not written into the new one's store. The new sign-in's hint is not its to remove.
  const sleeper = new DeviceSessions("owner", profile(indexedDB))
  await save(sleeper, "a", events("a", 1, 3))
  await clear(indexedDB)
  const again = new DeviceSessions("owner", profile(indexedDB))
  await save(again, "b", events("b", 1, 2))
  await save(sleeper, "a", events("a", 1, 4))
  assert.equal(await sleeper.readTranscript("b"), undefined)
  assert.deepEqual((await stored(indexedDB)).transcripts, ["b"])
  assert.deepEqual(note(indexedDB), { owner: "owner", ids: ["b"] })
  assert.deepEqual(seqs(await again.readTranscript("b")), [1, 2])
  await clear(indexedDB)

  // One that names a new owner is not this tab's to remove.
  const mine = new DeviceSessions("owner", profile(indexedDB))
  await opened(mine)
  const theirs = new DeviceSessions("someone else", profile(indexedDB))
  await opened(theirs)
  await save(mine, "a", events("a", 1, 5))
  assert.deepEqual(note(indexedDB), { owner: "someone else", ids: [] })
})

test("a different account or team starts empty and removes what the last one stored", async () => {
  const first = deviceOwner({ id: "user", mode: "litellm", teamId: "team-a" })
  const otherTeam = deviceOwner({ id: "user", mode: "litellm", teamId: "team-b" })
  assert.notEqual(first, otherTeam)
  assert.notEqual(first, deviceOwner({ id: "other", mode: "litellm", teamId: "team-a" }))
  assert.equal(first, deviceOwner({ id: "user", mode: "litellm", teamId: "team-a" }))

  const indexedDB = new IDBFactory()
  const mine = new DeviceSessions(first, profile(indexedDB))
  await save(mine, "a", events("a", 1, 3))
  await mine.flush()

  const theirs = new DeviceSessions(otherTeam, profile(indexedDB))
  assert.equal(theirs.hasTranscript("a"), false)
  assert.equal(await theirs.readTranscript("a"), undefined)
  assert.deepEqual(await stored(indexedDB), { state: [otherTeam], transcripts: [], events: [] })

  // The first account's tab is still open. It reads nothing of the new owner's and writes nothing.
  await save(theirs, "b", events("b", 1, 2))
  assert.equal(await mine.readTranscript("b"), undefined)
  await save(mine, "a", events("a", 1, 4))
  assert.deepEqual((await stored(indexedDB)).transcripts, ["b"])
})

test("a forgotten session is removed and is not stored again from the same page", async () => {
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", profile(indexedDB))
  await save(store, "kept", events("kept", 1, 2))
  await save(store, "deleted", events("deleted", 1, 300))
  // A write still waiting for its turn must not land after the removal.
  store.saveTranscript("deleted", events("deleted", 1, 301))
  await store.forgetTranscript("deleted")
  assert.equal(await store.hasTranscript("deleted"), false)
  // Closing the deleted session's view saves what it had.
  await save(store, "deleted", events("deleted", 1, 302))
  assert.equal(await store.readTranscript("deleted"), undefined)
  const all = await stored(indexedDB)
  assert.deepEqual(all.transcripts, ["kept"])
  assert.doesNotMatch(JSON.stringify(all.events), /deleted/)
})

test("a removed transcript can be stored again", async () => {
  const store = new DeviceSessions("owner", profile(new IDBFactory()))
  await save(store, "a", events("a", 1, 9))
  await store.removeTranscript("a")
  assert.equal(await store.readTranscript("a"), undefined)
  await save(store, "a", events("a", 1, 4))
  assert.deepEqual(seqs(await store.readTranscript("a")), [1, 2, 3, 4])
})

test("later saves write only the events after the stored ones", async t => {
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", profile(indexedDB))
  const transcript = events("a", 1, 300)
  await save(store, "a", transcript)
  const put = t.mock.method(IDBObjectStore.prototype, "put")
  transcript.push(...events("a", 301, 303))
  await save(store, "a", transcript)
  const written = put.mock.calls.map(call => call.arguments[0]).filter(value => typeof value === "string")
  assert.deepEqual(written.map(json => seqs(JSON.parse(json))), [[301, 302, 303]])
  assert.deepEqual(await new DeviceSessions("owner", profile(indexedDB)).readTranscript("a"), events("a", 1, 303))
})

test("two tabs saving the same session never store an event twice or out of order", async () => {
  const indexedDB = new IDBFactory()
  const one = new DeviceSessions("owner", profile(indexedDB))
  await opened(one)
  const two = new DeviceSessions("owner", profile(indexedDB))
  await save(one, "a", events("a", 1, 10))
  await save(two, "a", events("a", 1, 14))
  await save(one, "a", events("a", 1, 12))
  await save(one, "a", events("a", 1, 16))
  assert.deepEqual(seqs(await two.readTranscript("a")), Array.from({ length: 16 }, (_, index) => index + 1))

  // A tab that holds only a later window replaces the copy instead of leaving a hole in it.
  await save(two, "a", events("a", 40, 45))
  assert.deepEqual(seqs(await one.readTranscript("a")), [40, 41, 42, 43, 44, 45])
  // An older tab that no longer connects to the stored copy leaves it alone.
  await save(one, "a", events("a", 1, 20))
  assert.deepEqual(seqs(await one.readTranscript("a")), [40, 41, 42, 43, 44, 45])
})

test("only the five most recently saved transcripts are kept", async () => {
  const indexedDB = new IDBFactory()
  let now = 1_000
  const store = new DeviceSessions("owner", { ...profile(indexedDB), now: () => now })
  for (const id of ["s1", "s2", "s3", "s4", "s5", "s6"]) {
    now += 1_000
    await save(store, id, events(id, 1, 3))
  }
  assert.deepEqual((await stored(indexedDB)).transcripts, ["s2", "s3", "s4", "s5", "s6"])
  assert.equal(await store.hasTranscript("s1"), false)
  assert.equal(await store.readTranscript("s1"), undefined)
  assert.doesNotMatch(JSON.stringify((await stored(indexedDB)).events), /s1-event/)

  // Opening s2 again makes it the newest, so s3 is the next to go.
  now += 1_000
  await save(store, "s2", events("s2", 1, 3))
  now += 1_000
  await save(store, "s7", events("s7", 1, 3))
  assert.deepEqual((await stored(indexedDB)).transcripts, ["s2", "s4", "s5", "s6", "s7"])
})

test("the stored transcripts stay under the total size bound by dropping the oldest", async () => {
  const indexedDB = new IDBFactory()
  let now = 1_000
  const store = new DeviceSessions("owner", { ...profile(indexedDB), now: () => now })
  const big = (id: string) => [event(id, 1, "x".repeat(DEVICE_SESSION_LIMITS.transcriptChars - 1_000))]
  for (const id of ["b1", "b2", "b3"]) {
    now += 1_000
    await save(store, id, big(id))
  }
  const all = await stored(indexedDB)
  assert.deepEqual(all.transcripts, ["b2", "b3"])
  assert.ok(all.events.reduce((sum, json) => sum + json.length, 0) <= DEVICE_SESSION_LIMITS.totalChars)
})

test("a transcript over its size bound is not kept", async () => {
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", profile(indexedDB))
  const transcript = events("huge", 1, 5)
  await save(store, "huge", transcript)
  assert.equal(await store.hasTranscript("huge"), true)
  transcript.push(event("huge", 6, "x".repeat(DEVICE_SESSION_LIMITS.transcriptChars)))
  await save(store, "huge", transcript)
  assert.equal(await store.hasTranscript("huge"), false)
  assert.deepEqual((await stored(indexedDB)).events, [])
})

test("a copy older than a sign-in lasts is not shown and is removed at the next start", async () => {
  const indexedDB = new IDBFactory()
  let now = 10 * DAY
  const store = new DeviceSessions("owner", { ...profile(indexedDB), now: () => now })
  await save(store, "a", events("a", 1, 3))
  await store.flush()
  now += 6 * DAY
  assert.deepEqual(seqs(await store.readTranscript("a")), [1, 2, 3])
  now += 2 * DAY
  assert.equal(await store.readTranscript("a"), undefined)

  const next = new DeviceSessions("owner", { ...profile(indexedDB), now: () => now })
  await opened(next)
  assert.equal(next.hasTranscript("a"), false)
  assert.deepEqual(await stored(indexedDB), { state: ["owner"], transcripts: [], events: [] })
})

test("a storage failure reads as nothing stored and never throws", async t => {
  const broken = { open() { throw new DOMException("denied", "SecurityError") } } as unknown as IDBFactory
  const unavailable = new DeviceSessions("owner", { indexedDB: broken })
  await save(unavailable, "a", events("a", 1, 3))
  await unavailable.flush()
  assert.equal(await unavailable.hasTranscript("a"), false)
  assert.equal(await unavailable.readTranscript("a"), undefined)
  await unavailable.forgetTranscript("a")
  await clearDeviceSessions(broken)

  // A full disk: the write fails, nothing partial is left, and the page stops trying for that session.
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", profile(indexedDB))
  await save(store, "kept", events("kept", 1, 2))
  const put = t.mock.method(IDBObjectStore.prototype, "put", () => { throw new DOMException("full", "QuotaExceededError") })
  await save(store, "a", events("a", 1, 600))
  await store.flush()
  assert.equal(await store.hasTranscript("a"), false)
  assert.equal(await store.readTranscript("a"), undefined)
  const attempts = put.mock.callCount()
  await save(store, "a", events("a", 1, 601))
  assert.equal(put.mock.callCount(), attempts)
  put.mock.restore()
  assert.deepEqual(seqs(await store.readTranscript("kept")), [1, 2])
  assert.deepEqual((await stored(indexedDB)).transcripts, ["kept"])
})

test("saving and reading never leave the browser profile", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("The device store must not use the network.") })
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", profile(indexedDB))
  await save(store, "a", events("a", 1, 3))
  await store.flush()
  await store.readTranscript("a")
  await opened(store)
  await clear(indexedDB)
  assert.equal(fetch.mock.callCount(), 0)
})

/** A factory whose database opens only when released, like a cold or stalled store. */
function delayedOpen(indexedDB: IDBFactory) {
  let release = () => {}
  const factory = { open: (...args: Parameters<IDBFactory["open"]>) => {
    const request = {} as IDBOpenDBRequest
    release = () => {
      const real = indexedDB.open(...args)
      Object.defineProperty(request, "result", { get: () => real.result })
      real.onupgradeneeded = event => request.onupgradeneeded?.(event)
      real.onsuccess = event => request.onsuccess?.(event)
    }
    return request
  } } as unknown as IDBFactory
  return { factory, release: () => release() }
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test("a store that never answers does not hold a session back", async () => {
  // The open request is accepted and then nothing ever comes back.
  const stalled = { open: () => ({}) } as unknown as IDBFactory
  // The hint says a copy exists, so the session asks for it and must get an answer.
  const hints = profile(new IDBFactory()).hints
  hints.setItem("moyai-device-sessions", JSON.stringify({ owner: "owner", ids: ["a"] }))
  const never = new DeviceSessions("owner", { indexedDB: stalled, hints, readDeadlineMs: 20, giveUpMs: 60 })
  assert.equal(never.hasTranscript("a"), true)
  assert.equal(await never.readTranscript("a"), "slow")
  // Past the longer wait the store is given up on: later sessions are not made to wait, on this page or the next.
  await pause(80)
  assert.equal(never.hasTranscript("a"), false)
  assert.equal(hints.getItem("moyai-device-sessions"), null)
  await never.forgetTranscript("a")
  await never.flush()
  const started = Date.now()
  await clearDeviceSessions(stalled, 20)
  assert.ok(Date.now() - started < 1_000, "signing out does not wait for a store that never answers")

  // The database opened, but one transaction never finishes. Everything queued behind it would wait too.
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", { ...profile(indexedDB), readDeadlineMs: 20, giveUpMs: 60 })
  await save(store, "a", events("a", 1, 3))
  await save(store, "b", events("b", 1, 3))
  const original = IDBObjectStore.prototype.getAll
  IDBObjectStore.prototype.getAll = function () { return {} as IDBRequest }
  try {
    assert.equal(await store.readTranscript("a"), "slow")
    await pause(80)
  } finally {
    IDBObjectStore.prototype.getAll = original
  }
  assert.equal(store.hasTranscript("b"), false)
  assert.equal(await store.readTranscript("b"), undefined)
  await store.flush()
  assert.equal(profile(indexedDB).local.size, 0)

  // A database that opens only after the page gave up on it leaves the hint as it was.
  const slow = new IDBFactory()
  const kept = new DeviceSessions("owner", profile(slow))
  await save(kept, "s", events("s", 1, 2))
  const hint = profile(slow).local.get("moyai-device-sessions")
  const { factory, release } = delayedOpen(slow)
  const gaveUp = new DeviceSessions("owner", { indexedDB: factory, hints: profile(slow).hints, giveUpMs: 10 })
  await pause(30)
  profile(slow).local.set("moyai-device-sessions", hint!)
  release()
  await pause(30)
  assert.equal(gaveUp.hasTranscript("s"), false)
  assert.equal(profile(slow).local.get("moyai-device-sessions"), hint)
})

test("a store that is only slow keeps its copies and stays in use", async () => {
  const indexedDB = new IDBFactory()
  const first = new DeviceSessions("owner", profile(indexedDB))
  await save(first, "a", events("a", 1, 3))
  // A cold start: the database takes longer to open than a session is willing to wait for its copy.
  const { factory, release } = delayedOpen(indexedDB)
  const cold = new DeviceSessions("owner", { indexedDB: factory, hints: profile(indexedDB).hints, readDeadlineMs: 20 })
  assert.equal(cold.hasTranscript("a"), true)
  assert.equal(await cold.readTranscript("a"), "slow", "this once the session downloads")
  release()
  await pause(20)
  assert.equal(cold.hasTranscript("a"), true)
  assert.deepEqual(seqs(await cold.readTranscript("a")), [1, 2, 3])
  assert.deepEqual(note(indexedDB), { owner: "owner", ids: ["a"] })
  await save(cold, "b", events("b", 1, 2))
  assert.deepEqual((await stored(indexedDB)).transcripts, ["a", "b"])
})

test("a sign-out that could not empty the store in time is finished without touching a later sign-in", async () => {
  // Nobody signs in again: the clear removes the ended sign-in's copy whenever the store lets it.
  const quiet = new IDBFactory()
  await save(new DeviceSessions("owner", profile(quiet)), "a", events("a", 1, 3))
  const stuck = delayedOpen(quiet)
  await clearDeviceSessions(stuck.factory, 20, profile(quiet).hints)
  assert.equal(profile(quiet).local.size, 0, "the note goes at once, so no page opens from the copy")
  assert.deepEqual((await stored(quiet)).transcripts, ["a"])
  stuck.release()
  await pause(30)
  assert.equal(await holdsNothing(quiet), true)

  // The same account signs in again before the clear gets its turn.
  const indexedDB = new IDBFactory()
  await save(new DeviceSessions("owner", profile(indexedDB)), "a", events("a", 1, 3))
  const { factory, release } = delayedOpen(indexedDB)
  await clearDeviceSessions(factory, 20, profile(indexedDB).hints)
  // Its page finds no note, so it does not take over what the ended sign-in left: it removes it.
  const next = new DeviceSessions("owner", profile(indexedDB))
  await opened(next)
  assert.equal(next.hasTranscript("a"), false)
  assert.deepEqual((await stored(indexedDB)).transcripts, [])
  await save(next, "b", events("b", 1, 2))
  // The late clear was asked to end the earlier sign-in, and leaves this one alone.
  release()
  await pause(30)
  assert.deepEqual(await stored(indexedDB), { state: ["owner"], transcripts: ["b"], events: [JSON.stringify(events("b", 1, 2))] })
  assert.deepEqual(seqs(await next.readTranscript("b")), [1, 2])
  assert.deepEqual(note(indexedDB), { owner: "owner", ids: ["b"] })
})

test("a transcript whose session left the server's list, or may no longer be kept, is removed", async () => {
  const indexedDB = new IDBFactory()
  // This tab opened first, so it never saw what the other one stored after.
  const store = new DeviceSessions("owner", profile(indexedDB))
  await opened(store)
  const other = new DeviceSessions("owner", profile(indexedDB))
  for (const id of ["stays", "deleted", "hidden"]) await save(other, id, events(id, 1, 3))
  assert.equal(store.hasTranscript("deleted"), false)
  const open = events("hidden", 1, 4)
  store.saveTranscript("hidden", open)
  // "deleted" was deleted on another device, and a bot going incognito made "hidden" incognito.
  store.keepOnly([session("stays"), session("hidden", { incognito: true }), session("late", { incognito: true }), session("never-opened")])
  await store.flush()
  assert.deepEqual((await stored(indexedDB)).transcripts, ["stays"])
  assert.equal(await store.hasTranscript("deleted"), false)
  // An answer for "late" from before it turned incognito arrives only now, and is not written even for a moment.
  const put = IDBObjectStore.prototype.put
  const written: unknown[] = []
  IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
    written.push(args[0])
    return put.apply(this, args)
  }
  try {
    await save(store, "late", events("late", 1, 2))
  } finally {
    IDBObjectStore.prototype.put = put
  }
  assert.deepEqual(written, [])

  // The view of the session that turned incognito is still open and still receiving events.
  open.push(event("hidden", 5))
  await save(store, "hidden", open)
  assert.deepEqual((await stored(indexedDB)).transcripts, ["stays"])
  assert.doesNotMatch(JSON.stringify((await stored(indexedDB)).events), /hidden|deleted/)
})

test("a session missing from one list is stored again once a later list names it", async () => {
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", profile(indexedDB))
  const created = events("new", 1, 2)
  await save(store, "new", created)
  // A list requested before the session existed. From here nothing of the session is written, whether the
  // write was asked for before the list was applied to the database or after.
  store.keepOnly([session("old")])
  const put = IDBObjectStore.prototype.put
  let writes = 0
  IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
    if (this.name !== "state") writes += 1
    return put.apply(this, args)
  }
  try {
    created.push(event("new", 3))
    await save(store, "new", created)
    await save(store, "new", created)
  } finally {
    IDBObjectStore.prototype.put = put
  }
  assert.equal(writes, 0)
  assert.deepEqual((await stored(indexedDB)).transcripts, [])

  // A write already waiting its turn when the list arrives is dropped too.
  const waiting = new DeviceSessions("owner", profile(indexedDB))
  await opened(waiting)
  waiting.saveTranscript("new", created)
  const turn = waiting.flush()
  waiting.keepOnly([session("old")])
  IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
    if (this.name !== "state") writes += 1
    return put.apply(this, args)
  }
  try {
    await turn
    await waiting.flush()
  } finally {
    IDBObjectStore.prototype.put = put
  }
  assert.equal(writes, 0)
  assert.deepEqual((await stored(indexedDB)).transcripts, [])

  store.keepOnly([session("old"), session("new")])
  created.push(event("new", 4))
  await save(store, "new", created)
  assert.deepEqual(seqs(await store.readTranscript("new")), [1, 2, 3, 4])

  // A list that lacked the session is still being applied when the next one, which names it, arrives.
  const racing = new DeviceSessions("owner", profile(indexedDB))
  await opened(racing)
  racing.keepOnly([session("old")])
  const applying = racing.flush()
  racing.keepOnly([session("old"), session("new")])
  await applying
  await racing.flush()
  await save(racing, "new", created)
  assert.deepEqual(seqs(await racing.readTranscript("new")), [1, 2, 3, 4])

  // Both lists can arrive before the database has opened. The later one still decides.
  const next = new DeviceSessions("owner", profile(indexedDB))
  next.keepOnly([session("old")])
  next.keepOnly([session("old"), session("new")])
  await opened(next)
  created.push(event("new", 5))
  await save(next, "new", created)
  assert.deepEqual(seqs(await next.readTranscript("new")), [1, 2, 3, 4, 5])
})

test("the hint of what is stored names no session that is not, and goes when the copy goes", async () => {
  const indexedDB = new IDBFactory()
  const { local } = profile(indexedDB)
  const store = new DeviceSessions("owner", profile(indexedDB))
  await save(store, "a", events("a", 1, 2))
  await save(store, "b", events("b", 1, 2))
  await store.forgetTranscript("b")
  await store.flush()
  assert.deepEqual(note(indexedDB), { owner: "owner", ids: ["a"] })

  // Another account reads nothing from it, and its own start replaces it.
  const other = new DeviceSessions("someone else", profile(indexedDB))
  assert.equal(other.hasTranscript("a"), false)
  await opened(other)
  assert.deepEqual(note(indexedDB), { owner: "someone else", ids: [] })

  await save(other, "c", events("c", 1, 2))
  assert.equal(new DeviceSessions("someone else", profile(indexedDB)).hasTranscript("c"), true)
  await clear(indexedDB)
  assert.equal(local.size, 0)
  assert.equal(new DeviceSessions("someone else", profile(indexedDB)).hasTranscript("c"), false)

  // A hint that outlived its copy costs one read that finds nothing.
  local.set("moyai-device-sessions", JSON.stringify({ owner: "owner", ids: ["gone"] }))
  const stale = new DeviceSessions("owner", profile(indexedDB))
  assert.equal(stale.hasTranscript("gone"), true)
  assert.equal(await stale.readTranscript("gone"), undefined)
  assert.equal(stale.hasTranscript("gone"), false)
  // A browser that refuses localStorage stores and reads as usual, without the shortcut.
  const refused = { getItem() { throw new Error("denied") }, setItem() { throw new Error("denied") }, removeItem() { throw new Error("denied") } }
  const plain = new DeviceSessions("owner", { indexedDB, hints: refused })
  await save(plain, "a", events("a", 1, 2))
  assert.deepEqual(seqs(await plain.readTranscript("a")), [1, 2])
  await clearDeviceSessions(indexedDB, undefined, refused)
})

test("a page still opening its store when the account signed out and in again does not join the new sign-in", async () => {
  const indexedDB = new IDBFactory()
  const first = new DeviceSessions("owner", profile(indexedDB))
  await save(first, "a", events("a", 1, 3))
  // This page starts under the same sign-in, but its database opens late.
  const { factory: slow, release } = delayedOpen(indexedDB)
  const late = new DeviceSessions("owner", { indexedDB: slow, hints: profile(indexedDB).hints })
  late.saveTranscript("a", events("a", 1, 4))
  // Meanwhile the account signs out in another tab, and signs in again.
  await clear(indexedDB)
  const again = new DeviceSessions("owner", profile(indexedDB))
  await save(again, "b", events("b", 1, 2))
  release()
  await new Promise(resolve => setTimeout(resolve, 20))
  await late.flush()
  assert.deepEqual((await stored(indexedDB)).transcripts, ["b"], "what was loaded before the sign-out is not written back")
  assert.equal(late.hasTranscript("b"), false)
  assert.deepEqual(note(indexedDB), { owner: "owner", ids: ["b"] }, "and the new sign-in's note is left alone")
  assert.deepEqual(seqs(await again.readTranscript("b")), [1, 2])

  // A page that starts after the new sign-in joins it.
  const next = new DeviceSessions("owner", profile(indexedDB))
  assert.equal(next.hasTranscript("b"), true)
  await save(next, "c", events("c", 1, 2))
  assert.deepEqual((await stored(indexedDB)).transcripts, ["b", "c"])
})

test("a tab that has not heard a session was removed for good cannot write it back", async () => {
  const indexedDB = new IDBFactory()
  const first = new DeviceSessions("owner", profile(indexedDB))
  await save(first, "bot", events("bot", 1, 3))
  await save(first, "deleted", events("deleted", 1, 3))
  first.keepOnly([session("bot"), session("deleted"), session("turning"), session("refused")])
  await first.flush()
  // This tab still holds an older list. It has more of two stored sessions to write, and the first events of
  // two it opened a moment ago, which have no copy yet.
  const behind = new DeviceSessions("owner", profile(indexedDB))
  await opened(behind)
  behind.keepOnly([session("bot"), session("deleted"), session("turning"), session("refused")])
  await behind.flush()
  for (const id of ["bot", "deleted", "turning", "refused"]) behind.saveTranscript(id, events(id, 1, 4))

  // The first tab learns two bots went incognito, deletes a session, and is refused another.
  first.keepOnly([session("bot", { incognito: true }), session("deleted"), session("turning", { incognito: true }), session("refused")])
  await first.forgetTranscript("deleted")
  await first.forgetTranscript("refused")
  await first.flush()
  assert.deepEqual((await stored(indexedDB)).transcripts, [])

  await behind.flush()
  const after = await stored(indexedDB)
  assert.deepEqual(after.transcripts, [], "the older tab's pending events bring no copy back, and start none")
  assert.deepEqual(after.events, [])
  // Its later events are dropped too, without asking the database again.
  await save(behind, "bot", events("bot", 1, 5))
  assert.deepEqual((await stored(indexedDB)).transcripts, [])
  // A later visit is told the same by the database before its own list arrives.
  const later = new DeviceSessions("owner", profile(indexedDB))
  for (const id of ["bot", "deleted", "turning", "refused"]) await save(later, id, events(id, 1, 6))
  assert.deepEqual((await stored(indexedDB)).transcripts, [])

  // What is recorded names no session: an incognito chat leaves nothing that says which chat it was.
  await first.forgetTranscript("secret-incognito-chat")
  const marks = await forgottenIn(indexedDB)
  assert.equal(marks?.length, 5)
  assert.ok(marks?.every(mark => typeof mark === "number"))
  const everything = JSON.stringify([await stored(indexedDB), marks, [...profile(indexedDB).local]])
  assert.doesNotMatch(everything, /secret|turning|refused|deleted/)

  // Another sign-in's marks mean nothing here: the same session is stored again after signing out and in.
  await clear(indexedDB)
  const again = new DeviceSessions("owner", profile(indexedDB))
  await save(again, "deleted", events("deleted", 1, 2))
  assert.deepEqual((await stored(indexedDB)).transcripts, ["deleted"])
})

test("a full record of removed sessions stops older tabs instead of letting one write a removed copy back", async () => {
  const indexedDB = new IDBFactory()
  const first = new DeviceSessions("owner", profile(indexedDB))
  await save(first, "kept", events("kept", 1, 3))
  // This tab opened a session a moment before the first tab removed it for good, and has not heard.
  const behind = new DeviceSessions("owner", profile(indexedDB))
  await opened(behind)
  behind.saveTranscript("private", events("private", 1, 4))
  await first.forgetTranscript("private")
  // The record of removed sessions has a bound. This many later removals would push the first one out.
  for (let index = 0; index < 200; index += 1) await first.forgetTranscript(`removed-${index}`)
  assert.ok((await forgottenIn(indexedDB))!.length <= 200, "the record stays bounded")

  await behind.flush()
  assert.deepEqual((await stored(indexedDB)).transcripts, ["kept"], "the older tab writes nothing")
  assert.equal(behind.hasTranscript("kept"), false, "and has stopped using the store")
  // The tab that removed them goes on storing, and a reload takes its copies over.
  await save(first, "kept", events("kept", 1, 5))
  await save(first, "next", events("next", 1, 2))
  const reloaded = new DeviceSessions("owner", profile(indexedDB))
  assert.deepEqual(seqs(await reloaded.readTranscript("kept")), [1, 2, 3, 4, 5])
  assert.deepEqual(seqs(await reloaded.readTranscript("next")), [1, 2])
  // The sessions removed last are still refused after the record started over.
  await save(reloaded, "removed-199", events("removed-199", 1, 2))
  assert.deepEqual((await stored(indexedDB)).transcripts.sort(), ["kept", "next"])
})

test("a page that gave up on a slow store does not empty it when the store opens at last", async () => {
  const indexedDB = new IDBFactory()
  const { factory, release } = delayedOpen(indexedDB)
  // This account's page gives the store up while it is still opening.
  const abandoned = new DeviceSessions("owner", { indexedDB: factory, hints: profile(indexedDB).hints, giveUpMs: 10 })
  await pause(30)
  // Someone else signs in and stores a session before that open finishes.
  const other = new DeviceSessions("someone else", profile(indexedDB))
  await save(other, "b", events("b", 1, 2))
  release()
  await pause(30)
  await abandoned.flush()
  assert.deepEqual(await stored(indexedDB), { state: ["someone else"], transcripts: ["b"], events: [JSON.stringify(events("b", 1, 2))] })
  assert.deepEqual(seqs(await other.readTranscript("b")), [1, 2])
  assert.deepEqual(note(indexedDB), { owner: "someone else", ids: ["b"] })
})

/** A signed-in tab with a transcript on the device. */
async function deviceCopy() {
  const store = new DeviceSessions("owner")
  const event: SessionEvent = {
    id: "event-1", seq: 1, sessionId: "session", runId: null, kind: "user_message",
    payload: { text: "private words" }, createdAt: new Date(0).toISOString(),
  }
  store.saveTranscript("session", [event])
  await store.flush()
  assert.ok(await store.readTranscript("session"))
  const empty = async () => !await store.readTranscript("session")
  return { store, empty }
}

test("a request the server answers with 401 removes what the sign-in stored on the device", async t => {
  const events: string[] = []
  let status = 503
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Refused" }, { status }))
  Object.defineProperty(globalThis, "window", { configurable: true, value: { dispatchEvent: (event: Event) => events.push(event.type) } })
  t.after(() => Reflect.deleteProperty(globalThis, "window"))
  const { empty } = await deviceCopy()
  // A failure that says nothing about the sign-in keeps the copy.
  await assert.rejects(api.listSessions(), { status: 503 })
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await empty(), false)

  // Neither does a refused sign-in attempt, which another tab's stale sign-in form can send.
  status = 401
  await assert.rejects(api.passwordSignIn("user@example.test", "wrong"), { status: 401 })
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await empty(), false)

  await assert.rejects(api.listSessions(), { status: 401 })
  assert.deepEqual(events, ["moyai-session-ended", "moyai-session-ended"])
  for (let turn = 0; turn < 50 && !await empty(); turn++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await empty(), true)
})

test("signing out removes the device copy before the request is sent, and again after it", async t => {
  const { empty } = await deviceCopy()
  const emptyAtRequest: boolean[] = []
  let late: Awaited<ReturnType<typeof deviceCopy>> | undefined
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => {
    emptyAtRequest.push(await empty())
    // Another tab loads while the cookie is still valid and stores the account's sessions again.
    late = await deviceCopy()
    return Response.json({ ok: true })
  })
  await api.logout()
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), ["/api/auth/logout"])
  assert.deepEqual(emptyAtRequest, [true])
  assert.equal(await late!.empty(), true)
})
