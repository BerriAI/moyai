import type { FastifyInstance } from "fastify"
import type { Plugin, PluginApi, Trigger } from "./api.js"

/** One plugin's view of the host. What it registers is held back until `commit`. */
export interface PluginScope {
  api: PluginApi
  /** Makes the plugin's registrations real: takes its trigger ids and mounts their routes. */
  commit(): void
}

export interface PluginHost {
  /** Runs the plugin's register and mounts the routes of each trigger it registers. */
  load(plugin: Plugin): void
  /**
   * For a plugin whose setup can fail partway, such as one installed from Git: nothing it registers
   * takes effect unless the caller commits, so a plugin that is skipped leaves nothing behind.
   */
  scope(pluginId: string): PluginScope
  /** Starts every registered trigger, in registration order. */
  start(): Promise<void>
  /** Stops every registered trigger. */
  stop(): void
}

// The server gets its plugin host only from here. First-party plugins register with `load`; the
// manifest loader (#2131) hands each plugin installed from Git a `scope`.
export function createPluginHost(app: FastifyInstance): PluginHost {
  const owners = new Map<string, string>()
  const triggers: Trigger[] = []
  const scope = (pluginId: string): PluginScope => {
    const pending: Trigger[] = []
    const check = (trigger: Trigger): void => {
      const owner = owners.get(trigger.id) ?? (pending.some(({ id }) => id === trigger.id) ? pluginId : undefined)
      if (owner) throw new Error(`Plugin '${pluginId}' registered trigger '${trigger.id}', which plugin '${owner}' already registered.`)
    }
    return {
      api: {
        trigger(trigger) {
          check(trigger)
          pending.push(trigger)
        },
      },
      commit() {
        // Checked again as a whole first: another plugin may have taken an id since, and a commit is all or nothing.
        const mine = pending.splice(0)
        for (const trigger of mine) {
          const owner = owners.get(trigger.id)
          if (owner) throw new Error(`Plugin '${pluginId}' registered trigger '${trigger.id}', which plugin '${owner}' already registered.`)
        }
        for (const trigger of mine) {
          owners.set(trigger.id, pluginId)
          triggers.push(trigger)
          trigger.routes?.(app)
        }
      },
    }
  }
  return {
    load(plugin) {
      const { api, commit } = scope(plugin.id)
      plugin.register(api)
      commit()
    },
    scope,
    async start() {
      for (const trigger of triggers) await trigger.start?.()
    },
    stop() {
      for (const trigger of triggers) trigger.stop?.()
    },
  }
}
