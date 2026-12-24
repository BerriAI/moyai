import assert from "node:assert/strict"
import test from "node:test"
import { parseAppRoute } from "../src/appRoute.js"
import { pageForRoute, reportView, resilientStorage } from "../src/pageUsage.js"

test("maps routes to fixed page names without IDs", () => {
  const cases = {
    "/": "home", "/sessions/sess-1": "session", "/sessions/sess-dot-1": "dot", "/board": "board", "/bots": "bots",
    "/artifacts/a1": "artifacts", "/customizations": "knowledge", "/customizations/skills/secret-skill": "skills",
    "/customizations/mcp": "mcp", "/settings/usage": "settings",
  }
  for (const [path, page] of Object.entries(cases)) assert.equal(pageForRoute(parseAppRoute(path)), page, path)
})

const day = new Date("2026-12-24T10:00:00Z")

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
  await reportView("board", post, storage, new Date("2026-12-25T00:00:00Z"))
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

test("overlapping tabs report one first visit per page", async () => {
  const storage = memoryStorage()
  const { views, post } = server()
  let queue = Promise.resolve()
  const lock = (work: () => Promise<void>) => queue = queue.then(work)
  await Promise.all((["board", "board", "bots", "board"] as const).map(page => reportView(page, post, storage, day, lock)))
  assert.deepEqual(views, [["board", true], ["board", false], ["bots", true], ["board", false]])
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
