import { SignInRequired } from "./login.js"
import { Readable } from "node:stream"
import type { FastifyReply } from "fastify"
import { z } from "zod"
import { skillActions, skillOperation, type GatewayRole } from "@moyai/shared"
import { skillRequest } from "./skill-management.js"
import type { ManagementRequest } from "./management-request.js"

type Send = (path: string, init: RequestInit) => Promise<Response>
const profile = z.object({
  user_info: z.object({ user_role: z.string(), user_id: z.string().min(1) }),
})

async function permissions(send: Send) {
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
  const role = result.data.user_info.user_role
  const access: GatewayRole | undefined = role === "proxy_admin" ? "admin"
    : ["internal_user", "org_admin", "team"].includes(role) ? "member"
    : ["proxy_admin_viewer", "internal_user_viewer"].includes(role) ? "viewer" : undefined
  if (access) return { skills: skillActions(access) }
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
  z.object({ group: z.literal("skills"), operation: skillOperation }).strict(),
])

export async function manageGateway(body: unknown, send: Send, reply: FastifyReply, active: () => Promise<boolean>) {
  reply.header("cache-control", "private, no-store")
  const input = request.safeParse(body)
  if (!input.success) return reply.code(400).send({ error: "Invalid management action." })
  try {
    const allowed = await permissions(send)
    if (!allowed) return reply.code(403).send({ error: "Gateway permissions unavailable." })
    if (input.data.group === "discover") return allowed
    const { operation } = input.data
    if (!allowed.skills.includes(operation.action)) return reply.code(403).send({ error: "Action unavailable." })

    let target: ManagementRequest
    try {
      target = await skillRequest(operation)
    } catch {
      return reply.code(400).send({ error: "Invalid skill archive." })
    }
    if (!await active()) return reply.code(403).send({ error: "Inactive management grant." })
    const { path, method, body: payload, file } = target
    const response = await send(path, {
      method, body: payload, signal: AbortSignal.timeout(35_000),
      headers: typeof payload === "string" ? { "content-type": "application/json" } : undefined,
    })
    if (!response.ok) {
      await response.body?.cancel()
      return reply.code(response.status >= 400 ? response.status : 502).send({ error: "Gateway rejected the action." })
    }
    if (file && response.body) {
      return reply.type(file === "zip" ? "application/zip" : "text/csv").send(Readable.fromWeb(response.body))
    }
    const text = await response.text()
    if (!text) return { status: response.status === 202 ? "accepted" : "success" }
    return reply.type("application/json").send(JSON.stringify(JSON.parse(text), publicResult))
  } catch (error) {
    if (error instanceof SignInRequired) return reply.code(401).send({ error: "Sign in again." })
    return reply.code(502).send({ error: "Gateway request failed. Check current state before retrying." })
  }
}
