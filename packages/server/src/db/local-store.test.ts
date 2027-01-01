import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { it, type TestContext } from "node:test"
import { createHash } from "node:crypto"
import { serialize } from "node:v8"
import { AutomationSchema, RunSchema, SessionSchema, type Bot } from "@moyai/shared"
import { LocalStore } from "./local-store.js"
import { MemoryStore } from "./store.js"
import { defineSessionScopedSlice, defineStoreSlice } from "./slice.js"
import { botStore } from "../plugins/bots/store.js"
import { goalStore } from "../plugins/goals/store.js"
import type { Goal } from "../runtime/goals.js"
import { outcomeStore } from "../plugins/outcomes/store.js"

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "moyai-local-store-test-"))
  const path = join(dir, "state", "store.bin")
  let store = await LocalStore.open(path)
  t.after(async () => { try { await store.close() } finally { await rm(dir, { recursive: true, force: true }) } })
  return { path, get store() { return store }, async restart() { await store.close(); store = await LocalStore.open(path); return store } }
}
const now = "2026-12-29T12:00:00.000Z"
const session = () => SessionSchema.parse({ id: "chat", title: "Saved chat", userId: "owner", status: "paused",
  harnessId: "codex", blueprintId: "local", modelId: "model", createdAt: now, updatedAt: now, lastActiveAt: now })
const bytes = (text: string) => ({ size: Buffer.byteLength(text), signal: new AbortController().signal,
  read: async () => Readable.from([Buffer.from(text)]) })
const collect = async (body: Readable) => { const chunks: Buffer[] = []; for await (const chunk of body) chunks.push(chunk); return Buffer.concat(chunks).toString() }

it("persists chats, runs, transcript, directory, grants, preferences and uploaded bytes across restart", async t => {
  const f = await fixture(t)
  const chat = await f.store.createSession(session())
  await f.store.createRun(RunSchema.parse({ id: "run", sessionId: chat.id, operationKey: "operation", status: "completed",
    prompt: "remember this", harnessId: "codex", modelId: "model", writerEpoch: 1, startedAt: now, finishedAt: now }))
  await f.store.appendEvent(chat.id, "run", "user_message", { text: "Remember the lighthouse." }, { userAuthored: true })
  await f.store.appendEvent(chat.id, "run", "assistant_message", { text: "I remember it." })
  await f.store.withDirectoryLock(async tx => {
    await tx.createFirstAdmin({ id: "owner", email: "owner@example.test", name: "Owner", role: "admin", teamId: null,
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: ["gateway-owner"], createdAt: now, lastSignInAt: now })
    await tx.withSettingLock("default", locked => locked.putSetting("default", { model: "model" }))
  })
  await f.store.updateGatewayGrant("owner", async () => "already-encrypted-grant")
  const folder = await f.store.saveFolder("owner", "Work")
  await f.store.moveSession("owner", chat.id, folder!.id)
  await f.store.pinSession(chat.id, "owner", true)
  await f.store.saveImage(chat.id, "image.png", Buffer.from("image bytes"))
  await f.store.attachments.draft({ id: "owner", teamId: null }, { id: "upload", name: "note.txt", size: 5 }, bytes("draft"))
  await f.store.attachments.claim(chat, ["upload"])
  await f.store.attachments.open({ sessionId: chat.id, reference: "import", ...bytes("imported") })
  await f.store.media.save({ sessionId: chat.id, requestKey: "request", name: "saved.png", mimeType: "image/png", ...bytes("shared") })
  await f.store.media.markPublished(chat.id, "saved.png")
  await f.restart()
  assert.equal((await f.store.getSession(chat.id))?.title, "Saved chat")
  assert.equal((await f.store.getSession(chat.id))?.folderId, folder!.id)
  assert.equal((await f.store.listRuns(chat.id))[0]?.status, "completed")
  assert.deepEqual((await f.store.listEvents(chat.id)).map(event => [event.seq, event.payload.text]), [[1, "Remember the lighthouse."], [2, "I remember it."]])
  assert.equal((await f.store.findUserByGrant("gateway-owner"))?.role, "admin")
  assert.equal(await f.store.getGatewayGrant("owner"), "already-encrypted-grant")
  assert.deepEqual((await f.store.getSetting("default"))?.value, { model: "model" })
  assert.equal((await f.store.getImage(chat.id, "image.png"))?.toString(), "image bytes")
  assert.equal(await collect((await f.store.attachments.read(chat.id, "upload"))!.body), "draft")
  assert.equal(await collect((await f.store.attachments.readImport(chat.id, "import"))!.body), "imported")
  assert.equal(await collect((await f.store.media.read(chat.id, "saved.png", 1, 4))!), "hare")
  assert.equal((await f.store.media.save({ sessionId: chat.id, requestKey: "request", name: "saved.png", mimeType: "image/png", ...bytes("shared") })).published, true)
  assert.equal((await stat(f.path)).mode & 0o777, 0o600)
  assert.equal((await stat(join(f.path, ".."))).mode & 0o777, 0o700)
})

