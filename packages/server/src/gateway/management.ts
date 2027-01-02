import { AccountError } from "../auth/accounts.js"
import { SignInRequired } from "./login.js"
import { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import type { FastifyReply } from "fastify"
import { z } from "zod"
import { mcpActions, mcpOperation, safeManagementErrorDetail, skillActions, skillOperation, type GatewayRole } from "@moyai/shared"
import { setHttpErrorDetail } from "../telemetry.js"
import { connectorStartPath } from "./connector-oauth.js"
import { readGatewayErrorText } from "@moyai/core"
import { duplicateConnector, mcpRequest, mcpResult } from "./mcp-management.js"
import { skillRequest } from "./skill-management.js"
import type { ManagementRequest } from "./management-request.js"

type Send = (path: string, init: RequestInit) => Promise<Response>
const profile = z.object({
  user_info: z.object({ user_role: z.string(), user_id: z.string().min(1) }),
})
const gatewayError = z.object({ detail: z.unknown() })
const nestedReason = z.object({ error: z.string() })
const MAX_SKILL_RETRIES = 2
const SKILL_BACKOFF_BUDGET_MS = 5000

function skillBackoff(response: Response, attempt: number) {
  const header = response.headers.get("retry-after")
  const retryAfterMs = !header ? 0 : /^\d+$/.test(header)
    ? Number(header) * 1000
    : Math.max(0, Date.parse(header) - Date.now())
  return Math.max(250 * 2 ** attempt, retryAfterMs || 0) + Math.random() * 100
}

function gatewayReason(status: number, body: string): unknown {
  try {
    const detail = gatewayError.safeParse(JSON.parse(body)).data?.detail
    // MCP routes nest their reason. Past a 400 it can hold a raw exception.
    return status === 400 ? nestedReason.safeParse(detail).data?.error ?? detail : detail
  } catch {
    return undefined
  }
}

interface McpContext {
  personalKey?: boolean
  team: boolean
  enabled: boolean
  tools(id: string): Promise<readonly unknown[]>
}

export async function gatewayPermissions(send: Send, mcp: Omit<McpContext, "tools">) {
  // The lightweight admin response omits the gateway-wide key list. We only
  // need the signed-in user row, never the installed LiteAdmin tool catalog.
  const signal = AbortSignal.timeout(5000)
  let response = await send("/user/info?admin_mcp=true", { signal })
  if (response.status === 503) {
    await response.body?.cancel()
    response = await send("/user/info", { signal })
  }
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 401) throw new SignInRequired()
    return
  }
  const result = profile.safeParse(await response.json())
  if (!result.success) return
  let team = mcp.team
  if (mcp.personalKey) {
    // A key can be narrower than its owner's dashboard role. Don't advertise
    // management on model-only or unrecognized custom route grants.
    const info = await send("/key/info", { signal })
    if (!info.ok) {
      await info.body?.cancel()
      return
    }
    const parsed = z.object({ info: z.object({
      user_id: z.string(), team_id: z.string().nullish(), allowed_routes: z.array(z.string()).nullish(),
    }) }).safeParse(await info.json())
    if (!parsed.success || parsed.data.info.user_id !== result.data.user_info.user_id) return
    const key = parsed.data.info
    if (key.allowed_routes?.length && !key.allowed_routes.includes("management_routes")) return
    team = Boolean(key.team_id)
  }
  const role = result.data.user_info.user_role
  const access: GatewayRole | undefined = role === "proxy_admin" ? "admin"
    : ["internal_user", "org_admin", "team"].includes(role) ? "member"
    : ["proxy_admin_viewer", "internal_user_viewer"].includes(role) ? "viewer" : undefined
  if (access) return {
    skills: skillActions(access),
    mcp: mcp.enabled ? mcpActions(access, team, role === "proxy_admin_viewer") : [],
    // Adding providers and models changes the gateway for everyone, so only its admins may.
    models: access === "admin",
  }
}

// Never echo credentials, signed links, raw manifests or upstream exceptions
// into a transcript. Archives are delivered separately as files.
function publicResult(key: string, value: unknown) {
  if (/credential|token|secret|password|authorization|headers|api.?key|private.?key|manifest|download_url|content_url/i.test(key)) return
  if (typeof value === "string" && /https?:\/\/\S*(?:\?|@)/i.test(value)) return "[private link omitted]"
  return value
}

const request = z.discriminatedUnion("group", [
  z.object({ group: z.literal("discover") }).strict(),
  z.object({ group: z.literal("mcp"), operation: mcpOperation }).strict(),
  z.object({ group: z.literal("skills"), operation: skillOperation }).strict(),
])
const draftScanRequest = z.object({
  group: z.literal("skills"),
  operation: z.object({ action: z.enum(["scan_archive", "scan_source"]) }),
})

