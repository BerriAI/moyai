import assert from "node:assert/strict"
import { it } from "node:test"
import { mcpActions, mcpOperation } from "@moyai/shared"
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