it("commits nested operations together and rolls back a failed outer transaction", async t => {
  const f = await fixture(t)
  await f.store.createSession(session())
  const saved = await readFile(f.path)
  await assert.rejects(f.store.withSession("chat", async tx => {
    await tx.updateSession("chat", { title: "incomplete" })
    await tx.withDirectoryLock(locked => locked.putSetting("incomplete", { value: true }))
    await tx.appendEvent("chat", null, "user_message", { text: "incomplete" })
    throw new Error("abort transaction")
  }), /abort transaction/)
  assert.equal((await f.store.getSession("chat"))?.title, "Saved chat")
  assert.equal(await f.store.getSetting("incomplete"), null)
  assert.deepEqual(await readFile(f.path), saved)
  await Promise.all(Array.from({ length: 12 }, (_, index) => f.store.withSession("chat", async tx => {
    await tx.appendEvent("chat", null, "user_message", { text: String(index) })
  })))
  await f.restart()
  assert.deepEqual((await f.store.listEvents("chat")).map(event => event.seq), Array.from({ length: 12 }, (_, i) => i + 1))
})

it("rejects a second writer and keeps separate local homes isolated", async t => {
  const f = await fixture(t)
  await f.store.putSetting("home", { value: "first" })
  await assert.rejects(LocalStore.open(f.path), /already open/)
  const other = await LocalStore.open(join(f.path, "..", "other.bin"))
  try { assert.equal(await other.getSetting("home"), null) } finally { await other.close() }
})

it("refuses corrupt data without resetting or overwriting it", async t => {
  const f = await fixture(t)
  await f.store.putSetting("keep", { value: true })
  await f.store.close()
  const damaged = await readFile(f.path)
  damaged[damaged.length - 1] ^= 0xff
  await writeFile(f.path, damaged)
  await assert.rejects(LocalStore.open(f.path), /Existing data was left unchanged/)
  await assert.rejects(LocalStore.open(f.path), /Existing data was left unchanged/)
  assert.deepEqual(await readFile(f.path), damaged)
})

it("never acknowledges a failed disk commit and refuses subsequent writes", async t => {
  const f = await fixture(t)
  await f.store.putSetting("keep", { value: true })
  const saved = await readFile(f.path)
  await rename(f.path, f.path + ".backup")
  await mkdir(f.path)
  await assert.rejects(f.store.putSetting("lost", { value: true }), /Could not save local Moyai data/)
  await rm(f.path, { recursive: true })
  await rename(f.path + ".backup", f.path)
  await assert.rejects(f.store.putSetting("later", { value: true }), /Could not save local Moyai data/)
  assert.deepEqual(await readFile(f.path), saved)
  await f.restart()
  assert.deepEqual((await f.store.getSetting("keep"))?.value, { value: true })
  assert.equal(await f.store.getSetting("lost"), null)
  assert.equal(await f.store.getSetting("later"), null)
})

