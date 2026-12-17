import type { FastifyInstance } from "fastify"
import { z } from "zod"
import {
  WORKLOAD_SUBJECT_KEYS, WorkloadTokenDenied, type WorkloadIdentity,
} from "../auth/workload-identity.js"

const TokenRequestSchema = z.object({
  capability: z.string().min(1).max(8192),
  // RFC 7519 audiences are case-sensitive StringOrURI values; printable ASCII without spaces.
  audience: z.string().min(1).max(512).regex(/^[\x21-\x7e]+$/, "Audience must be printable ASCII without spaces"),
  subjectKeys: z.array(z.enum(WORKLOAD_SUBJECT_KEYS)).min(1).max(WORKLOAD_SUBJECT_KEYS.length).optional(),
})

/**
 * Workload identity OIDC issuer endpoints. Discovery and JWKS are public by
 * design — cloud providers fetch them to verify token signatures. The token
 * endpoint authenticates its own sealed per-turn capability.
 */
export function registerWorkloadIdentityRoutes(app: FastifyInstance, identity: WorkloadIdentity | undefined): void {
  if (!identity) {
    // Explicit 404s: without them the static web fallback would serve the UI's
    // index.html on these extensionless paths and confuse provider discovery.
    for (const path of ["/.well-known/openid-configuration", "/.well-known/jwks.json"]) {
      app.get(path, async (_request, reply) =>
        reply.code(404).send({ error: "Workload identity is not enabled on this deployment." }))
    }
    return
  }

  app.get("/.well-known/openid-configuration", async (_request, reply) => {
    reply.header("cache-control", "public, max-age=300")
    return identity.discovery()
  })

  app.get("/.well-known/jwks.json", async (_request, reply) => {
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
}
