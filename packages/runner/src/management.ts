import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { mcpOperation, safeManagementErrorDetail, skillManagementErrorClass, skillOperation, toolErrorContent, toolUnavailableResult } from "@moyai/shared"
import { readSkillZip } from "@moyai/shared/skill-archive"
import { isNetworkError, NetworkHttpError, retryNetworkRead } from "./network-errors.js"

const catalog = z.object({ skills: z.array(z.string()), mcp: z.array(z.string()).default([]) })
const rpc = z.object({ method: z.string(), params: z.object({ name: z.string().optional() }).passthrough().optional() })
const relayError = z.object({ detail: z.unknown() })

type Save = (name: string, bytes: Buffer) => Promise<string>
type Send = <T>(body: object, read: (response: Response) => Promise<T>, safe: boolean) => Promise<T>
const safeSkillReads = new Set([
  "list", "get", "download", "versions", "version", "download_version",
  "submissions", "submission", "download_submission",
  "submission_scan", "downloads", "export_downloads", "schedule",
])

class ManagementHttpError extends NetworkHttpError {
  constructor(status: number, readonly detail?: string, readonly retryAfterSeconds?: number) {
    super(status)
  }
}

function message(text: string) {
  return { content: [{ type: "text" as const, text }], isError: false }
}

function retryAfterSeconds(header: string | null) {
  if (!header) return
  const seconds = /^\d+$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000)
  return seconds > 0 ? seconds : undefined
}

function managementGuidance(status: number, retryAfter?: number) {
  if (status === 429) {
    const wait = retryAfter ? `Retry after ${retryAfter} seconds, not sooner.` : "Wait before retrying."
    return wait + " Calls that share this limit fail until then, so send them one at a time instead of in parallel."
  }
  if (status === 400 || status === 413 || status === 422) return "Check the supplied fields or archive. Do not repeat this call unchanged."
  if (status === 401) return "Sign in with SSO again. Do not retry until then."
  if (status === 403) return "Check your gateway permissions. Do not repeat this call unchanged."
  if (status === 404) return "List to find the correct name or ID. Do not repeat this call unchanged."
  if (status === 409) return "Do not repeat this call unchanged. Reload the current state, then update the existing item or use its latest revision."
  return "Check the current gateway state before retrying."
}

function managementError(error: unknown, discovery = false) {
  if (error instanceof ManagementHttpError) {
    const { status, detail } = error
    const guidance = managementGuidance(status, error.retryAfterSeconds)
    return {
      errorClass: skillManagementErrorClass(status),
      text: detail ? `HTTP ${status}: ${detail}\n${guidance}` : `Gateway returned HTTP ${status}. ${guidance}`,
    }
  }
  const network = isNetworkError(error)
  const failure = discovery ? "Could not check gateway management permissions" : "Could not verify the outcome"
  return {
    errorClass: network ? "skills.management_network_error" : "skills.management_failed",
    text: failure + (network ? " due to a network error." : ".") + " Check gateway state before retrying.",
  }
}

function failure(error: unknown, alternative?: string) {
  const { errorClass, text } = managementError(error, alternative !== undefined)
  return { content: [toolErrorContent(errorClass, alternative ? text + "\n" + alternative : text)], isError: true }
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
    return failure(error)
  }
}

const deniedManagement = {
  manage_mcp: {
    reason: "This account or bot lacks gateway MCP management permissions.",
    alternative: "Use already-connected MCP tools, or ask a gateway admin for management access.",
  },
  manage_skills: {
    reason: "This account or bot lacks Skills Hub management permissions.",
    alternative: "Use search_skills to discover skills or load_skill to read an accessible skill.",
  },
}

// The stateless transport creates a fresh server per RPC. A failed lookup
// omits management without interfering with search, loading or initialization.
export async function addManagement(server: McpServer, body: unknown, endpoint: string, token: string, signal: AbortSignal, save: Save) {
  const parsed = rpc.safeParse(body)
  if (!parsed.success) return
  const { method, params } = parsed.data
  const name = method === "tools/call" && (params?.name === "manage_skills" || params?.name === "manage_mcp") ? params.name : undefined
  if (method !== "tools/list" && !name) return
  const refuse = (name: keyof typeof deniedManagement, handler: () => ReturnType<typeof failure | typeof toolUnavailableResult>) => {
    server.registerTool(name, { inputSchema: { operation: z.unknown().optional() } }, handler)
  }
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
      const parsed = relayError.safeParse(await response.json().catch(() => undefined))
      throw new ManagementHttpError(response.status, parsed.success ? safeManagementErrorDetail(parsed.data.detail) : undefined,
        retryAfterSeconds(response.headers.get("retry-after")))
    }
    return safe ? retryNetworkRead(active, attempt) : attempt()
  }
  let allowed: z.infer<typeof catalog>
  try {
    allowed = await send({ group: "discover" }, async response => catalog.parse(await response.json()), true)
  } catch (error) {
    if (name) refuse(name, () => failure(error, deniedManagement[name].alternative))
    return
  }
  const mcp = mcpOperation.options.filter(option => allowed.mcp.includes(option.shape.action.value))
  if (mcp.length) {
    const operation: z.ZodTypeAny = z.discriminatedUnion("action", [mcp[0], ...mcp.slice(1)])
    server.registerTool("manage_mcp", {
      description: "Manage gateway MCP servers as the signed-in user. List first to avoid duplicates. A source repo is not a running MCP server. Ask for the deployed HTTP or SSE endpoint when it is missing. Request submits a server for review. Use request_connector_auth in Slack or connect for browser setup. Never ask for secrets in chat. Check tools after creation or approval before reporting a connector ready. Never grant shared access unless requested.",
      inputSchema: { operation },
    }, ({ operation }) => execute(send, { group: "mcp", operation }, save))
  } else if (name === "manage_mcp") {
    refuse(name, () => toolUnavailableResult(name, deniedManagement[name]))
  }
  const skills = skillOperation.options.filter(option => allowed.skills.includes(option.shape.action.value))
  if (skills.length) {
    const operation: z.ZodTypeAny = z.discriminatedUnion("action", [skills[0], ...skills.slice(1)])
    server.registerTool("manage_skills", {
      description: "Manage LiteLLM Skills Hub as the signed-in user. To save a skill, upload a complete SKILL.md with supporting files or import from a repository directly without a draft scan. Check for pending review before reporting success. Use the latest revision for edits and reviews. Publish makes a skill public.",
      inputSchema: { operation },
    }, ({ operation }) => execute(send, { group: "skills", operation }, save, safeSkillReads.has(operation.action)))
  } else if (name === "manage_skills") {
    refuse(name, () => toolUnavailableResult(name, deniedManagement[name]))
  }
}