export async function manageGateway(body: unknown, send: Send, reply: FastifyReply, active: () => Promise<boolean>, mcp: McpContext) {
  reply.header("cache-control", "private, no-store")
  const input = request.safeParse(body)
  if (!input.success) {
    if (draftScanRequest.safeParse(body).success) {
      return reply.code(403).send({ error: "Action unavailable.", detail: "Draft scanning is not available in Moyai. Upload or import the skill directly without a draft scan." })
    }
    return reply.code(400).send({ error: "Invalid management action." })
  }
  try {
    const allowed = await gatewayPermissions(send, mcp)
    if (!allowed) return reply.code(403).send({ error: "Gateway permissions unavailable." })
    if (input.data.group === "discover") return allowed
    const { group, operation } = input.data
    const actions: readonly string[] = allowed[group]
    if (!actions.includes(operation.action)) return reply.code(403).send({ error: "Action unavailable." })

    let target: ManagementRequest
    if (group === "mcp") {
      if (operation.action === "tools") {
        if (!await active()) return reply.code(403).send({ error: "Inactive management grant." })
        const tools = await mcp.tools(operation.server_id)
        return tools.length ? { status: "tools_listed", tools } : {
          status: "no_tools_available", tools,
          message: "Check connector sign-in, server health and the caller's gateway grants. Do not broaden access automatically.",
        }
      }
      target = mcpRequest(operation)
    } else {
      try {
        target = await skillRequest(operation)
      } catch {
        return reply.code(400).send({ error: "Invalid skill archive." })
      }
    }
    if (!await active()) return reply.code(403).send({ error: "Inactive management grant." })
    const { path, method, body: payload, file } = target
    const disconnect = new AbortController()
    reply.raw.once("close", () => disconnect.abort())
    if (reply.raw.destroyed) disconnect.abort()
    const signal = AbortSignal.any([reply.request.signal, disconnect.signal, AbortSignal.timeout(35_000)])
    signal.throwIfAborted()
    const sendAction = () => send(path, {
      method, body: payload, signal,
      headers: typeof payload === "string" ? { "content-type": "application/json" } : undefined,
    })
    let response = await sendAction()
    let remainingBackoff = SKILL_BACKOFF_BUDGET_MS
    for (let attempt = 0; group === "skills" && response.status === 429 && attempt < MAX_SKILL_RETRIES; attempt++) {
      const wait = skillBackoff(response, attempt)
      if (wait > remainingBackoff) break
      remainingBackoff -= wait
      await response.body?.cancel()
      await delay(wait, undefined, { signal })
      if (!await active()) return reply.code(403).send({ error: "Inactive management grant." })
      signal.throwIfAborted()
      response = await sendAction()
    }
    if (!response.ok) {
      const reason = gatewayReason(response.status, await readGatewayErrorText(response.body))
      const detail = (group === "mcp" && response.status === 400 && duplicateConnector(operation, reason)) || safeManagementErrorDetail(reason)
      if (detail) setHttpErrorDetail(reply, detail)
      const retryAfter = response.headers.get("retry-after")
      if (response.status === 429 && retryAfter) reply.header("retry-after", retryAfter)
      return reply.code(response.status >= 400 ? response.status : 502).send({ error: "Gateway rejected the action.", detail })
    }
    if (file && response.body) {
      return reply.type(file === "zip" ? "application/zip" : "text/csv").send(Readable.fromWeb(response.body))
    }
    const text = await response.text()
    if (!text) return { status: response.status === 202 ? "accepted" : "success" }
    const data = JSON.parse(text)
    if (group === "mcp" && operation.action === "submissions" && Array.isArray(data?.items)) {
      for (const item of data.items) {
        const url = typeof item?.url === "string" ? URL.parse(item.url) : null
        if (item && typeof item === "object") item.host = url?.protocol === "https:" ? url.host : undefined
      }
    }
    if (group === "mcp" && (operation.action === "create" || operation.action === "approve")) {
      // Admin registration can succeed while a team-scoped session has no grant.
      return reply.type("application/json").send(JSON.stringify({
        ...data, status: "registered", message: "Access unverified. Check tools for this server before reporting it usable.",
      }, mcpResult))
    }
    if (group === "mcp" && operation.action === "connect") {
      if (data?.server_id !== operation.server_id) return reply.code(404).send({ error: "Unknown connector." })
      if (data.auth_type === "oauth2" && data.oauth2_flow === "authorization_code" && !data.is_byok) {
        return { sign_in_path: connectorStartPath(operation.server_id), status: "open_in_browser" }
      }
      return { status: data.is_byok ? "enter_key_in_gateway_connect_page" : "no_personal_oauth" }
    }
    return reply.type("application/json").send(JSON.stringify(data, group === "mcp" ? mcpResult : publicResult))
  } catch (error) {
    if (error instanceof AccountError) return reply.code(error.statusCode).send({ error: error.message })
    if (error instanceof SignInRequired) return reply.code(401).send({ error: "Sign in again." })
    return reply.code(502).send({ error: "Gateway request failed. Check current state before retrying." })
  }
}