it("recovers a dead writer's lock and only the last committed transaction", async t => {
  const f = await fixture(t)
  await f.store.putSetting("value", { state: "committed" })
  await f.store.close()
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { LocalStore } from ${JSON.stringify(new URL("./local-store.ts", import.meta.url).href)};
    const store = await LocalStore.open(${JSON.stringify(f.path)});
    await store.withDirectoryLock(async tx => {
      await tx.putSetting("value", { state: "uncommitted" });
      console.log("dirty");
      await new Promise(() => { setInterval(() => {}, 1000); });
    });
  `], { stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => { child.kill("SIGKILL") })
  let errors = ""
  child.stderr.on("data", data => { errors += data })
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Child did not start: " + errors)), 10000)
    child.once("error", reject)
    child.once("exit", () => { clearTimeout(timeout); reject(new Error("Child exited: " + errors)) })
    child.stdout.on("data", data => { if (String(data).includes("dirty")) { clearTimeout(timeout); resolve() } })
  })
  child.kill("SIGKILL")
  await once(child, "exit")
  await f.restart()
  assert.deepEqual((await f.store.getSetting("value"))?.value, { state: "committed" })
})

it("classifies every MemoryStore field as durable data or runtime coordination", () => {
  const store = new MemoryStore()
  // A slice keeps its own data, and `detached` holds the saved fields of slices not yet asked for. Both are saved.
  const runtime = new Set(["grantUpdates", "admissions", "sessionUpdates", "sessionListListeners", "webhookStarts", "directoryUpdates", "settingUpdates", "slices", "detached"])
  assert.deepEqual(Object.keys(store).filter(key => !runtime.has(key)).sort(), Object.keys(store.snapshot()).sort())
})

interface Notes { addNote(text: string): Promise<void>; listNotes(): Promise<string[]> }
const notesSlice = defineStoreSlice<Notes>({
  id: "test-notes",
  operations: { addNote: "write", listNotes: "read" },
  postgres: () => { throw new Error("memory only") },
  memory: () => {
    let testNotes: string[] = []
    return {
      snapshot: () => ({ testNotes }),
      restore: snapshot => { testNotes = snapshot.testNotes as string[] },
      addNote: async text => { testNotes.push(text) },
      listNotes: async () => [...testNotes],
    }
  },
})

// A slice that answers without a promise, or saves a value the local store cannot check, does not compile.
// @ts-expect-error a slice method must return a promise
defineStoreSlice<{ listNotes(): string[] }>
// @ts-expect-error a slice method cannot be optional
defineStoreSlice<{ listNotes?(): Promise<string[]> }>
defineStoreSlice<Notes>({ ...notesSlice,
  // @ts-expect-error a saved field must be a map, set, list or number
  memory: owner => ({ ...notesSlice.memory(owner), snapshot: () => ({ enabled: false }) }) })

it("saves a slice's fields beside the store's own and keeps those of a slice nothing asked for", async () => {
  const store = new MemoryStore()
  const before = Object.keys(store.snapshot())
  await store.slice(notesSlice).addNote("first")
  assert.equal(store.slice(notesSlice), store.slice(notesSlice), "one instance per store")
  assert.deepEqual(Object.keys(store.snapshot()).filter(key => !before.includes(key)), ["testNotes"])

  const copy = new MemoryStore()
  copy.restore(store.snapshot())
  assert.deepEqual(copy.snapshot(), store.snapshot())
  assert.deepEqual(await copy.slice(notesSlice).listNotes(), ["first"])
  copy.restore(new MemoryStore().snapshot())
  assert.deepEqual(await copy.slice(notesSlice).listNotes(), [], "a snapshot without the slice empties it")

  const clashing = defineStoreSlice<Notes>({ ...notesSlice, id: "test-clash", memory: owner => ({ ...notesSlice.memory(owner), snapshot: () => ({ settings: new Map() }) }) })
  await store.putSetting("kept", { value: true })
  assert.throws(() => store.slice(clashing), /cannot save a field named settings/)
  const other = defineStoreSlice<Notes>({ ...notesSlice, id: "test-other" })
  assert.throws(() => store.slice(other), /cannot save a field named testNotes/)
  assert.deepEqual((await store.getSetting("kept"))?.value, { value: true })

  const damaged = new MemoryStore()
  damaged.restore({ ...store.snapshot(), testNotes: new Map() })
  assert.throws(() => damaged.slice(notesSlice), /Invalid local store list/)
  assert.ok(damaged.snapshot().testNotes instanceof Map, "a slice that fails to load leaves its saved fields in place")
  const failing = defineStoreSlice<Notes>({ ...notesSlice, id: "test-failing", memory: owner => ({ ...notesSlice.memory(owner), restore: () => { throw new Error("cannot load") } }) })
  const unloaded = new MemoryStore()
  unloaded.restore(store.snapshot())
  assert.throws(() => unloaded.slice(failing), /cannot load/)
  assert.deepEqual(unloaded.snapshot(), store.snapshot())
  assert.deepEqual(await unloaded.slice(notesSlice).listNotes(), ["first"])
})

it("keeps outcomes under the field names the local store file already uses", async () => {
  const store = new MemoryStore()
  const before = Object.keys(store.snapshot())
  await outcomeStore(store).upsertOutcome({ id: "outcome", ownerId: "owner", botId: "bot", statement: "Grow downloads", state: "active",
    automationId: null, cronExpression: null, timezone: "UTC", createdAt: now, updatedAt: now })
  assert.deepEqual(Object.keys(store.snapshot()).filter(key => !before.includes(key)).sort(),
    ["outcomeCounts", "outcomeData", "outcomePosts", "outcomes"])
  const copy = new MemoryStore()
  copy.restore(store.snapshot())
  assert.equal((await outcomeStore(copy).getOutcome("outcome"))?.statement, "Grow downloads")
})

interface Marks { mark(sessionId: string): Promise<void>; marked(): Promise<string[]> }
let refuseMarks = false
let marksWithoutHook = false
const marksSlice = defineSessionScopedSlice<Marks>({
  id: "test-marks",
  operations: { mark: "write", marked: "read" },
  postgres: () => { throw new Error("memory only") },
  memory: () => {
    let testMarks = new Set<string>()
    const slice = {
      snapshot: () => ({ testMarks }),
      restore: (snapshot: Record<string, unknown>) => { testMarks = snapshot.testMarks as Set<string> },
      sessionDeleted: (sessionId: string) => {
        if (refuseMarks) throw new Error("cannot drop")
        testMarks.delete(sessionId)
      },
      mark: async (sessionId: string) => { testMarks.add(sessionId) },
      marked: async () => [...testMarks],
    }
    // A slice built around the type, to show the store refuses it.
    if (marksWithoutHook) delete (slice as Partial<typeof slice>).sessionDeleted
    return slice
  },
})

// A session-scoped slice that cannot drop a deleted session's data does not compile. Never called: defining one registers it.
export function sliceWithoutHook() {
  return defineSessionScopedSlice<Marks>({ ...marksSlice, id: "test-marks-without-hook",
    // @ts-expect-error a session-scoped slice must provide sessionDeleted
    memory: () => ({ snapshot: () => ({}), restore: () => {}, mark: async () => {}, marked: async () => [] }) })
}

it("tells a session-scoped slice when a session is deleted, even one nothing has asked for yet", async t => {
  const store = new MemoryStore()
  for (const id of ["chat", "other"]) {
    await store.createSession({ ...session(), id })
    await store.slice(marksSlice).mark(id)
  }
  const copy = new MemoryStore()
  copy.restore(structuredClone(store.snapshot()))
  await copy.deleteSession("chat")
  assert.deepEqual(await copy.slice(marksSlice).marked(), ["other"], "the copy had not loaded the slice when the session went")
  assert.deepEqual((await store.slice(marksSlice).marked()).sort(), ["chat", "other"])
  await store.deleteSession("chat")
  assert.deepEqual(await store.slice(marksSlice).marked(), ["other"])

  const damaged = new MemoryStore()
  damaged.restore({ ...structuredClone(store.snapshot()), testMarks: [] })
  await assert.rejects(damaged.deleteSession("other"), /Invalid local store set/, "a slice that cannot load fails the delete")
  assert.equal(await damaged.sessionExists("other"), true, "with nothing changed")

  marksWithoutHook = true
  t.after(() => { marksWithoutHook = false })
  const unhooked = new MemoryStore()
  unhooked.restore(structuredClone(store.snapshot()))
  await assert.rejects(unhooked.deleteSession("other"), /is session-scoped but cannot drop/, "a slice without the hook fails the delete")
  assert.equal(await unhooked.sessionExists("other"), true, "with nothing changed")
  marksWithoutHook = false

  refuseMarks = true
  t.after(() => { refuseMarks = false })
  await assert.rejects(store.deleteSession("other"), /cannot drop/, "a loaded slice that fails to drop its data fails the delete")
  assert.equal(await store.sessionExists("other"), true, "and the session is left whole")
})

it("keeps goals under the field name the local store file already uses, and drops one with its session", async () => {
  const store = new MemoryStore()
  const before = Object.keys(store.snapshot())
  await store.createSession(session())
  await goalStore(store).saveGoal({ sessionId: "chat", state: "active" } as Goal)
  assert.deepEqual(Object.keys(store.snapshot()).filter(key => !before.includes(key)), ["goals"])
  const copy = new MemoryStore()
  copy.restore(structuredClone(store.snapshot()))
  await copy.deleteSession("chat")
  assert.equal(await goalStore(copy).sessionGoal("chat"), null)
  assert.equal((await goalStore(store).sessionGoal("chat"))?.state, "active")
})

it("gives an in-memory slice the store that owns it", async () => {
  const titles = defineStoreSlice<{ title(sessionId: string): Promise<string | undefined> }>({
    id: "test-owner-titles",
    operations: { title: "read" },
    postgres: () => { throw new Error("memory only") },
    memory: owner => ({ snapshot: () => ({}), restore: () => {}, title: async sessionId => (await owner.getSession(sessionId))?.title }),
  })
  const store = new MemoryStore()
  await store.createSession(session())
  assert.equal(await store.slice(titles).title("chat"), "Saved chat")
  assert.equal(await new MemoryStore().slice(titles).title("chat"), undefined)
})

it("keeps bots under the field name the local store file already uses, and sees a bot's sessions through its store", async () => {
  const store = new MemoryStore()
  const before = Object.keys(store.snapshot())
  await botStore(store).upsertBot({ id: "bot" } as Bot)
  assert.deepEqual(Object.keys(store.snapshot()).filter(key => !before.includes(key)), ["bots"])
  assert.equal(await botStore(store).botInUse("bot"), false)
  await store.createSession({ ...session(), botId: "bot", isBotChat: true })
  assert.equal(await botStore(store).botInUse("bot"), true)
  assert.equal(await botStore(store).botInUse("other"), false)
})

it("decides whether a bot is in use from one moment, whatever changes while the answer is awaited", async t => {
  const store = new MemoryStore()
  const now = new Date().toISOString()
  await store.upsertAutomation(AutomationSchema.parse({ id: "auto", name: "Nightly", ownerId: "owner", botId: "bot", triggerType: "cron",
    prompt: "work", createdAt: now, updatedAt: now }))
  const lists = [t.mock.method(store, "listSessions"), t.mock.method(store, "listAutomations")]
  // The bot's only use is removed right after the question is asked, before it is answered.
  const asked = botStore(store).botInUse("bot")
  const removed = store.deleteAutomation("auto")
  assert.equal(await asked, true, "the answer is for the moment it was asked")
  await removed
  assert.equal(await botStore(store).botInUse("bot"), false)
  assert.deepEqual(lists.map(list => list.mock.callCount()), [0, 0], "and it never waits on the store's lists")
})

it("persists a slice across restart and rolls it back with a failed transaction", async t => {
  const f = await fixture(t)
  await f.store.createSession(session())
  await f.store.slice(notesSlice).addNote("saved")
  const saved = await readFile(f.path)
  await assert.rejects(f.store.withSession("chat", async tx => {
    await tx.slice(notesSlice).addNote("incomplete")
    throw new Error("abort transaction")
  }), /abort transaction/)
  assert.deepEqual(await f.store.slice(notesSlice).listNotes(), ["saved"])
  assert.deepEqual(await readFile(f.path), saved)

  // This process writes without ever asking for the slice. Its data must survive that.
  await f.restart()
  await f.store.putSetting("unrelated", { value: true })
  await f.restart()
  // A slice first used inside a transaction that fails goes back to what was saved.
  await assert.rejects(f.store.withSession("chat", async tx => {
    await tx.slice(notesSlice).addNote("incomplete")
    throw new Error("abort transaction")
  }), /abort transaction/)
  assert.deepEqual(await f.store.slice(notesSlice).listNotes(), ["saved"])
})

it("concurrent stale-lock reclaimers never remove the replacement writer's lock", { timeout: 20000 }, async t => {
  const f = await fixture(t)
  await f.store.putSetting("kept", { value: true })
  await f.store.close()
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await once(dead, "exit")
  const staleToken = "00000000-0000-0000-0000-000000000000"
  await mkdir(f.path + ".lock")
  const staleFile = join(f.path + ".lock", "owner-" + staleToken)
  await writeFile(staleFile, JSON.stringify({ pid: dead.pid, token: staleToken }))
  const go = f.path + ".go"
  const waiting: Promise<void>[] = []
  const results: Promise<{ state: string; pid: number; error?: string }>[] = []
  const children = Array.from({ length: 4 }, () => {
    // Stop every contender immediately before deleting the same dead token. Once released,
    // one publishes a new owner while the other stale readers are still reclaiming.
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const remove = fs.unlinkSync;
      fs.unlinkSync = function(path) {
        if (path === ${JSON.stringify(staleFile)}) {
          process.send({ state: 'waiting', pid: process.pid });
          const cell = new Int32Array(new SharedArrayBuffer(4));
          const until = Date.now() + 15000;
          while (!fs.existsSync(${JSON.stringify(go)}) && Date.now() < until) Atomics.wait(cell, 0, 0, 10);
        }
        return remove(path);
      };
      syncBuiltinESMExports();
      const { LocalStore } = await import(${JSON.stringify(new URL("./local-store.ts", import.meta.url).href)});
      let store;
      try {
        store = await LocalStore.open(${JSON.stringify(f.path)});
        await store.putSetting('winner', { pid: process.pid });
        process.send({ state: 'acquired', pid: process.pid });
      } catch(error) { process.send({ state: 'rejected', pid: process.pid, error: error.message }); }
      process.on('message', async () => { if (store) await store.close(); process.exit(0); });
    `], { stdio: ["ignore", "ignore", "pipe", "ipc"] })
    t.after(() => { child.kill("SIGKILL") })
    let errors = ""
    child.stderr!.on("data", data => { errors += data })
    waiting.push(new Promise<void>((resolve, reject) => {
      child.on("message", (message: { state: string }) => { if (message.state === "waiting") resolve() })
      child.once("exit", () => reject(new Error("Contender exited before reaching the barrier: " + errors)))
    }))
    results.push(new Promise(resolve => {
      child.on("message", (message: { state: string; pid: number; error?: string }) => { if (message.state !== "waiting") resolve(message) })
    }))
    return child
  })
  await Promise.all(waiting)
  await writeFile(go, "go")
  const outcomes = await Promise.all(results)
  assert.equal(outcomes.filter(result => result.state === "acquired").length, 1)
  assert.equal(outcomes.filter(result => result.state === "rejected" && /already open/.test(result.error ?? "")).length, 3)
  await assert.rejects(LocalStore.open(f.path), /already open/)
  const exited = children.map(child => once(child, "exit"))
  for (const child of children) child.send("close")
  await Promise.all(exited)
  await f.restart()
  assert.deepEqual((await f.store.getSetting("kept"))?.value, { value: true })
  assert.deepEqual((await f.store.getSetting("winner"))?.value, { pid: outcomes.find(result => result.state === "acquired")!.pid })
})

