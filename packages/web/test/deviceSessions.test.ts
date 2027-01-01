import assert from "node:assert/strict"
import test from "node:test"
import "fake-indexeddb/auto"
import { IDBFactory, IDBObjectStore } from "fake-indexeddb"
import type { Session, SessionEvent, SessionFolder } from "@moyai/shared"
import { clearDeviceSessions, DEVICE_SESSION_LIMITS, deviceOwner, DeviceSessions, keptOnDevice } from "../src/deviceSessions"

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
const folder = { id: "folder", name: "Project" } as SessionFolder
const seqs = (list?: SessionEvent[]) => list?.map(item => item.seq)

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
    return { state, transcripts: (transcripts as { id: string }[]).map(record => record.id), events: chunks as string[] }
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

test("a reload finds the transcript and the session list that were saved", async () => {
  const indexedDB = new IDBFactory()
  const before = new DeviceSessions("owner", profile(indexedDB))
  await save(before, "a", events("a", 1, 600))
  // The page learns which sessions came from Slack after the list, so it is asked when the list is written.
  let slack = new Set<string>()
  before.saveList([session("a"), session("b")], [folder], () => slack)
  slack = new Set(["b", "not-listed"])
  await before.flush()

  const after = new DeviceSessions("owner", profile(indexedDB))
  assert.equal(after.hasTranscript("a"), true, "known at once, before the database has opened")
  assert.equal(after.hasTranscript("b"), false)
  assert.deepEqual(await after.readTranscript("a"), events("a", 1, 600))
  assert.deepEqual(await after.readList(), { sessions: [session("a"), session("b")], folders: [folder], slack: ["b"] })
  assert.equal((await stored(indexedDB)).events.length, 3, "600 events are stored 250 to a record")
})

test("nothing from an incognito, unpersonalized or shared session reaches the stored list", async () => {
  assert.equal(keptOnDevice(session("plain")), true)
  assert.equal(keptOnDevice(session("incognito", { incognito: true })), false)
  assert.equal(keptOnDevice(session("unpersonalized", { unpersonalized: true })), false)
  assert.equal(keptOnDevice(session("shared", { sharedBy: "Someone" })), false)

  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", profile(indexedDB))
  store.saveList([
    session("plain"), session("secret-incognito", { incognito: true }),
    session("secret-unpersonalized", { incognito: true, unpersonalized: true }), session("secret-shared", { sharedBy: "Someone" }),
  ], [], () => ["secret-incognito", "secret-shared", "plain"])
  await store.flush()
  assert.deepEqual((await store.readList())?.sessions.map(item => item.id), ["plain"])
  assert.doesNotMatch(JSON.stringify(await stored(indexedDB)), /secret/)
})

test("nobody signed in stores nothing", async () => {
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions(undefined, profile(indexedDB))
  await save(store, "a", events("a", 1, 3))
  store.saveList([session("a")], [])
  await store.flush()
  assert.equal(await store.hasTranscript("a"), false)
  assert.equal(await store.readTranscript("a"), undefined)
  assert.equal(await store.readList(), undefined)
  assert.equal(await holdsNothing(indexedDB), true)
  assert.equal(deviceOwner(undefined), undefined)
})

