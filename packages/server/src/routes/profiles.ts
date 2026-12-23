import { profileNamePattern, SessionProfileSchema, type HarnessEntry } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { ProfileStore } from "../profiles.js"

const profileParams = z.object({
  name: z.string().regex(profileNamePattern, "Use 1–24 lowercase letters, numbers, hyphens or underscores, starting with a letter or number."),
})

export function registerProfileRoutes(
  app: FastifyInstance, config: AppConfig, profiles: ProfileStore, listHarnesses: () => HarnessEntry[],
) {
  app.get("/api/profiles", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    return { profiles: await profiles.all(user.id) }
  })

  app.put("/api/profiles/:name", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    const name = profileParams.safeParse(request.params)
    if (!name.success) return reply.code(400).send({ error: name.error.issues[0].message })
    const profile = SessionProfileSchema.safeParse(request.body)
    if (!profile.success) return reply.code(400).send({ error: "Provide a valid harness and model." })
    if (!listHarnesses().some(harness => harness.id === profile.data.harnessId)) {
      return reply.code(400).send({ error: "Choose a known harness." })
    }
    const create = (request.query as { create?: string }).create === "true"
    const saved = await profiles[create ? "create" : "save"](user.id, name.data.name, profile.data)
    if (!saved) return reply.code(409).send({ error: "That name is taken. Edit the existing profile in Settings." })
    return { profiles: saved }
  })

  app.delete("/api/profiles/:name", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    const name = profileParams.safeParse(request.params)
    if (!name.success) return reply.code(400).send({ error: name.error.issues[0].message })
    const saved = await profiles.remove(user.id, name.data.name)
    if (!saved) return reply.code(404).send({ error: "Profile not found." })
    return { profiles: saved }
  })
}
