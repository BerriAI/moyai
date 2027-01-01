import type { FastifyInstance } from "fastify"
import type { Plugin, Trigger } from "./api.js"

export interface PluginHost {
  /** Runs the plugin's register and mounts the routes of each trigger it registers. */
  load(plugin: Plugin): void
  /** Starts every registered trigger, in registration order. */
  start(): Promise<void>
  /** Stops every registered trigger. */
  stop(): void
}

// The server gets its plugin host only from here. This in-process host stands in
// until the manifest loader (#2131) lands; swap it in by changing this function.
export function createPluginHost(app: FastifyInstance): PluginHost {
  const owners = new Map<string, string>()
  const triggers: Trigger[] = []
  return {
    load(plugin) {
      plugin.register({
        trigger(trigger) {
          const owner = owners.get(trigger.id)
          if (owner) throw new Error(`Plugin '${plugin.id}' registered trigger '${trigger.id}', which plugin '${owner}' already registered.`)
          owners.set(trigger.id, plugin.id)
          triggers.push(trigger)
          trigger.routes?.(app)
        },
      })
    },
    async start() {
      for (const trigger of triggers) await trigger.start?.()
    },
    stop() {
      for (const trigger of triggers) trigger.stop?.()
    },
  }
}
