import assert from "node:assert/strict"
import test from "node:test"
import { parseAppRoute } from "../src/appRoute.js"
import { firstVisitToday, pageForRoute } from "../src/pageUsage.js"

test("maps routes to fixed page names without IDs", () => {
  const cases = {
    "/": "home", "/sessions/sess-1": "session", "/sessions/sess-dot-1": "dot", "/board": "board", "/bots": "bots",
    "/artifacts/a1": "artifacts", "/customizations": "knowledge", "/customizations/skills/secret-skill": "skills",
    "/customizations/mcp": "mcp", "/settings/usage": "settings",
  }
  for (const [path, page] of Object.entries(cases)) assert.equal(pageForRoute(parseAppRoute(path)), page, path)
})

test("reports the first visit to each page once per UTC day", () => {
  const saved = new Map<string, string>()
  const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value) } }
  const day = new Date("2026-12-24T10:00:00Z")
  assert.equal(firstVisitToday("board", storage, day), true)
  assert.equal(firstVisitToday("board", storage, day), false)
  assert.equal(firstVisitToday("bots", storage, day), true)
  assert.equal(firstVisitToday("board", storage, new Date("2026-12-25T00:00:00Z")), true)
})

test("still counts one visit when the browser blocks storage", () => {
  assert.equal(firstVisitToday("mcp"), true)
  assert.equal(firstVisitToday("mcp"), false)
})
