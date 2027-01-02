import assert from "node:assert/strict"
import test from "node:test"
import { parseAppRoute } from "../src/appRoute.js"
import { pageForRoute, reportView, resilientStorage } from "../src/pageUsage.js"

test("maps routes to fixed page names without IDs", () => {
  const cases = {
    "/": "home", "/sessions/sess-1": "session", "/board": "board", "/bots": "bots",
    "/automations/auto-1": "automations",
    "/notifications": "notifications",
    "/artifacts/a1": "artifacts", "/customizations": "knowledge", "/customizations/skills/secret-skill": "skills",
    "/customizations/mcp": "mcp", "/settings/usage": "settings",
  }
  for (const [path, page] of Object.entries(cases)) assert.equal(pageForRoute(parseAppRoute(path)), page, path)
})

const day = () => new Date("2026-12-24T10:00:00Z")

function memoryStorage() {
  const saved = new Map<string, string>()
  return { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value) } }
}

function server() {
  const views: Array<[string, boolean]> = []
  return { views, post: async (page: string, first: boolean) => { views.push([page, first]); return true } }
}

test("reports the first visit to each page once per UTC day", async () => {
  const storage = memoryStorage()
  const { views, post } = server()
  await reportView("board", post, storage, day)
  await reportView("board", post, storage, day)
  await reportView("bots", post, storage, day)
  await reportView("board", post, storage, () => new Date("2026-12-25T00:00:00Z"))
  assert.deepEqual(views, [["board", true], ["board", false], ["bots", true], ["board", true]])
})

test("a visit the server did not count stays a first visit", async () => {
  const storage = memoryStorage()
  const { views, post } = server()
  await reportView("board", async () => false, storage, day)
  await assert.rejects(reportView("board", async () => { throw new Error("offline") }, storage, day))
  await reportView("board", post, storage, day)
  assert.deepEqual(views, [["board", true]])
})

test("overlapping views report one first visit per page", async () => {
  const storage = memoryStorage()
  const { views, post } = server()
  const slowPost = async (page: string, first: boolean) => { await new Promise(resolve => setImmediate(resolve)); return post(page, first) }
  await Promise.all((["board", "board", "bots", "board"] as const).map(page => reportView(page, slowPost, storage, day)))
  await reportView("bots", post, storage, day)
  assert.deepEqual(views, [["board", true], ["board", false], ["bots", true], ["board", false], ["bots", false]])
})

test("remembers the visit when the page closes before the server answers", async () => {
  const storage = memoryStorage()
  const { views, post } = server()
  let sent = () => {}
  const sending = new Promise<void>(resolve => { sent = resolve })
  void reportView("board", () => { sent(); return new Promise<boolean>(() => {}) }, storage, day)
  await sending
  await reportView("board", post, storage, day)
  assert.deepEqual(views, [["board", false]])
})

test("uses the day on which its turn comes when waiting crosses midnight", async () => {
  const storage = memoryStorage()
  const { views, post } = server()
  let now = new Date("2026-12-24T23:59:59Z")
  await reportView("board", post, storage, () => now)
  const wait = async (work: () => boolean) => { now = new Date("2026-12-25T00:00:01Z"); return work() }
  await reportView("board", post, storage, () => now, wait)
  assert.deepEqual(views, [["board", true], ["board", true]])
})

test("a view that fails after midnight does not undo the new day's visit", async () => {
  const storage = memoryStorage()
  const { views, post } = server()
  let now = new Date("2026-12-24T23:59:59Z")
  const failLate = async () => {
    now = new Date("2026-12-25T00:00:01Z")
    await reportView("board", post, storage, () => now)
    return false
  }
  await reportView("board", failLate, storage, () => now)
  await reportView("board", post, storage, () => now)
  assert.deepEqual(views, [["board", true], ["board", false]])
})

test("counts one first visit when storage is blocked or full", async () => {
  const fail = () => { throw new Error("denied") }
  for (const storage of [resilientStorage(fail), resilientStorage(() => ({ getItem: () => null, setItem: fail }))]) {
    const { views, post } = server()
    await reportView("mcp", post, storage, day)
    await reportView("mcp", post, storage, day)
    assert.deepEqual(views, [["mcp", true], ["mcp", false]])
  }
})
