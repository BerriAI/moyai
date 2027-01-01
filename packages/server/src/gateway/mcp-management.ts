import { safeManagementErrorDetail, type McpOperation } from "@moyai/shared"
import { jsonRequest, query, type ManagementRequest } from "./management-request.js"

const root = "/v1/mcp"
const servers = root + "/server"
const sets = root + "/toolset"

// Authentication happens in the browser. Never accept secrets, caller headers,
// executable commands, approval metadata or a user id from the model.
function authentication(type?: string) {
  if (!type) return {}
  if (type === "oauth2") return { oauth2_flow: "authorization_code", is_byok: false }
  return { is_byok: type !== "none" }
}

export function mcpRequest(input: Exclude<McpOperation, { action: "tools" }>): ManagementRequest {
  const server = "server_id" in input ? servers + "/" + input.server_id : servers
  const get = (path: string) => ({ path, method: "GET" })
  const remove = (path: string) => ({ path, method: "DELETE" })
  switch (input.action) {
    case "list": return get(servers)
    case "get":
    case "connect": return get(server)
    case "discover": return get(root + "/discover" + query({ query: input.query, category: input.category }))
    case "openapi_registry": return get(root + "/openapi-registry")
    case "health": return get(servers + "/health" + query({ server_ids: input.server_id }))
    case "access_groups": return get(root + "/access_groups")
    case "connections": return get(root + "/user-credentials")
    case "server_connections": return get(server + "/user-credentials")
    case "oauth_status": return get(server + "/oauth-user-credential/status")
    case "user_fields": return get(server + "/user-env-vars")
    case "clear_user_fields": return remove(server + "/user-env-vars")
    case "disconnect": return remove(server + (input.kind === "oauth2" ? "/oauth-user-credential" : "/user-credential"))
    case "create":
    case "request": return jsonRequest(input.action === "request" ? servers + "/register" : servers, "POST", {
      transport: "http", ...input.server, ...authentication(input.server.auth_type),
    })
    case "update": return jsonRequest(servers, "PUT", {
      server_id: input.server_id, ...input.changes, ...authentication(input.changes.auth_type),
    })
    case "delete": return remove(server)
    case "import": return jsonRequest(servers + "/import", "POST", { mcp_servers: input.servers })
    case "submissions": return get(servers + "/submissions")
    case "approve": return jsonRequest(server + "/approve", "PUT", {})
    case "reject": return jsonRequest(server + "/reject", "PUT", { review_notes: input.review_notes })
    case "pin": return jsonRequest(server + "/pin", "POST", {})
    case "unpin": return remove(server + "/pin")
    case "make_public": return jsonRequest(root + "/make_public", "POST", { mcp_server_ids: input.mcp_server_ids })
    case "toolsets": return get(sets)
    case "toolset": return get(sets + "/" + input.toolset_id)
    case "create_toolset":
    case "update_toolset": {
      const { action, ...payload } = input
      return jsonRequest(sets, action === "create_toolset" ? "POST" : "PUT", payload)
    }
    case "delete_toolset": return remove(sets + "/" + input.toolset_id)
    case "sessions": return get(root + "/sessions")
    case "terminate_session": return remove(root + "/sessions" + query({ session_id_prefix: input.session_id_prefix }))
  }
}

// The gateway's own text names the existing server's id, and it may be hidden
// from this caller. Repeat only the name they submitted, when it is safe to show.
export function duplicateConnector(input: McpOperation, reason: unknown) {
  if ((input.action !== "create" && input.action !== "request") || typeof reason !== "string") return
  const field = /^An MCP server with (alias|server_name) '.*' already exists/.exec(reason)?.[1]
  if (!field) return
  const name = (field === "alias" && input.server.alias) || input.server.server_name
  const explain = (named: string, access: string) => `A connector ${named} already exists on the gateway.`
    + (input.action === "request" ? ` If it isn’t in your list, ask a gateway admin for access to ${access}.` : "")
  return safeManagementErrorDetail(explain(`named “${name}”`, `“${name}”`)) ?? explain("with that name", "it by name")
}

// Admin views may contain upstream secrets even when the user has permission
// to see them. Return only the fields needed to identify and manage objects.
const fields = new Set([
  "server_id", "server_name", "host", "alias", "name", "description", "transport", "auth_type", "oauth2_flow", "is_byok",
  "approval_status", "submitted_by", "submitted_at", "review_notes", "allow_all_keys", "available_on_public_internet",
  "allowed_tools", "mcp_access_groups", "access_groups", "rpm", "timeout", "max_concurrent_requests",
  "server_ids", "toolset_id", "toolset_name", "tools", "tool_name", "toolsets", "has_credential", "has_user_credential",
  "connected_at", "is_expired", "expires_at", "credential_type", "is_set", "variables", "fields", "required", "missing_count",
  "imported", "skipped", "errors", "category", "categories", "servers", "apis", "status", "total", "items",
  "pending_review", "active", "rejected", "data", "updated_at", "created_at", "message",
  "sessions", "session_id_prefix", "total_sessions", "terminated_sessions", "client_name", "user_id", "team_id",
  "idle_seconds", "in_flight_requests",
])

export function mcpResult(key: string, value: unknown) {
  if (key && !fields.has(key) && !/^\d+$/.test(key)) return
  if (typeof value === "string" && /https?:\/\/\S*(?:\?|@)/i.test(value)) return "[private link omitted]"
  return value
}