it("recovers a lock directory left empty by interrupted cleanup", async t => {
  const f = await fixture(t)
  await f.store.putSetting("kept", { value: true })
  await f.store.close()
  await mkdir(f.path + ".lock")
  await f.restart()
  assert.deepEqual((await f.store.getSetting("kept"))?.value, { value: true })
  await assert.rejects(LocalStore.open(f.path), /already open/)
})

it("a slow upload does not hold up other chats", { timeout: 10000 }, async t => {
  const f = await fixture(t)
  await f.store.createSession(session())
  const owner = { id: "owner", teamId: null }
  const uploads = [new PassThrough(), new PassThrough(), new PassThrough()]
  const slow = (body: PassThrough) => ({ size: 4, signal: new AbortController().signal, read: async () => body })
  const saving = Promise.all([
    f.store.attachments.draft(owner, { id: "slow", name: "slow.txt", size: 4 }, slow(uploads[0]!)),
    f.store.attachments.open({ sessionId: "chat", reference: "slow", ...slow(uploads[1]!) }),
    f.store.media.save({ sessionId: "chat", requestKey: "slow", name: "slow.png", mimeType: "image/png", ...slow(uploads[2]!) }),
  ])
  await f.store.updateSession("chat", { title: "Still working" })
  assert.equal((await f.store.getSession("chat"))?.title, "Still working")
  for (const upload of uploads) upload.end("done")
  await saving
  await f.store.attachments.claim(session(), ["slow"])
  assert.equal(await collect((await f.store.attachments.read("chat", "slow"))!.body), "done")
  assert.equal(await collect((await f.store.attachments.readImport("chat", "slow"))!.body), "done")
  assert.equal((await f.store.media.get("chat", "slow.png"))?.size, 4)
})

