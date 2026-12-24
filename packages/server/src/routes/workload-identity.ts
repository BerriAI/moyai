import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import { can } from "../auth/roles.js"
import {
  WORKLOAD_SUBJECT_KEYS, WorkloadIdentityInput, WorkloadTokenDenied, type WorkloadIdentity,
} from "../auth/workload-identity.js"

const TokenRequestSchema = z.object({
  capability: z.string().min(1).max(8192),
  // RFC 7519 audiences are case-sensitive StringOrURI values; printable ASCII without spaces.
  audience: z.string().min(1).max(512).regex(/^[\x21-\x7e]+$/, "Audience must be printable ASCII without spaces"),
  subjectKeys: z.array(z.enum(WORKLOAD_SUBJECT_KEYS)).min(1).max(WORKLOAD_SUBJECT_KEYS.length).optional(),
})

/**
 * Workload identity OIDC issuer endpoints. Discovery and JWKS are public by
 * design — cloud providers fetch them to verify token signatures — but stay
 * 404 while the feature is off (also keeping the static web fallback from
 * serving index.html on these extensionless paths). The token endpoint
 * authenticates its own sealed per-turn capability. Admins configure the
 * feature and its cloud targets in Settings.
 */
export function registerWorkloadIdentityRoutes(app: FastifyInstance, config: AppConfig, identity: WorkloadIdentity): void {
  app.get("/.well-known/openid-configuration", async (_request, reply) => {
    if (!(await identity.enabled())) return reply.code(404).send({ error: "Workload identity is not enabled on this deployment." })
    reply.header("cache-control", "public, max-age=300")
    return identity.discovery()
  })

  app.get("/.well-known/jwks.json", async (_request, reply) => {
    if (!(await identity.enabled())) return reply.code(404).send({ error: "Workload identity is not enabled on this deployment." })
    reply.header("cache-control", "public, max-age=300")
    return identity.jwks()
  })

  app.post("/api/internal/workload-identity/token", async (request, reply) => {
    reply.header("cache-control", "no-store")
    const input = TokenRequestSchema.safeParse(request.body)
    if (!input.success) return reply.code(400).send({ error: "Expected a capability, an audience, and optional subject keys." })
    try {
      const { token, expiresAt } = await identity.issueTurnToken(
        input.data.capability, input.data.audience, input.data.subjectKeys,
      )
      return { token, expiresAt }
    } catch (error) {
      if (error instanceof WorkloadTokenDenied) return reply.code(error.statusCode).send({ error: error.message })
      throw error
    }
  })

  app.get("/api/admin/workload-identity", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (!can(user, "cloud.manage")) return reply.code(403).send({ error: "Your role does not include configuring workload identity." })
    return identity.view()
  })

  app.put("/api/admin/workload-identity", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (!can(user, "cloud.manage")) return reply.code(403).send({ error: "Your role does not include configuring workload identity." })
    return identity.save(WorkloadIdentityInput.parse(request.body))
  })
}
