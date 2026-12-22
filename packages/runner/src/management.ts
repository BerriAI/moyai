import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { mcpOperation, safeManagementErrorDetail, skillOperation } from "@moyai/shared"
import { readSkillZip } from "@moyai/shared/skill-archive"

const catalog = z.object({ skills: z.array(z.string()), mcp: z.array(z.string()).default([]) })
const rpc = z.object({ method: z.string(), params: z.object({ name: z.string().optional() }).passthrough().optional() })
const relayError = z.object({ detail: z.unknown() })

type Save = (name: string, bytes: Buffer) => Promise<string>

function message(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError }
}

async function execute(send: (body: object) => Promise<Response>, body: object, save: Save) {
  try {
    const response = await send(body)
    if (!response.ok) {
      const parsed = relayError.safeParse(await response.json().catch(() => undefined))
      const detail = parsed.success ? safeManagementErrorDetail(parsed.data.detail) : undefined
      if (detail) return message(`HTTP ${response.status}: ${detail}`, true)
      const reason = response.status === 409 ? "Reload the latest revision before editing or reviewing."
        : response.status === 403 ? "Check your gateway permissions."
        : response.status === 401 ? "Sign in with SSO again."
        : response.status === 400 || response.status === 422 ? "Check the supplied fields or archive."
        : "Check the current gateway state before retrying."
      return message("Gateway returned HTTP " + response.status + ". " + reason, true)
    }
    const type = response.headers.get("content-type")?.split(";")[0]
    if (type === "application/zip" || type === "text/csv") {
      const path = await save(type === "text/csv" ? "downloads.csv" : "skill.zip", await readSkillZip(response))
      return message("Downloaded to " + path + " for this turn.")
    }
    return message(JSON.stringify(await response.json()))
  } catch {
    return message("Could not verify the outcome. Check gateway state before retrying.", true)
  }
}

// The stateless transport creates a fresh server per RPC. A failed lookup
// omits management without interfering with search, loading or initialization.
export async function addManagement(server: McpServer, body: unknown, endpoint: string, token: string, signal: AbortSignal, save: Save) {
  const parsed = rpc.safeParse(body)
  if (!parsed.success) return
  const { method, params } = parsed.data
  if (method !== "tools/list" && !(method === "tools/call" && (params?.name === "manage_skills" || params?.name === "manage_mcp"))) return
  const send = (request: object) => fetch(endpoint, {
    method: "POST", redirect: "error", body: JSON.stringify(request),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout("operation" in request ? 50_000 : 7500)]),
  })
  try {
    const response = await send({ group: "discover" })
    if (!response.ok) return void await response.body?.cancel()
    const allowed = catalog.parse(await response.json())
    const mcp = mcpOperation.options.filter(option => allowed.mcp.includes(option.shape.action.value))
    if (mcp.length) {
      const operation: z.ZodTypeAny = z.discriminatedUnion("action", [mcp[0], ...mcp.slice(1)])
      server.registerTool("manage_mcp", {
        description: "Manage gateway MCP servers as the signed-in user. List first to avoid duplicates. A source repo is not a running MCP server. Ask for the deployed HTTP or SSE endpoint when it is missing. Request submits a server for review. Use request_connector_auth in Slack or connect for browser setup. Never ask for secrets in chat. Check tools after creation or approval before reporting a connector ready. Never grant shared access unless requested.",
        inputSchema: { operation },
      }, ({ operation }) => execute(send, { group: "mcp", operation }, save))
    }
    const skills = skillOperation.options.filter(option => allowed.skills.includes(option.shape.action.value))
    if (skills.length) {
      const operation: z.ZodTypeAny = z.discriminatedUnion("action", [skills[0], ...skills.slice(1)])
      server.registerTool("manage_skills", {
        description: "Manage LiteLLM Skills Hub as the signed-in user. To save a skill, upload a complete SKILL.md with supporting files or import from a repository directly without a draft scan. Check for pending review before reporting success. Use the latest revision for edits and reviews. Publish makes a skill public.",
        inputSchema: { operation },
      }, ({ operation }) => execute(send, { group: "skills", operation }, save))
    }
  } catch {
    // Permission discovery is optional. Never infer access from a previous turn.
  }
}
