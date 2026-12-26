import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { mcpOperation, safeManagementErrorDetail, skillOperation } from "@moyai/shared"
import { readSkillZip } from "@moyai/shared/skill-archive"
import { isNetworkError, NetworkHttpError, retryNetworkRead } from "./network-errors.js"

const catalog = z.object({ skills: z.array(z.string()), mcp: z.array(z.string()).default([]) })
const rpc = z.object({ method: z.string(), params: z.object({ name: z.string().optional() }).passthrough().optional() })
const relayError = z.object({ detail: z.unknown().optional() })

type Save = (name: string, bytes: Buffer) => Promise<string>
type Send = <T>(body: object, read: (response: Response) => Promise<T>, safe: boolean) => Promise<T>
const safeSkillReads = new Set([
  "list", "get", "download", "versions", "version", "download_version",
  "submissions", "submission", "download_submission",
  "submission_scan", "downloads", "export_downloads", "schedule",
])

class ManagementHttpError extends NetworkHttpError {
  constructor(status: number, readonly detail?: string) {
    super(status)
  }
}

function message(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError }
}

async function execute(send: Send, body: object, save: Save, safe = false) {
  try {
    const result = await send(body, async response => {
      const type = response.headers.get("content-type")?.split(";")[0]
      if (type === "application/zip" || type === "text/csv") {
        return { name: type === "text/csv" ? "downloads.csv" : "skill.zip", bytes: await readSkillZip(response) }
      }
      return JSON.stringify(await response.json())
    }, safe)
    if (typeof result === "string") return message(result)
    const path = await save(result.name, result.bytes)
    return message("Downloaded to " + path + " for this turn.")
  } catch (error) {
    if (error instanceof ManagementHttpError) {
      const { status, detail } = error
      if (detail) return message(`HTTP ${status}: ${detail}`, true)
      const reason = status === 409 ? "Reload the latest revision before editing or reviewing."
        : status === 403 ? "Check your gateway permissions."
        : status === 401 ? "Sign in with SSO again."
        : status === 400 || status === 422 ? "Check the supplied fields or archive."
        : "Check the current gateway state before retrying."
      return message("Gateway returned HTTP " + status + ". " + reason, true)
    }
    if (isNetworkError(error)) {
      return message("Could not verify the outcome due to a network error. Check gateway state before retrying.", true)
    }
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
  const send: Send = (request, read, safe) => {
    const discovery = !("operation" in request)
    const active = AbortSignal.any([signal, AbortSignal.timeout(discovery ? 7500 : 50_000)])
    const attempt = async () => {
      const response = await fetch(endpoint, {
        method: "POST", redirect: "error", body: JSON.stringify(request),
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        signal: active,
      })
      if (response.ok) return read(response)
      if (discovery) {
        await response.body?.cancel().catch(() => undefined)
        throw new ManagementHttpError(response.status)
      }
      const parsed = relayError.safeParse(await response.json().catch(() => undefined))
      throw new ManagementHttpError(response.status, parsed.success ? safeManagementErrorDetail(parsed.data.detail) : undefined)
    }
    return safe ? retryNetworkRead(active, attempt) : attempt()
  }
  try {
    const allowed = await send({ group: "discover" }, async response => catalog.parse(await response.json()), true)
    const mcp = mcpOperation.options.filter(option => allowed.mcp.includes(option.shape.action.value))
    if (mcp.length) {
      const operation: z.ZodType<{ action: string }> = z.discriminatedUnion("action", [mcp[0], ...mcp.slice(1)])
      server.registerTool("manage_mcp", {
        description: "Manage gateway MCP servers as the signed-in user. List first to avoid duplicates. A source repo is not a running MCP server. Ask for the deployed HTTP or SSE endpoint when it is missing. Request submits a server for review. Use request_connector_auth in Slack or connect for browser setup. Never ask for secrets in chat. Check tools after creation or approval before reporting a connector ready. Never grant shared access unless requested.",
        inputSchema: { operation },
      }, ({ operation }) => execute(send, { group: "mcp", operation }, save))
    }
    const skills = skillOperation.options.filter(option => allowed.skills.includes(option.shape.action.value))
    if (skills.length) {
      const operation: z.ZodType<{ action: string }> = z.discriminatedUnion("action", [skills[0], ...skills.slice(1)])
      server.registerTool("manage_skills", {
        description: "Manage LiteLLM Skills Hub as the signed-in user. To save a skill, upload a complete SKILL.md with supporting files or import from a repository directly without a draft scan. Check for pending review before reporting success. Use the latest revision for edits and reviews. Publish makes a skill public.",
        inputSchema: { operation },
      }, ({ operation }) => execute(send, { group: "skills", operation }, save, safeSkillReads.has(operation.action)))
    }
  } catch {
    // Permission discovery is optional. Never infer access from a previous turn.
  }
}
