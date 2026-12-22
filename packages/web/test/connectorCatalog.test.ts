import assert from "node:assert/strict"
import test from "node:test"
import type { CatalogConnector } from "@moyai/shared"
import type { GatewayMcpServer } from "@moyai/shared"
import {
  actionLabel, authKey, catalogState, connectorCardState, connectorFacets, connectorTitle, effectiveFilter, filterCatalog, filterInstalled, hasFilter,
} from "../src/connectorCatalog"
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
  assert.deepEqual(filterCatalog(catalog, "", { category: "Project management" }).map(entry => entry.name), ["Linear", "Notion"])
  assert.deepEqual(filterCatalog(catalog, "git", { category: "Developer tools" }).map(entry => entry.name), ["GitLab"])
  assert.deepEqual(filterCatalog(catalog, "", { category: "Other" }).map(entry => entry.name), ["Weather"])
  assert.deepEqual(filterCatalog(catalog, "nothing"), [])
})

test("facets count installed servers and uninstalled entries, largest first", () => {
  const servers = [{ id: "1", name: "GitHub", category: "Developer tools", authType: "oauth" }] as GatewayMcpServer[]
  const entries = [...catalog, { name: "Auth", installed: false, authType: "api_key", url }] as CatalogConnector[]
  const { categories, auths } = connectorFacets(servers, entries)
  assert.deepEqual(categories, [
    { name: "Other", count: 2 }, { name: "Project management", count: 2 }, { name: "Developer tools", count: 2 },
  ].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)))
  assert.deepEqual(auths, [{ name: "unspecified", count: 4 }, { name: "api_key", count: 1 }, { name: "oauth2", count: 1 }])
  assert.deepEqual(connectorFacets([], undefined), { categories: [], auths: [] })
})

const typed: CatalogConnector[] = [
  { name: "Add", installed: false, url, authType: "oauth2", category: "A" },
  { name: "Key", installed: false, url, authType: "api_key", category: "B" },
  { name: "Hand", installed: false, authType: "oauth", category: "B" },
  { name: "Done", installed: true, url, authType: "oauth2", category: "A" },
]
const names = (list: { name: string }[]) => list.map(entry => entry.name)

test("catalog state follows what this person can do with an entry", () => {
  assert.equal(catalogState(typed[0], admin), "available")
  assert.equal(catalogState(typed[0], member), "requestable")
  assert.equal(catalogState(typed[2], admin), undefined)
  assert.equal(catalogState(typed[3], admin), "installed")
  assert.equal(catalogState(typed[0], undefined), undefined)
})

test("state filter splits available from requestable and leaves hand-add entries under All", () => {
  assert.deepEqual(names(filterCatalog(typed, "", {}, admin)), ["Add", "Key", "Hand"])
  assert.deepEqual(names(filterCatalog(typed, "", { state: "available" }, admin)), ["Add", "Key"])
  assert.deepEqual(names(filterCatalog(typed, "", { state: "requestable" }, admin)), [])
  assert.deepEqual(names(filterCatalog(typed, "", { state: "requestable" }, member)), ["Add", "Key"])
  assert.deepEqual(names(filterCatalog(typed, "", { state: "installed" }, admin)), [])
})

test("auth filter treats oauth and oauth2 alike and combines with category and search", () => {
  assert.equal(authKey("OAuth"), "oauth2")
  assert.equal(authKey(undefined), "unspecified")
  assert.deepEqual(names(filterCatalog(typed, "", { auth: "oauth2" }, admin)), ["Add", "Hand"])
  assert.deepEqual(names(filterCatalog(typed, "", { auth: "oauth2", category: "B" }, admin)), ["Hand"])
  assert.deepEqual(names(filterCatalog(typed, "key", { auth: "oauth2" }, admin)), [])
})

test("installed servers honor auth, category and state filters", () => {
  const servers = [
    { id: "1", name: "Alpha", authType: "oauth2", category: "A" },
    { id: "2", name: "Beta", authType: "api_key" },
  ] as GatewayMcpServer[]
  const host = () => ""
  assert.deepEqual(names(filterInstalled(servers, "", host)), ["Alpha", "Beta"])
  assert.deepEqual(names(filterInstalled(servers, "", host, { auth: "api_key" })), ["Beta"])
  assert.deepEqual(names(filterInstalled(servers, "", host, { category: "Other" })), ["Beta"])
  assert.deepEqual(names(filterInstalled(servers, "", host, { state: "installed" })), ["Alpha", "Beta"])
  assert.deepEqual(filterInstalled(servers, "", host, { state: "available" }), [])
})

test("a stored category or auth nothing has any more is ignored, and hasFilter sees the rest", () => {
  const facets = connectorFacets([], typed)
  assert.deepEqual(effectiveFilter({ state: "available", auth: "gone", category: "B" }, facets), { state: "available", category: "B" })
  // No catalog or no permission list: Available and Requestable can't match, but Installed still can.
  assert.deepEqual(effectiveFilter({ state: "available" }, facets, false), {})
  assert.deepEqual(effectiveFilter({ state: "installed" }, facets, false), { state: "installed" })
  assert.equal(hasFilter({}), false)
  assert.equal(hasFilter({ auth: "x" }), true)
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