it("does not keep a file whose chat was deleted while it arrived", async t => {
  const f = await fixture(t)
  await f.store.createSession(session())
  const body = new PassThrough()
  const saving = f.store.attachments.open({ sessionId: "chat", reference: "late", size: 4, signal: new AbortController().signal, read: async () => body })
  await f.store.deleteSession("chat")
  body.end("late")
  await assert.rejects(saving, /expired/)
  assert.equal(await f.store.attachments.readImport("chat", "late"), undefined)

  // Reopening a finished import must not bring it back either.
  await f.store.createSession(session())
  const file = { sessionId: "chat", reference: "again", ...bytes("again") }
  await f.store.attachments.open(file)
  const reopening = f.store.attachments.open(file)
  const deleting = f.store.deleteSession("chat")
  await assert.rejects(reopening, /expired/)
  await deleting
  assert.equal(await f.store.attachments.readImport("chat", "again"), undefined)
})

it("chat updates leave saved files alone, and deleting a chat removes them", async t => {
  const f = await fixture(t)
  await f.store.createSession(session())
  const large = "x".repeat(3 * 1024 * 1024)
  await f.store.media.save({ sessionId: "chat", requestKey: "large", name: "large.png", mimeType: "image/png", ...bytes(large) })
  const folder = f.path + ".files"
  const [name, ...others] = await readdir(folder)
  assert.deepEqual(others, [])
  const before = await stat(join(folder, name!))
  assert.equal(before.mode & 0o777, 0o600)
  await f.store.appendEvent("chat", null, "assistant_delta", { text: "reply" })
  const after = await stat(join(folder, name!))
  assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs])
  assert.ok((await stat(f.path)).size < 100_000, "the records must not contain file bytes")
  await assert.rejects(f.store.withSession("chat", async tx => { await tx.deleteSession("chat"); throw new Error("abort") }), /abort/)
  assert.equal(await collect((await f.store.media.read("chat", "large.png", 0, 3))!), "xxxx")
  await writeFile(join(folder, "leftover.tmp"), "interrupted")
  await f.restart()
  assert.deepEqual(await readdir(folder), [name])
  assert.equal((await collect((await f.store.media.read("chat", "large.png", 0, large.length - 1))!)).length, large.length)
  await f.store.deleteSession("chat")
  assert.deepEqual(await readdir(folder), [])
})

