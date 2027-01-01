import type { FastifyInstance } from "fastify"

/** Something that starts work without a person asking: a schedule, an inbound request. */
export interface Trigger {
  id: string
  /** Mounts the trigger's HTTP endpoints. Called once, when its plugin loads. */
  routes?(app: FastifyInstance): void
  /** Begins producing events. Called once the server is about to listen. */
  start?(): void | Promise<void>
  /** Stops producing events. Called first thing on shutdown. */
  stop?(): void
}

/** What a server plugin is handed to register its features. */
export interface PluginApi {
  trigger(trigger: Trigger): void
}

export interface Plugin {
  id: string
  register(moyai: PluginApi): void
}
