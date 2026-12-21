import type { AgentChatHost } from "./host.js"
import type { ChatSurfaceId } from "./types.js"

/** The chat surfaces this server runs. Routes and the runtime look surfaces up here. */
export class AgentChatRegistry {
  private readonly hosts = new Map<ChatSurfaceId, AgentChatHost>()

  register(host: AgentChatHost) {
    if (this.hosts.has(host.surface)) throw new Error(`Chat surface ${host.surface} is already registered.`)
    this.hosts.set(host.surface, host)
    return host
  }

  get(surface: string): AgentChatHost | undefined {
    return this.hosts.get(surface as ChatSurfaceId)
  }

  list(): AgentChatHost[] {
    return [...this.hosts.values()]
  }

  start() {
    for (const host of this.hosts.values()) host.start()
  }

  async close() {
    await Promise.all([...this.hosts.values()].map(host => host.close()))
  }
}
