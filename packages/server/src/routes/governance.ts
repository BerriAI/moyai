import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { DEFAULT_BLUEPRINTS, DEFAULT_HARNESSES, PolicyKindSchema, PolicyScopeTypeSchema } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import type { Store } from "../db/store.js"
import { readDisabledHarnesses } from "../harness-policy.js"
import { agentAvailability, knownSubjectIds, resolveDisabledSubjects } from "../project-policy.js"

const PolicyChange = z.object({
  scopeType: PolicyScopeTypeSchema,
  scopeId: z.string().trim().max(255).default(""),
  kind: PolicyKindSchema,
  disabledSubjectIds: z.array(z.string().max(255)).max(64),
}).strict()

export function registerGovernanceRoutes(app: FastifyInstance, config: AppConfig, store: Store): void {
  app.register(async routes => {
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (request.routeOptions.url?.startsWith("/api/admin/") && user.role !== "admin") {
        return reply.code(403).send({ error: "Only admins can manage governance policies." })
      }
    })

    routes.get("/api/admin/governance", async () => ({
      policies: await store.listAgentPolicies(),
      subjects: {
        harness: DEFAULT_HARNESSES.map(({ id, name }) => ({ id, name })),
        sandbox_image: DEFAULT_BLUEPRINTS.map(({ id, name }) => ({ id, name })),
      },
      projects: await store.listTeamFolders(),
      // Org harness disables from the Harnesses settings page, so the matrix shows them as org locks.
      orgDisabledHarnessIds: [...await readDisabledHarnesses(store)],
    }))

    routes.put("/api/admin/governance/policies", async (request, reply) => {
      const input = PolicyChange.parse(request.body)
      const scopeId = input.scopeType === "org" ? "" : input.scopeId
      if (input.scopeType !== "org" && !scopeId) {
        return reply.code(400).send({ error: "A team or project policy needs its scope id." })
      }
      const known = knownSubjectIds(input.kind)
      const disabled = [...new Set(input.disabledSubjectIds)].filter(id => known.has(id))
      if (input.kind === "harness") {
        // Validate against outer scopes too: a slice that is fine on its own
        // must not disable the last harness an org or team policy left open.
        const outer = await resolveDisabledSubjects(store, "harness",
          input.scopeType === "team" ? { teamId: scopeId } : input.scopeType === "project" ? { projectId: scopeId } : {})
        const combined = new Set(disabled)
        for (const [id, scopeType] of outer) if (scopeType !== input.scopeType) combined.add(id)
        if (combined.size >= known.size) {
          return reply.code(400).send({ error: "At least one harness must stay enabled for this scope." })
        }
      }
      await store.setAgentPolicies(input.scopeType, scopeId, input.kind, disabled)
      return { policies: await store.listAgentPolicies() }
    })

    routes.get("/api/governance/availability", async (request, reply) => {
      const user = getRequestUser(request, config)!
      const { projectId } = z.object({ projectId: z.string().uuid().optional() }).parse(request.query ?? {})
      if (projectId) {
        const project = (await store.listFolders(user.id)).find(folder => folder.id === projectId)
          ?? (user.role === "admin" ? (await store.listTeamFolders()).find(folder => folder.id === projectId) : undefined)
        if (!project) return reply.code(404).send({ error: "Project not found" })
      }
      // Resolution itself unions the caller's team with the project's team,
      // so this reports exactly what session create will enforce.
      return { availability: await agentAvailability(store, { teamId: user.teamId, projectId: projectId ?? null }) }
    })
  })
}