it("refuses to open when a saved file is missing", async t => {
  const f = await fixture(t)
  await f.store.createSession(session())
  await f.store.saveImage("chat", "image.png", Buffer.from("image bytes"))
  await f.store.close()
  const saved = await readFile(f.path)
  await rename(f.path + ".files", f.path + ".moved")
  await assert.rejects(LocalStore.open(f.path), /Existing data was left unchanged/)
  assert.deepEqual(await readFile(f.path), saved)
  await rename(f.path + ".moved", f.path + ".files")
  await f.restart()
  assert.equal((await f.store.getImage("chat", "image.png"))?.toString(), "image bytes")
})

it("opens a store that kept file bytes inline", async t => {
  const f = await fixture(t)
  await f.store.close()
  const old = new MemoryStore()
  await old.createSession(session())
  await old.saveImage("chat", "image.png", Buffer.from("image bytes"))
  const { runSlackChannelDenials: _denials, ...snapshot } = old.snapshot()
  const body = serialize(snapshot)
  await writeFile(f.path, Buffer.concat([Buffer.from("moyai-local-store-v1\n"), createHash("sha256").update(body).digest(), body]))
  await f.restart()
  await f.restart()
  assert.equal((await f.store.getImage("chat", "image.png"))?.toString(), "image bytes")
  assert.equal((await readdir(f.path + ".files")).length, 1)
})

