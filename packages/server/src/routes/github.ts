import type { FastifyInstance } from "fastify"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import type { GitHubAccess } from "../github.js"

export function registerGitHubRoutes(app: FastifyInstance, config: AppConfig, github: GitHubAccess): void {
  app.get("/api/github/status", async (request, reply) => {
    if (!getRequestUser(request, config)) return reply.status(401).send({ error: "Not authenticated" })
    return github.status()
  })

  app.get("/api/github/repositories", async (request, reply) => {
    if (!getRequestUser(request, config)) return reply.status(401).send({ error: "Not authenticated" })
    return { organization: github.organization, repositories: await github.listRepositories() }
  })
}
