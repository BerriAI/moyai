import assert from "node:assert/strict"
import test from "node:test"
import type { UsageAnalyticsSessionRow } from "@moyai/shared"
import {
  createUsageCache, ROW_STEP, searchUsageSessions, showMoreRows, sortUsageSessions, usageBody, usageQueryKey, visibleCount,
  type RowWindow, type UsageQuery,
} from "../src/usageView.js"

function session(index: number, over: Partial<UsageAnalyticsSessionRow> = {}): UsageAnalyticsSessionRow {
  return {
    id: `s${index}`, title: `Session ${index}`, userId: "u1", userName: "Ada", userEmail: "ada@example.com", teamId: null, teamLabel: null,
    harnessId: "codex", modelId: "model-a", origin: "manual", feature: "sessions", sizeBucket: "xs", status: "ready", runsCount: 1,
    spendUsd: index, totalTokens: index, promptTokens: 0, completionTokens: 0, costPerPrUsd: null, costPerMergedPrUsd: null, prs: [],
    createdAt: new Date(Date.UTC(2027, 0, 1) + index * 60_000).toISOString(), lastActiveAt: "", createdInRange: true, canOpen: true, ...over,
  }
}
const label = (feature: string) => feature === "bots" ? "Bots" : "Sessions"
const many = Array.from({ length: 10_000 }, (_, index) => session(index))

test("a table draws its first step, grows by a step, and starts over for another list", () => {
  let held: RowWindow = { key: "", count: ROW_STEP }
  assert.equal(visibleCount(held, "30d|spend"), ROW_STEP)
  held = showMoreRows(held, "30d|spend")
  held = showMoreRows(held, "30d|spend")
  assert.equal(visibleCount(held, "30d|spend"), ROW_STEP * 3)
  assert.equal(visibleCount(held, "30d|spend|search"), ROW_STEP)
  assert.deepEqual(showMoreRows(held, "7d|spend"), { key: "7d|spend", count: ROW_STEP * 2 })
})

test("search and sort read every row, not only the ones drawn", () => {
  const rows = [...many]
  rows[9_876] = session(9_876, { title: "Needle in the last rows" })
  assert.deepEqual(searchUsageSessions(rows, "  needle ", label).map(row => row.id), ["s9876"])
  assert.equal(sortUsageSessions(rows, "spendUsd", "desc")[0].id, "s9999")
  assert.equal(sortUsageSessions(rows, "createdAt", "asc")[0].id, "s0")
  assert.equal(sortUsageSessions(rows, "createdAt", "desc").slice(0, ROW_STEP).at(-1)?.id, "s9900")
  assert.equal(rows[0].id, "s0", "the response's own order is left alone")
})

test("search matches the fields the table shows", () => {
  const rows = [
    session(1, { userEmail: "grace@example.com", userName: "Grace" }),
    session(2, { feature: "bots" }),
    session(3, { harnessId: "claude-code", modelId: "opus" }),
    session(4, { prs: [{ repository: "BerriAI/moyai", prNumber: 2401, url: "", status: "merged", updatedAt: "" }] }),
  ]
  const ids = (search: string) => searchUsageSessions(rows, search, label).map(row => row.id)
  assert.deepEqual(ids("GRACE@"), ["s1"])
  assert.deepEqual(ids("bots"), ["s2"])
  assert.deepEqual(ids("opus"), ["s3"])
  assert.deepEqual(ids("moyai#2401"), ["s4"])
  assert.equal(searchUsageSessions(rows, "", label), rows)
})

test("rows without a cost sort below every row that has one", () => {
  const rows = [session(1, { costPerPrUsd: null }), session(2, { costPerPrUsd: 0.5 }), session(3, { costPerPrUsd: 4 })]
  assert.deepEqual(sortUsageSessions(rows, "costPerPrUsd", "desc").map(row => row.id), ["s3", "s2", "s1"])
  assert.deepEqual(sortUsageSessions(rows, "costPerPrUsd", "asc").map(row => row.id), ["s1", "s2", "s3"])
})

test("each filter is part of the query's key", () => {
  const query: UsageQuery = { days: 30, scope: "all", feature: "", teamId: "", harnessId: "", timeZone: "UTC" }
  const changes: Partial<UsageQuery>[] = [
    { days: 7 }, { scope: "mine" }, { feature: "bots" }, { teamId: "bots" }, { harnessId: "codex" }, { timeZone: "Asia/Kolkata" },
  ]
  const keys = new Set([query, ...changes.map(change => ({ ...query, ...change }))].map(usageQueryKey))
  assert.equal(keys.size, changes.length + 1)
  assert.equal(usageQueryKey({ ...query }), usageQueryKey(query))
})

test("the cache keeps the newest answer per query and drops the one used longest ago", () => {
  const cache = createUsageCache<string>(3)
  cache.set("ada", "a", "a1")
  cache.set("ada", "b", "b1")
  cache.set("ada", "c", "c1")
  cache.set("ada", "a", "a2")
  assert.equal(cache.get("ada", "a"), "a2")
  assert.equal(cache.get("ada", "b"), "b1")
  cache.set("ada", "d", "d1")
  assert.equal(cache.get("ada", "c"), undefined, "c was neither read nor written since a and b")
  assert.deepEqual(["a", "b", "d"].map(key => cache.get("ada", key)), ["a2", "b1", "d1"])
})

test("nothing one account loaded is handed to the next one", () => {
  const cache = createUsageCache<string>()
  cache.set("ada", "30d", "everyone's spend")
  assert.equal(cache.get("grace", "30d"), undefined)
  assert.equal(cache.get("ada", "30d"), undefined, "asking as grace dropped it, so ada loads again too")
  cache.set("ada", "30d", "everyone's spend")
  cache.set("grace", "7d", "grace's spend")
  assert.equal(cache.get("grace", "30d"), undefined)
  assert.equal(cache.get("grace", "7d"), "grace's spend")
})

test("the first load's line stays up for its minimum time even after the answer arrives", () => {
  assert.equal(usageBody(false, false), "nothing", "the first 200ms")
  assert.equal(usageBody(false, true), "loading")
  assert.equal(usageBody(true, true), "loading", "shown less than 300ms ago")
  assert.equal(usageBody(true, false), "data")
})