it("persists Slack channel denials with the run", async t => {
  const f = await fixture(t)
  await f.store.createRun(RunSchema.parse({ id: "run", sessionId: "chat", operationKey: "operation", status: "running",
    prompt: "read Slack", harnessId: "codex", modelId: "model", writerEpoch: 1, startedAt: now }))
  assert.deepEqual(await f.store.slackChannelDenials("run"), {})
  await f.store.recordSlackChannelDenial("run", "C1", "not_in_channel")
  await f.restart()
  assert.deepEqual(await f.store.slackChannelDenials("run"), { C1: "not_in_channel" })
})

it("runs an afterCommit callback once its transaction is on disk, and drops it when the transaction fails", async t => {
  const f = await fixture(t)
  await f.store.createSession(session())
  const seen: string[] = []
  const saved = async () => (await readFile(f.path)).includes("Renamed in a transaction")

  await f.store.withSession("chat", async tx => {
    await tx.updateSession("chat", { title: "Renamed in a transaction" })
    tx.afterCommit(() => seen.push("committed"))
    assert.deepEqual(seen, [])
    assert.equal(await saved(), false)
  })
  assert.deepEqual(seen, ["committed"])
  assert.equal(await saved(), true)

  await assert.rejects(f.store.withSession("chat", async tx => {
    await tx.updateSession("chat", { title: "Never saved" })
    tx.afterCommit(() => seen.push("rolled back"))
    throw new Error("stop")
  }), /stop/)
  assert.deepEqual(seen, ["committed"])

  f.store.afterCommit(() => seen.push("outside"))
  assert.deepEqual(seen, ["committed", "outside"])
})
