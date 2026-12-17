import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { FastifyInstance } from "fastify"
import {
  PLATFORM_TOOLS_CATALOG,
  PlatformCallerRoleSchema,
  resolveAllowedPlatformTools,
  type PlatformCallerRole,
  type PlatformFeatureId,
  type PlatformToolCatalog,
  type ResolvedPlatformFeatures,
} from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"

export function resolveCallerRole(background: boolean, hasBot: boolean): PlatformCallerRole {
  if (background) return "background"
  if (hasBot) return "bot"
  return "interactive_user"
}

export class PlatformToolRegistry {
  private readonly allowedToolNames: Set<string>
  readonly resolved: ResolvedPlatformFeatures

  constructor(
    role: PlatformCallerRole,
    enabledFeatures?: ReadonlySet<PlatformFeatureId>,
    catalog: PlatformToolCatalog = PLATFORM_TOOLS_CATALOG,
  ) {
    this.resolved = resolveAllowedPlatformTools(role, enabledFeatures, catalog)
    this.allowedToolNames = new Set(this.resolved.allowedTools)
  }

  allows(toolName: string): boolean {
    return this.allowedToolNames.has(toolName)
  }

  registrar(server: McpServer): McpServer["registerTool"] {
    return ((...args: unknown[]) => {
      const [toolName] = args as [string, ...unknown[]]
      if (!this.allows(toolName)) return undefined
      return (server.registerTool as (...a: unknown[]) => unknown)(...args)
    }) as unknown as McpServer["registerTool"]
  }
}

export function registerPlatformToolCatalogRoutes(app: FastifyInstance, config: AppConfig): void {
  app.get("/api/platform/tools", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const query = (request.query ?? {}) as { role?: string }
    const roleParsed = query.role ? PlatformCallerRoleSchema.safeParse(query.role) : null
    if (roleParsed && !roleParsed.success) {
      return reply.status(400).send({ error: "Invalid role. Expected interactive_user, bot, or background." })
    }
    const role: PlatformCallerRole = roleParsed?.success ? roleParsed.data : "interactive_user"
    return {
      catalog: PLATFORM_TOOLS_CATALOG,
      resolved: resolveAllowedPlatformTools(role),
    }
  })
}