test("signing out removes everything, and a tab left open on that account cannot write it back", async () => {
  const indexedDB = new IDBFactory()
  const tab = new DeviceSessions("owner", profile(indexedDB))
  await save(tab, "a", events("a", 1, 3))
  tab.saveList([session("a")], [folder])
  await tab.flush()

  await clear(indexedDB)
  assert.equal(await holdsNothing(indexedDB), true)

  await save(tab, "a", events("a", 1, 4))
  tab.saveList([session("a")], [folder])
  await tab.flush()
  assert.equal(await tab.readTranscript("a"), undefined)
  assert.equal(await tab.readList(), undefined)
  assert.equal(await holdsNothing(indexedDB), true)
  assert.equal(profile(indexedDB).local.size, 0, "nor does it put back the note of what was stored")

  // A tab whose hint was written after the sign-out (it was mid-write) removes it on its next turn.
  const other = new DeviceSessions("owner", profile(indexedDB))
  await save(other, "a", events("a", 1, 3))
  await clear(indexedDB)
  profile(indexedDB).local.set("moyai-device-sessions", JSON.stringify({ owner: "owner", ids: ["a"] }))
  await save(other, "a", events("a", 1, 4))
  assert.equal(profile(indexedDB).local.size, 0)
  // One that names a new owner is not this tab's to remove.
  const mine = new DeviceSessions("owner", profile(indexedDB))
  await mine.readList()
  const theirs = new DeviceSessions("someone else", profile(indexedDB))
  await theirs.readList()
  await save(mine, "a", events("a", 1, 5))
  assert.deepEqual(JSON.parse(profile(indexedDB).local.get("moyai-device-sessions")!), { owner: "someone else", ids: [] })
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
  mine.saveList([session("a")], [])
  await mine.flush()

  const theirs = new DeviceSessions(otherTeam, profile(indexedDB))
  assert.equal(theirs.hasTranscript("a"), false)
  assert.equal(await theirs.readTranscript("a"), undefined)
  assert.equal(await theirs.readList(), undefined)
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

test("a transcript or list over its size bound is not kept", async () => {
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", profile(indexedDB))
  const transcript = events("huge", 1, 5)
  await save(store, "huge", transcript)
  assert.equal(await store.hasTranscript("huge"), true)
  transcript.push(event("huge", 6, "x".repeat(DEVICE_SESSION_LIMITS.transcriptChars)))
  await save(store, "huge", transcript)
  assert.equal(await store.hasTranscript("huge"), false)
  assert.deepEqual((await stored(indexedDB)).events, [])

  store.saveList([session("a")], [])
  await store.flush()
  store.saveList([session("a", { title: "x".repeat(DEVICE_SESSION_LIMITS.listChars) })], [])
  await store.flush()
  assert.equal(await store.readList(), undefined)
  assert.equal((await stored(indexedDB)).state.length, 1, "only the owner is left")
})

test("a copy older than a sign-in lasts is not shown and is removed at the next start", async () => {
  const indexedDB = new IDBFactory()
  let now = 10 * DAY
  const store = new DeviceSessions("owner", { ...profile(indexedDB), now: () => now })
  await save(store, "a", events("a", 1, 3))
  store.saveList([session("a")], [])
  await store.flush()
  now += 6 * DAY
  assert.deepEqual(seqs(await store.readTranscript("a")), [1, 2, 3])
  assert.ok(await store.readList())
  now += 2 * DAY
  assert.equal(await store.readTranscript("a"), undefined)
  assert.equal(await store.readList(), undefined)

  const next = new DeviceSessions("owner", { ...profile(indexedDB), now: () => now })
  assert.equal(await next.readList(), undefined)
  assert.equal(next.hasTranscript("a"), false)
  assert.deepEqual(await stored(indexedDB), { state: ["owner"], transcripts: [], events: [] })
})

test("a storage failure reads as nothing stored and never throws", async t => {
  const broken = { open() { throw new DOMException("denied", "SecurityError") } } as unknown as IDBFactory
  const unavailable = new DeviceSessions("owner", { indexedDB: broken })
  await save(unavailable, "a", events("a", 1, 3))
  unavailable.saveList([session("a")], [])
  await unavailable.flush()
  assert.equal(await unavailable.hasTranscript("a"), false)
  assert.equal(await unavailable.readTranscript("a"), undefined)
  assert.equal(await unavailable.readList(), undefined)
  await unavailable.forgetTranscript("a")
  await clearDeviceSessions(broken)

  // A full disk: the write fails, nothing partial is left, and the page stops trying for that session.
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", profile(indexedDB))
  await save(store, "kept", events("kept", 1, 2))
  const put = t.mock.method(IDBObjectStore.prototype, "put", () => { throw new DOMException("full", "QuotaExceededError") })
  await save(store, "a", events("a", 1, 600))
  store.saveList([session("a")], [])
  await store.flush()
  assert.equal(await store.hasTranscript("a"), false)
  assert.equal(await store.readTranscript("a"), undefined)
  assert.equal(await store.readList(), undefined)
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
  store.saveList([session("a")], [])
  await store.flush()
  await store.readTranscript("a")
  await store.readList()
  await clear(indexedDB)
  assert.equal(fetch.mock.callCount(), 0)
})

test("a store that never answers does not hold a session back", async () => {
  // The open request is accepted and then nothing ever comes back.
  const stalled = { open: () => ({}) } as unknown as IDBFactory
  // The hint says a copy exists, so the session asks for it and must get an answer.
  const hints = profile(new IDBFactory()).hints
  hints.setItem("moyai-device-sessions", JSON.stringify({ owner: "owner", ids: ["a"] }))
  const never = new DeviceSessions("owner", { indexedDB: stalled, hints, readDeadlineMs: 20, giveUpMs: 60 })
  assert.equal(never.hasTranscript("a"), true)
  assert.equal(await never.readTranscript("a"), undefined)
  assert.equal(never.hasTranscript("a"), false, "one wait is enough: the page stops asking")
  assert.equal(hints.getItem("moyai-device-sessions"), null, "and so does the next page")
  assert.equal(await never.readList(), undefined)
  // A page that asks for nothing gives the store up after the longer wait, and the next page is not misled.
  hints.setItem("moyai-device-sessions", JSON.stringify({ owner: "owner", ids: ["a"] }))
  const quiet = new DeviceSessions("owner", { indexedDB: stalled, hints, giveUpMs: 10 })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(quiet.hasTranscript("a"), false)
  assert.equal(hints.getItem("moyai-device-sessions"), null)
  // Past the longer wait the store is given up on: later sessions are not made to wait at all.
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(never.hasTranscript("a"), false)
  await never.forgetTranscript("a")
  await never.flush()
  const started = Date.now()
  await clearDeviceSessions(stalled, 20)
  assert.ok(Date.now() - started < 1_000, "signing out does not wait for a store that never answers")

  // The database opened, but a read stalls behind a transaction that never finishes.
  const indexedDB = new IDBFactory()
  const store = new DeviceSessions("owner", { ...profile(indexedDB), readDeadlineMs: 20 })
  await save(store, "a", events("a", 1, 3))
  assert.equal(await store.hasTranscript("a"), true)
  await save(store, "b", events("b", 1, 3))
  const original = IDBObjectStore.prototype.getAll
  IDBObjectStore.prototype.getAll = function () { return {} as IDBRequest }
  try {
    assert.equal(await store.readTranscript("a"), undefined)
  } finally {
    IDBObjectStore.prototype.getAll = original
  }
  // Everything queued behind the stalled read would wait too, so the page gives the store up.
  assert.equal(store.hasTranscript("b"), false)
  assert.equal(await store.readTranscript("b"), undefined)
  await store.flush()
  assert.equal(profile(indexedDB).local.size, 0)

  // A database that opens only after the page gave up on it leaves the hint as it was.
  const slow = new IDBFactory()
  const kept = new DeviceSessions("owner", profile(slow))
  await save(kept, "s", events("s", 1, 2))
  const hint = profile(slow).local.get("moyai-device-sessions")
  const open = slow.open.bind(slow)
  let release!: () => void
  const late = { open: (...args: Parameters<IDBFactory["open"]>) => {
    const request = {} as IDBOpenDBRequest
    release = () => {
      const real = open(...args)
      real.onsuccess = event => { Object.defineProperty(request, "result", { value: real.result }); request.onsuccess?.(event) }
    }
    return request
  } } as unknown as IDBFactory
  const gaveUp = new DeviceSessions("owner", { indexedDB: late, hints: profile(slow).hints, giveUpMs: 10 })
  profile(slow).local.set("moyai-device-sessions", hint!)
  await new Promise(resolve => setTimeout(resolve, 30))
  profile(slow).local.set("moyai-device-sessions", hint!)
  release()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(gaveUp.hasTranscript("s"), false)
  assert.equal(profile(slow).local.get("moyai-device-sessions"), hint)
})

test("a transcript whose session left the server's list, or may no longer be kept, is removed", async () => {
  const indexedDB = new IDBFactory()
  // This tab opened first, so it never saw what the other one stored after.
  const store = new DeviceSessions("owner", profile(indexedDB))
  await store.readList()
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
  // A list requested before the session existed.
  store.keepOnly([session("old")])
  await store.flush()
  created.push(event("new", 3))
  await save(store, "new", created)
  assert.deepEqual((await stored(indexedDB)).transcripts, [])

  store.keepOnly([session("old"), session("new")])
  created.push(event("new", 4))
  await save(store, "new", created)
  assert.deepEqual(seqs(await store.readTranscript("new")), [1, 2, 3, 4])

  // A list that lacked the session is still being applied when the next one, which names it, arrives.
  const racing = new DeviceSessions("owner", profile(indexedDB))
  await racing.readList()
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
  await next.readList()
  created.push(event("new", 5))
  await save(next, "new", created)
  assert.deepEqual(seqs(await next.readTranscript("new")), [1, 2, 3, 4, 5])
})

test("a list too long to keep is not serialized again on every refresh", async t => {
  const store = new DeviceSessions("owner", profile(new IDBFactory()))
  const long = [session("a", { title: "x".repeat(DEVICE_SESSION_LIMITS.listChars) })]
  store.saveList(long, [])
  await store.flush()
  const stringify = t.mock.method(JSON, "stringify")
  store.saveList(long, [])
  await store.flush()
  assert.equal(stringify.mock.callCount(), 0)
  assert.equal(await store.readList(), undefined)
})

test("the hint of what is stored names no session that is not, and goes when the copy goes", async () => {
  const indexedDB = new IDBFactory()
  const { local } = profile(indexedDB)
  const store = new DeviceSessions("owner", profile(indexedDB))
  await save(store, "a", events("a", 1, 2))
  await save(store, "b", events("b", 1, 2))
  await store.forgetTranscript("b")
  store.saveList([session("a"), session("secret", { incognito: true })], [])
  await store.flush()
  assert.deepEqual(JSON.parse(local.get("moyai-device-sessions")!), { owner: "owner", ids: ["a"] })

  // Another account reads nothing from it, and its own start replaces it.
  const other = new DeviceSessions("someone else", profile(indexedDB))
  assert.equal(other.hasTranscript("a"), false)
  await other.readList()
  assert.deepEqual(JSON.parse(local.get("moyai-device-sessions")!), { owner: "someone else", ids: [] })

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

test("a stored list that names a session the server no longer lists is removed, and none is kept off the phone", async () => {
  const indexedDB = new IDBFactory()
  const phone = new DeviceSessions("owner", profile(indexedDB))
  const saveList = async (store: DeviceSessions, ...ids: string[]) => {
    store.saveList(ids.map(id => session(id, { title: `title of ${id}` })), [])
    await store.flush()
  }
  await saveList(phone, "a", "b")

  // Every row is still listed, so the stored list stands between its own writes.
  const same = new DeviceSessions("owner", profile(indexedDB))
  same.keepOnly([session("a"), session("b"), session("c")], true)
  await same.flush()
  assert.deepEqual((await same.readList())?.sessions.map(item => item.id), ["a", "b"])

  // "b" was deleted elsewhere, or turned incognito: its title may not wait on the device for the next write.
  for (const list of [[session("a")], [session("a"), session("b", { incognito: true })]]) {
    await saveList(phone, "a", "b")
    const next = new DeviceSessions("owner", profile(indexedDB))
    next.keepOnly(list, true)
    await next.flush()
    assert.equal(await next.readList(), undefined)
    assert.doesNotMatch(JSON.stringify((await stored(indexedDB)).state), /title of b/)
  }

  // At desktop width nothing reads the list, so a visit there leaves none behind to go stale.
  await saveList(phone, "a", "b")
  const desktop = new DeviceSessions("owner", profile(indexedDB))
  desktop.keepOnly([session("a"), session("b")])
  await desktop.flush()
  assert.equal(await desktop.readList(), undefined)
  assert.deepEqual((await stored(indexedDB)).state, ["owner"])

  // A list still waiting to be written when the window stopped being a phone's is not written afterwards.
  const resized = new DeviceSessions("owner", profile(indexedDB))
  resized.keepOnly([session("a"), session("b")], true)
  resized.saveList([session("a"), session("b")], [])
  resized.keepOnly([session("a"), session("b")], false)
  await resized.flush()
  assert.deepEqual((await stored(indexedDB)).state, ["owner"])
  // Back at phone width the next list is kept again.
  resized.keepOnly([session("a")], true)
  resized.saveList([session("a")], [])
  await resized.flush()
  assert.deepEqual((await resized.readList())?.sessions.map(item => item.id), ["a"])
})
