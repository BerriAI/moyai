import assert from "node:assert/strict"
import test from "node:test"
import { mcpOperation } from "./mcp-management.js"
import { annotateInstalled, catalogInstallServer, connectorKey, mergeConnectorCatalog, parseCatalogEntries } from "./connectors.js"

test("parses catalog shapes, drops unsafe URLs and duplicate names", () => {
  const rows = [
    { name: "GitHub", description: "Repos", category: "Developer tools", icon: "GitHub", url: "https://mcp.example/github", transport: "http",
      auth_type: "oauth2", tools: ["search", { name: "create_issue" }, 4] },
    { server_name: "Leaky", url: "https://user:pass@mcp.example/x" },
    { name: "Tokenized", url: "https://mcp.example/x?token=abc" },
    { name: "github", description: "duplicate" },
    { description: "no name" },
    "junk",
  ]
  const expected = [
    { name: "GitHub", description: "Repos", category: "Developer tools", icon: "github", url: "https://mcp.example/github", transport: "http",
      authType: "oauth2", tools: ["search", "create_issue"] },
    { name: "Leaky", urlRejected: true }, { name: "Tokenized", urlRejected: true },
  ]
  assert.deepEqual(parseCatalogEntries(rows), expected)
  assert.deepEqual(parseCatalogEntries({ servers: rows }), expected)
  assert.deepEqual(parseCatalogEntries({ data: rows }), expected)
})

test("reads which connectors need an admin's OAuth client", () => {
  const oauth_client = { vendor: "google", vendor_name: "Google", setup_url: "https://vendor.example/setup?tab=oauth#clients", scopes: ["mail.read", 4] }
  const rows = [{ name: "gmail", oauth_client }, { name: "linear" }]
  const oauthClient = { vendor: "Google", setupUrl: "https://vendor.example/setup?tab=oauth#clients", scopes: ["mail.read"] }
  assert.deepEqual(parseCatalogEntries({ servers: rows, oauth_callback_url: "https://gateway.example/callback" }),
    [{ name: "gmail", oauthClient: { ...oauthClient, redirectUri: "https://gateway.example/callback" } }, { name: "linear" }])
  // Members don't get the callback, and neither address may be a script link.
  assert.deepEqual(parseCatalogEntries({ servers: rows }), [{ name: "gmail", oauthClient }, { name: "linear" }])
  assert.deepEqual(parseCatalogEntries({ servers: [{ name: "x", oauth_client: { vendor: "x", setup_url: "javascript:alert(1)" } }], oauth_callback_url: "javascript:alert(1)" }),
    [{ name: "x", oauthClient: { vendor: "x", scopes: [] } }])
})

test("a response that isn't a catalog reads as no catalog, an empty one as empty", () => {
  assert.equal(parseCatalogEntries({ detail: "Not found" }), undefined)
  assert.equal(parseCatalogEntries("nope"), undefined)
  assert.equal(parseCatalogEntries(null), undefined)
  assert.deepEqual(parseCatalogEntries([]), [])
  assert.equal(parseCatalogEntries({ servers: [{ message: "unavailable" }] }), undefined)
})

test("merging joins by name and carries this user's connection state", () => {
  const catalog = [
    { name: "GitHub" }, { name: "Google Drive" }, { name: "Linear" }, { name: "Sentry", installed: true },
  ]
  const installed = [
    { id: "srv-1", name: "github", userConnection: "connected" as const, authStatus: "connected" as const },
    { id: "srv-2", name: "google_drive", userConnection: "needed" as const },
    { id: "internal", name: "Internal Wiki" },
  ]
  assert.deepEqual(mergeConnectorCatalog(catalog, installed), [
    { name: "GitHub", installed: true, serverId: "srv-1", userConnection: "connected", authStatus: "connected" },
    { name: "Google Drive", installed: true, serverId: "srv-2", userConnection: "needed" },
    { name: "Linear", installed: false },
    // Flagged by the gateway but not listed for this user: installed, no server to connect.
    { name: "Sentry", installed: true },
  ])
})

test("a server matches its catalog entry by id when the name differs", () => {
  const [entry] = mergeConnectorCatalog([{ name: "Linear" }], [{ id: "linear", name: "Project tracker" }])
  assert.equal(entry!.serverId, "linear")
})

test("installed servers pick up category and icon without overriding their own", () => {
  const catalog = [{ name: "GitHub", category: "Developer tools", icon: "github" }, { name: "Linear", category: "Project management", icon: "linear" }]
  assert.deepEqual(annotateInstalled([
    { id: "1", name: "GitHub" }, { id: "2", name: "Linear", category: "Custom" }, { id: "3", name: "Other" },
  ], catalog), [
    { id: "1", name: "GitHub", category: "Developer tools", icon: "github" },
    { id: "2", name: "Linear", category: "Custom", icon: "linear" },
    { id: "3", name: "Other" },
  ])
})

test("catalog entries install through the same validated operation, with nothing typed", () => {
  const server = catalogInstallServer({ name: "Google Drive", url: "https://mcp.example/drive", authType: "oauth", description: "Files" })
  assert.deepEqual(server, { server_name: "Google_Drive", url: "https://mcp.example/drive", transport: "http", description: "Files", auth_type: "oauth2" })
  for (const action of ["create", "request"]) assert.ok(mcpOperation.safeParse({ action, server }).success, action)
  assert.equal(catalogInstallServer({ name: "No endpoint" }), undefined)
  assert.equal(catalogInstallServer({ name: "S", url: "https://mcp.example/s", transport: "sse" })?.transport, "sse")
})

test("connector keys ignore case and separators", () => {
  assert.equal(connectorKey("Google Drive"), connectorKey("google-drive"))
})

test("install payload is withheld when it can't be installed as published", () => {
  assert.equal(catalogInstallServer({ name: "Repo", url: "https://github.com/acme/mcp" }), undefined)
  assert.equal(catalogInstallServer({ name: "Odd", url: "https://mcp.example/odd", authType: "mtls" }), undefined)
  assert.equal(catalogInstallServer({ name: "Old", url: "https://mcp.example/old", authType: "oauth" })?.auth_type, "oauth2")
})

test("keeps the display title apart from the registry slug", () => {
  const [entry] = parseCatalogEntries([{ name: "parallel_search", title: "Parallel Search", url: "https://mcp.example/p" }])!
  assert.equal(entry.name, "parallel_search")
  assert.equal(entry.title, "Parallel Search")
  assert.equal(catalogInstallServer(entry)?.server_name, "parallel_search")
})

test("flags a published endpoint that was rejected, and secrets without an auth method", () => {
  const entries = parseCatalogEntries([
    { name: "Tokenized", url: "https://mcp.example/x?token=abc" },
    { name: "Secretive", url: "https://mcp.example/s", env_vars: [{ name: "API_KEY" }] },
    { name: "Declared", url: "https://mcp.example/d", env_vars: ["API_KEY"], auth_type: "api_key" },
    { name: "Empty", url: "https://mcp.example/e", env_vars: [] },
  ])!
  assert.equal(entries[0].urlRejected, true)
  assert.equal(entries[1].needsCredentials, true)
  assert.equal(catalogInstallServer(entries[1]), undefined)
  assert.equal(entries[2].needsCredentials, undefined)
  assert.equal(catalogInstallServer(entries[2])?.auth_type, "api_key")
  assert.ok(catalogInstallServer(entries[3]))
})
