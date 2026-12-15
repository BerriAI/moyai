import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { FastifyInstance } from "fastify"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"

export function registerCatalogRoutes(
  app: FastifyInstance,
  orchestrator: SessionOrchestrator,
  sandboxes: SandboxProvider,
  gateway: LiteLLMGateway,
  config: AppConfig,
): void {
  app.get("/api/harnesses", async () => ({
    harnesses: orchestrator.listHarnesses(),
  }))

  app.get("/api/blueprints", async () => ({
    blueprints: orchestrator.listBlueprints(),
  }))

  app.get("/api/models", async (request) => ({
    models: await gateway.listModels(getRequestUser(request, config)?.id),
  }))

  app.get("/api/runtime/status", async () => ({
    pool: await sandboxes.status(),
  }))
}
