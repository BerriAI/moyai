import type { Session } from "@moyai/shared"
import type { AgentChatSurface } from "./surface.js"
import type { ChatSurfaceId } from "./types.js"

/** The chat surfaces this server runs. The shared routes and server lifecycle read them from here. */
export class AgentChatRegistry {
  private readonly surfaces = new Map<ChatSurfaceId, AgentChatSurface>()

  register(surface: AgentChatSurface) {
    if (this.surfaces.has(surface.id)) throw new Error(`Chat surface ${surface.id} is already registered.`)
    this.surfaces.set(surface.id, surface)
    return surface
  }

  get(surface: string): AgentChatSurface | undefined {
    return this.surfaces.get(surface as ChatSurfaceId)
  }

  list(): AgentChatSurface[] {
    return [...this.surfaces.values()]
  }

  /** The surface whose conversation shares this session's web messages, if any. */
  async webMessage(session: Pick<Session, "id" | "userId" | "teamId">) {
    for (const surface of this.surfaces.values()) {
      const shared = await surface.webMessage(session)
      if (shared) return shared
    }
  }

  start() {
    for (const surface of this.surfaces.values()) surface.start()
  }

  async close() {
    await Promise.all([...this.surfaces.values()].map(surface => surface.close()))
  }
}
