import assert from "node:assert/strict"
import { test } from "node:test"
import { filterUsageTools, monogram, niceAxisMax, usageToolChart, usageToolLogo } from "./usageTools.js"

const row = (id: string, name = id, extra: { source?: "gateway" | "builtin"; logoUrl?: string } = {}) =>
  ({ key: id, id, name, callsCount: 1, sessionsCount: 1, usersCount: 1, shareOfCalls: 1, ...extra })

test("gateway connectors use the gateway logo, then the bundled brand by name", () => {
  assert.deepEqual(usageToolLogo(row("linear", "Linear", { source: "gateway", logoUrl: "https://gw/linear.svg" }), "mcp"),
    { type: "connector", name: "Linear", logoUrl: "https://gw/linear.svg" })
  assert.deepEqual(usageToolLogo(row("granola", "granola", { source: "gateway" }), "mcp"), { type: "connector", name: "granola" })
})

test("built-in servers show the Moyai, LiteLLM or vendor mark", () => {
  assert.deepEqual(usageToolLogo(row("moyai", "Moyai GitHub tools", { source: "builtin" }), "mcp"), { type: "moyai" })
  assert.deepEqual(usageToolLogo(row("litellm", "LiteLLM", { source: "gateway" }), "mcp"), { type: "litellm" })
  assert.deepEqual(usageToolLogo(row("litellm_admin", "LiteLLM admin", { source: "builtin" }), "mcp"), { type: "litellm" })
  assert.deepEqual(usageToolLogo(row("slack_files", "Slack files", { source: "builtin" }), "mcp"), { type: "connector", name: "slack" })
  assert.deepEqual(usageToolLogo(row("onepassword", "1Password", { source: "builtin" }), "mcp"), { type: "connector", name: "1password" })
})

test("a skill named after a bundled brand borrows its mark, others keep their name for a monogram", () => {
  assert.deepEqual(usageToolLogo(row("linear-triage"), "skill"), { type: "connector", name: "linear" })
  assert.deepEqual(usageToolLogo(row("ydrive"), "skill"), { type: "connector", name: "ydrive" })
  // A skill called "moyai" is still a skill, not the built-in server.
  assert.deepEqual(usageToolLogo(row("moyai"), "skill"), { type: "connector", name: "moyai" })
})

test("monograms take two initials", () => {
  assert.equal(monogram("release-notes"), "RN")
  assert.equal(monogram("Google Drive"), "GD")
  assert.equal(monogram("ydrive"), "YD")
  assert.equal(monogram("x"), "X")
  assert.equal(monogram("--"), "?")
})

test("search matches the name or the id", () => {
  const rows = [row("linear", "Linear"), row("moyai", "Moyai GitHub tools")]
  assert.deepEqual(filterUsageTools(rows, " git ").map(item => item.id), ["moyai"])
  assert.deepEqual(filterUsageTools(rows, "LINEAR").map(item => item.id), ["linear"])
  assert.equal(filterUsageTools(rows, "").length, 2)
})

test("the daily chart keeps the busiest rows as series and folds the rest into Other", () => {
  const rows = ["a", "b", "c", "d", "e", "f", "g", "h"].map(id => row(id))
  const day = (date: string, mcpCalls: Record<string, number>, mcpsToDate: number) =>
    ({ date, mcpCalls, skillLoads: { a: 9 }, mcpsToDate, skillsToDate: 1 })
  const chart = usageToolChart(rows, [day("2026-04-01", {}, 0), day("2026-04-02", { b: 2, a: 5, g: 1, h: 3 }, 4)], "mcp")
  assert.deepEqual(chart.series.map(item => item.key), ["a", "b", "c", "d", "e", "f"])
  assert.equal(chart.hasOther, true)
  assert.equal(chart.maxTotal, 11)
  assert.deepEqual(chart.days, [
    { date: "2026-04-01", total: 0, toDate: 0, segments: [] },
    { date: "2026-04-02", total: 11, toDate: 4, segments: [{ key: "a", value: 5 }, { key: "b", value: 2 }, { key: "", value: 4 }] },
  ])
  const skills = usageToolChart(rows.slice(0, 2), [day("2026-04-02", { b: 2 }, 1)], "skill")
  assert.deepEqual(skills.days, [{ date: "2026-04-02", total: 9, toDate: 1, segments: [{ key: "a", value: 9 }] }])
  assert.equal(skills.hasOther, false)
})

test("axis maximums are round and split into four whole steps", () => {
  assert.deepEqual([0, 3, 4, 5, 11, 37, 80, 444, 1200].map(niceAxisMax), [4, 4, 4, 8, 12, 40, 80, 600, 1200])
})

test("a row named other or constructor keeps its own series, apart from the combined Other", () => {
  const rows = ["other", "constructor", "c", "d", "e", "f", "g"].map(id => row(id))
  const day = { date: "2026-04-02", mcpCalls: {}, skillLoads: { other: 2, g: 1 }, mcpsToDate: 0, skillsToDate: 2 }
  const chart = usageToolChart(rows, [day], "skill")
  assert.deepEqual(chart.days[0].segments, [{ key: "other", value: 2 }, { key: "", value: 1 }])
  assert.equal(chart.days[0].total, 3)
  assert.equal(new Set(chart.days[0].segments.map(segment => segment.key)).size, 2)
})
