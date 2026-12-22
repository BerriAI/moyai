import assert from "node:assert/strict"
import test from "node:test"
import type { CatalogConnector } from "@moyai/shared"
import { actionLabel, catalogCategories, connectorCardState, connectorTitle, filterCatalog } from "../src/connectorCatalog"
import { brandIcon } from "../src/connectorIcons"

const url = "https://mcp.example/x"
const admin = ["create", "request", "disconnect"]
const member = ["request", "disconnect"]
const state = (connector: Partial<CatalogConnector>, actions?: string[]) =>
  connectorCardState({ name: "X", installed: false, ...connector }, actions)

test("admins add, members request, others are told to ask", () => {
  assert.deepEqual(state({ url }, admin), { installed: false, action: { kind: "add" } })
  assert.deepEqual(state({ url }, member), { installed: false, action: { kind: "request" } })
  assert.equal(state({ url }, undefined).action.kind, "none")
  assert.equal(state({ url }, ["list"]).action.kind, "none")
})

test("an entry without an endpoint can't be added or requested", () => {
  for (const actions of [admin, member]) assert.equal(state({}, actions).action.kind, "none")
})

test("no Add or Request when the install would be rejected or lose its auth", () => {
  for (const actions of [admin, member]) {
    assert.equal(state({ url: "https://github.com/acme/mcp" }, actions).action.kind, "none")
    assert.equal(state({ url, authType: "mtls" }, actions).action.kind, "none")
  }
  assert.equal(state({ url, authType: "oauth" }, admin).action.kind, "add")
  const blocked = state({ url, authType: "mtls" }, admin).action
  assert.match(blocked.kind === "none" ? blocked.note ?? "" : "", /can't be added automatically/)
  const missing = state({}, admin).action
  assert.match(missing.kind === "none" ? missing.note ?? "" : "", /didn't share an endpoint/)
})

test("installed connectors show per-user Connect or Connected, never Add", () => {
  assert.deepEqual(state({ installed: true, userConnection: "needed" }, admin), { installed: true, action: { kind: "connect" } })
  assert.deepEqual(state({ installed: true, userConnection: "connected" }, member), { installed: true, action: { kind: "connected" } })
  assert.equal(state({ installed: true }, admin).action.kind, "none")
})

test("action labels", () => {
  assert.deepEqual((["add", "request", "connect", "connected", "none"] as const).map(kind => actionLabel({ kind })),
    ["Add", "Request", "Connect", "Connected", undefined])
})

const catalog: CatalogConnector[] = [
  { name: "GitHub", category: "Developer tools", description: "Repos and PRs", installed: true },
  { name: "GitLab", category: "Developer tools", installed: false },
  { name: "Linear", category: "Project management", description: "Issues", installed: false },
  { name: "Notion", category: "Project management", installed: false },
  { name: "Weather", installed: false },
]

test("catalog search and category chips only cover connectors still to install", () => {
  assert.deepEqual(filterCatalog(catalog, "", undefined).map(entry => entry.name), ["GitLab", "Linear", "Notion", "Weather"])
  assert.deepEqual(filterCatalog(catalog, "  ISSUES ").map(entry => entry.name), ["Linear"])
  assert.deepEqual(filterCatalog(catalog, "", "Project management").map(entry => entry.name), ["Linear", "Notion"])
  assert.deepEqual(filterCatalog(catalog, "git", "Developer tools").map(entry => entry.name), ["GitLab"])
  assert.deepEqual(filterCatalog(catalog, "", "Other").map(entry => entry.name), ["Weather"])
  assert.deepEqual(filterCatalog(catalog, "nothing"), [])
})

test("category chips count uninstalled entries, largest first, uncategorized last by count then name", () => {
  assert.deepEqual(catalogCategories(catalog), [
    { name: "Project management", count: 2 }, { name: "Developer tools", count: 1 }, { name: "Other", count: 1 },
  ])
})

test("bundled brand icons resolve by slug and fall back for unknown brands", () => {
  assert.equal(brandIcon("GitHub")?.slug, "github")
  assert.equal(brandIcon(undefined, "Google Drive")?.slug, "googledrive")
  assert.equal(brandIcon("not-a-brand-xyz"), undefined)
})

test("explains a rejected endpoint and withholds install for secrets with no auth method", () => {
  const rejected = state({ urlRejected: true }, admin)
  assert.equal(rejected.action.kind, "none")
  assert.match((rejected.action as { note?: string }).note ?? "", /plain HTTPS/)
  assert.equal(state({ url, needsCredentials: true }, admin).action.kind, "none")
  assert.equal(state({ url, needsCredentials: true, authType: "api_key" }, admin).action.kind, "add")
})

test("search matches the display title and the card shows it", () => {
  const catalog = [{ name: "parallel_search", title: "Parallel Search", installed: false }] as CatalogConnector[]
  assert.equal(filterCatalog(catalog, "parallel search").length, 1)
  assert.equal(connectorTitle(catalog[0]), "Parallel Search")
  assert.equal(connectorTitle({ name: "linear" }), "linear")
})
