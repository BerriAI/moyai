import assert from "node:assert/strict"
import Fastify from "fastify"
import { it } from "node:test"
import { mcpActions, mcpOperation, safeManagementErrorDetail } from "@moyai/shared"
import { manageGateway } from "./management.js"
import { mcpRequest, mcpResult } from "./mcp-management.js"

it("distinguishes team submissions, direct creation and read-only access", () => {
  const member = mcpActions("member", true, false)
  assert.ok(member.includes("request") && !member.includes("create"))
  assert.ok(!mcpActions("member", false, false).includes("request"))
  const admin = mcpActions("admin", false, false)
  assert.ok(admin.includes("create") && !admin.includes("request"))
  const viewer = mcpActions("viewer", true, true)
  assert.ok(viewer.includes("submissions") && viewer.includes("sessions"))
  assert.ok(!viewer.includes("approve") && !viewer.includes("delete") && !viewer.includes("request"))
  assert.ok(!mcpActions("viewer", true, false).includes("submissions"))

  const server = { server_name: "calendar", url: "https://example.org/mcp", auth_type: "oauth2" as const }
  const submit = mcpRequest({ action: "request", server })
  assert.equal(submit.path, "/v1/mcp/server/register")
  assert.equal(submit.method, "POST")
  assert.deepEqual(JSON.parse(String(submit.body)), {
    ...server, transport: "http", oauth2_flow: "authorization_code", is_byok: false,
  })
  const create = mcpRequest({ action: "create", server })
  assert.equal(create.path, "/v1/mcp/server")
  assert.equal(create.body, submit.body)
  const changes = mcpOperation.parse({ action: "update", server_id: "calendar", changes: { description: "" } })
  assert.ok(changes.action === "update")
  const clear = mcpRequest(changes)
  assert.deepEqual(JSON.parse(String(clear.body)), { server_id: "calendar", description: "" })
  const edit = mcpRequest({ action: "update", server_id: "calendar", changes: { allowed_tools: ["read"] } })
  assert.deepEqual(JSON.parse(String(edit.body)), { server_id: "calendar", allowed_tools: ["read"] })
  assert.equal(mcpRequest({ action: "disconnect", server_id: "docs", kind: "oauth2" }).path, "/v1/mcp/server/docs/oauth-user-credential")
})

it("never forwards approval fields, secret material, executable commands or URL overrides", () => {
  const server = { server_name: "calendar", url: "https://example.org/mcp" }
  for (const change of [
    { allow_all_keys: true }, { credentials: {} }, { transport: "stdio" }, { command: "example" },
    { approval_status: "active" }, { submitted_by: "other" }, { url: "https://example.org/?query=example" },
  ]) assert.equal(mcpOperation.safeParse({ action: "request", server: { ...server, ...change } }).success, false)
  for (const action of ["create", "request"]) {
    assert.equal(mcpOperation.safeParse({ action, server: { ...server, url: "https://github.com/blender/blender" } }).success, false)
  }
  for (const server_id of ["..", "a,b", "%2e", "a/../b", "a?b"]) {
    assert.equal(mcpOperation.safeParse({ action: "get", server_id }).success, false)
  }
  const input = { items: [{ server_id: "docs", credentials: { name: "hidden" }, env: {}, command: "example",
    args: [], url: "https://example.org/mcp", static_headers: {}, has_user_credential: true }] }
  assert.deepEqual(JSON.parse(JSON.stringify(input, mcpResult)), { items: [{ server_id: "docs", has_user_credential: true }] })
})

it("explains a rejected connector without exposing the one that already has its name", async t => {
  const app = Fastify()
  t.after(() => app.close())
  let role = "internal_user"
  let rejection: { status: number; detail: unknown }
  app.post("/management", (request, reply) => manageGateway(request.body, async path =>
    path === "/user/info?admin_mcp=true"
      ? Response.json({ user_info: { user_role: role, user_id: "alice" } })
      : Response.json({ detail: rejection.detail }, { status: rejection.status }),
  reply, async () => true, { enabled: true, team: true, personalKey: false, tools: async () => [] }))
  const reject = async (detail: unknown, { action = "request", status = 400, server = {} } = {}) => {
    rejection = { status, detail }
    const response = await app.inject({ method: "POST", url: "/management", payload: {
      group: "mcp", operation: { action, server: { server_name: "pylon", url: "https://example.org/mcp", ...server } },
    } })
    assert.equal(response.statusCode, status)
    assert.doesNotMatch(response.body, /hidden-server/)
    return response.json().detail
  }
  // LiteLLM's mcp_identifier_conflict_message. It fills in a missing alias, so the field is usually alias.
  const duplicate = (field: string, value: string) => ({ error: `An MCP server with ${field} '${value}' already exists `
    + "(server_id=hidden-server). MCP server names and aliases must be unique, case-insensitive." })
  const ask = (name: string) => `A connector named “${name}” already exists on the gateway. If it isn’t in your list, ask a gateway admin for access to “${name}”.`

  assert.equal(await reject(duplicate("alias", "pylon")), ask("pylon"))
  assert.equal(await reject(duplicate("server_name", "pylon"), { server: { alias: "support" } }), ask("pylon"))
  assert.equal(await reject(duplicate("alias", "support"), { server: { alias: "support" } }), ask("support"))

  // manage_mcp filters the reason again, so a name that filter refuses must not cost the explanation.
  const long = "customer_support_ticket_search"
  const unnamed = await reject(duplicate("alias", long), { server: { server_name: long } })
  assert.equal(unnamed, "A connector with that name already exists on the gateway. If it isn’t in your list, ask a gateway admin for access to it by name.")
  for (const reason of [unnamed, ask("pylon")]) assert.equal(safeManagementErrorDetail(reason), reason)

  const team = "Registration requires an API key associated with a team. Use a team-scoped key."
  assert.equal(await reject({ error: team }), team)
  assert.equal(await reject(team), team)
  assert.equal(await reject({ error: "Rejected client_secret=hidden-server" }), undefined)
  assert.equal(await reject({ error: { message: team } }), undefined)
  assert.equal(await reject({ error: "Error registering mcp server" }, { status: 500 }), undefined, "keep upstream exceptions private")

  role = "proxy_admin"
  assert.equal(await reject(duplicate("alias", "pylon"), { action: "create" }), "A connector named “pylon” already exists on the gateway.")
})
