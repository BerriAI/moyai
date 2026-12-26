import { z } from "zod"
import { httpsUrl, operation, resourceId, type GatewayRole } from "./management.js"
import { partialUpdate } from "./partial.js"

// Source links are useful metadata, but saving one as a transport URL can
// create an active gateway record even when no MCP server is listening.
const endpoint = httpsUrl.refine(value => {
  const url = URL.parse(value)
  if (!url) return false
  const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "")
  return !["github.com", "gitlab.com", "bitbucket.org"].includes(host) && !/\.git\/?$/i.test(url.pathname)
}, "Supply the deployed MCP endpoint, not a source repository.")
const server = { server_id: resourceId }
const toolset = { toolset_id: resourceId }
const members = z.array(z.object({ ...server, tool_name: z.string().min(1) }).strict())
const text = z.string().min(1)
const transport = z.enum(["http", "sse"])
const remote = {
  server_name: text,
  url: endpoint,
  transport: transport.optional().describe("Defaults to streamable HTTP."),
  alias: text.optional(),
  description: text.optional(),
  instructions: text.optional(),
  auth_type: z.enum(["none", "oauth2", "api_key", "bearer_token", "basic"]).optional()
    .describe("OAuth uses individual browser sign-in. Key-based methods require each user to supply their key in the dashboard."),
  source_url: httpsUrl.optional(),
  allowed_tools: z.array(text).optional(),
  tool_name_to_display_name: z.record(z.string(), text).optional(),
  tool_name_to_description: z.record(z.string(), text).optional(),
}
const settings = {
  mcp_access_groups: z.array(text).optional(),
  allow_all_keys: z.boolean().optional().describe("Grants all keys access. Only set if explicitly requested."),
  available_on_public_internet: z.boolean().optional(),
  rpm: z.number().int().nonnegative().nullable().optional(),
  timeout: z.number().positive().optional(),
  max_concurrent_requests: z.number().int().positive().optional(),
  byok_api_key_help_url: httpsUrl.optional(),
  byok_description: z.array(text).optional(),
  issuer: httpsUrl.optional(),
  authorization_url: httpsUrl.optional(),
  token_url: httpsUrl.optional(),
  registration_url: httpsUrl.optional(),
}
const read = [
  operation("list", {}),
  operation("get", server),
  operation("tools", server),
  operation("health", { server_id: resourceId.optional() }),
  operation("access_groups", {}),
  operation("connections", {}),
  operation("oauth_status", server),
  operation("connect", server),
  operation("user_fields", server),
  operation("toolsets", {}),
  operation("toolset", toolset),
] as const
const personal = [
  operation("disconnect", { ...server, kind: z.enum(["oauth2", "byok"]) }),
  operation("clear_user_fields", server),
] as const
const submit = operation("request", { server: z.object(remote).strict() })
const review = [
  operation("discover", { query: text.optional(), category: text.optional() }),
  operation("openapi_registry", {}),
  operation("submissions", {}),
  operation("sessions", {}),
  operation("server_connections", server),
] as const
const admin = [
  operation("create", { server: z.object({ ...remote, ...settings }).strict() }),
  operation("update", { ...server, changes: partialUpdate(z.object({ ...remote, ...settings, description: z.string() })).strict() }),
  operation("delete", server),
  operation("import", {
    servers: z.array(z.object({
      name: text, type: transport, url: endpoint, description: text.optional(),
    }).strict()).min(1),
  }),
  operation("approve", server),
  operation("reject", { ...server, review_notes: text.optional() }),
  operation("pin", server),
  operation("unpin", server),
  operation("make_public", { mcp_server_ids: z.array(resourceId).min(1) }),
  operation("create_toolset", { toolset_name: text, description: text.optional(), tools: members }),
  operation("update_toolset", { ...toolset, toolset_name: text.optional(), description: text.optional(), tools: members.optional() }),
  operation("delete_toolset", toolset),
  operation("terminate_session", { session_id_prefix: z.string().min(8) }),
] as const

export const mcpOperation = z.discriminatedUnion("action", [...read, ...personal, submit, ...review, ...admin])
export type McpOperation = z.infer<typeof mcpOperation>

export function mcpActions(role: GatewayRole, team: boolean, adminViewer: boolean) {
  const actions = role === "admin" ? [...read, ...personal, ...review, ...admin]
    : role === "member" ? [...read, ...personal, ...(team ? [submit] : [])]
    : adminViewer ? [...read, ...review] : read
  return actions.map(entry => entry.shape.action.value)
}
