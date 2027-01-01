import assert from "node:assert/strict"
import { test } from "node:test"
import { filterUsageTools, monogram, usageToolLogo } from "./usageTools.js"

const row = (id: string, name = id, extra: { source?: "gateway" | "builtin"; logoUrl?: string } = {}) =>
  ({ id, name, callsCount: 1, sessionsCount: 1, usersCount: 1, shareOfCalls: 1, ...extra })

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
