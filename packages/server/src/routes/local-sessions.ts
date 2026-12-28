import type { FastifyInstance } from "fastify"
import { LocalSessionSettingsSchema, type ComputerView } from "@moyai/shared"
import { actingUser, applicationOrigin, getRequestUser, type Authenticator } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { COMPUTER_STREAM_PATH, LOCAL_SESSIONS_KEY, readLocalSessionSettings, type LocalSessions } from "../runtime/local-sessions.js"

export function registerLocalSessionRoutes(
  app: FastifyInstance, config: AppConfig, store: Store, local: LocalSessions, authenticate: Authenticator,
): void {
  app.get("/api/computers", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    const [settings, computers] = await Promise.all([readLocalSessionSettings(store), store.listComputers({ userId: user.id })])
    return {
      settings,
      computers: computers.map(({ id, name, platform, online }): ComputerView => ({ id, name, platform, online })),
    }
  })

  // The desktop app's one outbound connection. It carries the app's own signed-in session.
  app.get("/api/computers/connect", { websocket: true }, async (socket, request) => {
    const user = getRequestUser(request, config)
    // Browsers always send an origin. The app sends the server's own, so another site cannot register a computer.
    const expected = config.authMode === "dev" ? `${request.protocol}://${request.host}` : applicationOrigin(config)
    if (!user || request.headers.origin !== expected) return socket.close(1008)
    local.accept(socket, user.id, async () => (config.authMode === "dev" ? user : await authenticate(request))?.id === user.id)
  })

  app.get(COMPUTER_STREAM_PATH, { websocket: true }, (socket, request) => local.acceptStream(socket, request.headers.authorization))

  const settingsPath = "/api/admin/settings/local-sessions"
  app.route({
    method: ["GET", "PUT"], url: settingsPath,
    async handler(request, reply) {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage local sessions." })
      if (request.method === "GET") return readLocalSessionSettings(store)
      // Otherwise an admin's cloud session could give itself more room on people's computers.
      if (actingUser(request)) return reply.code(403).send({ error: "An admin has to change this in Settings." })
      const settings = LocalSessionSettingsSchema.parse(request.body)
      return store.withSettingLock(LOCAL_SESSIONS_KEY, async tx => {
        // Older settings pages omit computerUse. Preserve the admin's choice instead of applying the initial default.
        if (!Object.hasOwn(request.body as object, "computerUse")) settings.computerUse = (await readLocalSessionSettings(tx)).computerUse
        await tx.putSetting(LOCAL_SESSIONS_KEY, settings)
        return readLocalSessionSettings(tx)
      })
    },
  })
}
