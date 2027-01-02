import type { HookOptions } from "@moyai/core"
import { MoyaiPluginIdSchema } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import type { TurnHooks } from "../runtime/turn-hooks.js"
import type { Plugin, PluginApi, PluginHooks, Trigger } from "./api.js"

/** One plugin's view of the host. What it registers is held back until `commit`. */
export interface PluginScope {
  api: PluginApi & PluginHooks
  /** Makes the plugin's registrations real, all of them or none: takes its trigger ids and mounts their routes. */
  commit(): void
}

export interface PluginHost {
  /** Runs the plugin's register and mounts the routes of each trigger it registers. */
  load(plugin: Plugin): void
  /**
   * For a plugin that can fail, such as one installed from Git. Nothing it registers takes effect
   * unless the caller commits, its routes are mounted only if every one can be and only under
   * `/api/plugins/<pluginId>/`, and a trigger of its that fails to start or stop is logged and
   * skipped instead of stopping the server.
   */
  scope(pluginId: string): PluginScope
  /** Removes every hook the plugin registered, at once. Returns how many there were. */
  removeHooks(pluginId: string): number
  /** Starts every registered trigger, in registration order. */
  start(): Promise<void>
  /** Stops every registered trigger. */
  stop(): void
}

export interface PluginHostOptions {
  /** The hook runner the turn loop calls. Without it, a plugin that registers a hook is refused. */
  hooks?: TurnHooks
  /** Called with the number of plugin hooks whenever it changes, so the server can tell the turn loop whether any exist. */
  onHooksChanged?: (count: number) => void
  /** How long a scoped plugin's trigger may take to start. Default 10 seconds. */
  startTimeoutMs?: number
  log?: (message: string) => void
}

const ROUTE_METHODS = ["get", "head", "post", "put", "patch", "delete", "options"] as const
type RouteCall = { method: typeof ROUTE_METHODS[number] | "route"; args: unknown[]; verbs: string[]; url: string }

function errorText(error: unknown): string {
  try {
    const text: unknown = error instanceof Error ? error.message : error
    return typeof text === "string" ? text : String(text)
  } catch {
    return "a value that cannot be shown"
  }
}

// Stands in for the app while a scoped plugin declares routes. It only writes the declarations down,
// so a plugin that throws halfway has mounted nothing, and it offers nothing but route declarations.
function recordRoutes(trigger: Trigger, calls: RouteCall[]): void {
  const recorder: Record<string, unknown> = {}
  const proxy = new Proxy(recorder, {
    get(target, name) {
      if (typeof name === "string" && !(name in target)) {
        throw new Error(`Trigger '${trigger.id}' used app.${name}. An installed plugin's routes may only declare routes (get, post, put, patch, delete, head, options, route).`)
      }
      return Reflect.get(target, name)
    },
  })
  // Each declaration returns the recorder, so declarations can be chained as on the real app.
  // What is checked is what gets mounted: the method and path are read once and copied, so changing the
  // options object afterwards, or a getter that answers differently the second time, changes nothing.
  recorder.route = (options: { method: string | string[]; url?: string; path?: string }) => {
    const { path, ...rest } = options
    const verbs = [rest.method].flat().map(verb => String(verb).toUpperCase())
    const url = String(rest.url ?? path)
    calls.push({ method: "route", args: [{ ...rest, method: verbs, url }], verbs, url })
    return proxy
  }
  for (const method of ROUTE_METHODS) {
    recorder[method] = (url: string, ...rest: unknown[]) => {
      const fixed = String(url)
      calls.push({ method, args: [fixed, ...rest], verbs: [method.toUpperCase()], url: fixed })
      return proxy
    }
  }
  const result: unknown = trigger.routes?.(proxy as unknown as FastifyInstance)
  // An expression-bodied callback returns the recorder itself, which is fine.
  if (result === proxy) return
  // A callback that is still running after it returns could declare routes, or fail, once the plugin is already committed.
  if (result && typeof (result as PromiseLike<unknown>).then === "function") {
    void Promise.resolve(result).catch(() => {})
    throw new Error(`Trigger '${trigger.id}' has an async routes callback. Declare routes synchronously.`)
  }
}

// The server gets its plugin host only from here. First-party plugins register with `load`; the
// manifest loader (#2131) hands each plugin installed from Git a `scope`.
export function createPluginHost(app: FastifyInstance, options: PluginHostOptions = {}): PluginHost {
  const startTimeoutMs = options.startTimeoutMs ?? 10_000
  const log = options.log ?? (message => console.warn(message))
  const owners = new Map<string, string>()
  const triggers: Array<{ trigger: Trigger; pluginId: string; scoped: boolean }> = []
  const clash = (pluginId: string, id: string, owner: string) =>
    new Error(`Plugin '${pluginId}' registered trigger '${id}', which plugin '${owner}' already registered.`)
  // Every hook a plugin registered, by plugin, as the function that removes it.
  const hookRemovers = new Map<string, Set<() => void>>()
  let hookCount = 0
  type HookCall = { when: "before" | "after"; fn: (...args: never[]) => unknown; options?: HookOptions }
  const checkHook = (pluginId: string, point: unknown, fn: unknown): void => {
    if (point !== "turn") throw new Error(`Plugin '${pluginId}' asked for a "${String(point)}" hook. Only "turn" hooks exist.`)
    if (typeof fn !== "function") throw new Error(`Plugin '${pluginId}' registered a hook that is not a function.`)
    if (!options.hooks) throw new Error(`Plugin '${pluginId}' registered a hook, but this server runs no hooks.`)
  }
  const addHook = (pluginId: string, { when, fn, options: hookOptions }: HookCall): (() => void) => {
    // A block or an error names the plugin the hook came from.
    const named = { ...hookOptions, name: `${pluginId}:${hookOptions?.name || fn.name || "anonymous"}` }
    const drop = options.hooks![when]("turn", fn as never, named)
    const mine = hookRemovers.get(pluginId) ?? new Set()
    hookRemovers.set(pluginId, mine)
    const remove = (): void => {
      if (!mine.delete(remove)) return
      drop()
      options.onHooksChanged?.(--hookCount)
    }
    mine.add(remove)
    options.onHooksChanged?.(++hookCount)
    return remove
  }
  let stopped = false
  // An installed plugin's stop is guarded: a stop that returns a promise is not waited for, but its failure is logged.
  const stopScoped = ({ trigger, pluginId }: { trigger: Trigger; pluginId: string }): void => {
    const failed = (error: unknown) => log(`Plugin '${pluginId}' trigger '${trigger.id}' did not stop: ${errorText(error)}`)
    try {
      const result: unknown = trigger.stop?.()
      if (result && typeof (result as PromiseLike<unknown>).then === "function") void Promise.resolve(result).catch(failed)
    } catch (error) {
      failed(error)
    }
  }
  const take = (pluginId: string, trigger: Trigger, scoped: boolean): void => {
    owners.set(trigger.id, pluginId)
    triggers.push({ trigger, pluginId, scoped })
  }
  return {
    load(plugin) {
      const api: PluginApi & PluginHooks = {
        trigger(trigger) {
          const owner = owners.get(trigger.id)
          if (owner) throw clash(plugin.id, trigger.id, owner)
          take(plugin.id, trigger, false)
          trigger.routes?.(app)
        },
        before(point, fn, hookOptions) {
          checkHook(plugin.id, point, fn)
          return addHook(plugin.id, { when: "before", fn, options: hookOptions })
        },
        after(point, fn, hookOptions) {
          checkHook(plugin.id, point, fn)
          return addHook(plugin.id, { when: "after", fn, options: hookOptions })
        },
      }
      plugin.register(api)
    },
    scope(pluginId) {
      // The id becomes the plugin's path prefix, so one with a slash in it could reach into another plugin's paths.
      if (!MoyaiPluginIdSchema.safeParse(pluginId).success) throw new Error(`'${pluginId}' is not a valid plugin id.`)
      const pending: Trigger[] = []
      // Hooks are held back like triggers. Each entry can be removed before or after it is committed.
      const pendingHooks: Array<{ call: HookCall; removed: boolean; remove?: () => void }> = []
      const hold = (when: "before" | "after") => (point: "turn", fn: HookCall["fn"], hookOptions?: HookOptions): (() => void) => {
        checkHook(pluginId, point, fn)
        const entry: typeof pendingHooks[number] = { call: { when, fn, options: hookOptions }, removed: false }
        pendingHooks.push(entry)
        return () => {
          entry.removed = true
          entry.remove?.()
        }
      }
      return {
        api: {
          before: hold("before") as PluginHooks["before"],
          after: hold("after") as PluginHooks["after"],
          trigger(trigger) {
            const owner = owners.get(trigger.id) ?? (pending.some(({ id }) => id === trigger.id) ? pluginId : undefined)
            if (owner) throw clash(pluginId, trigger.id, owner)
            pending.push(trigger)
          },
        },
        commit() {
          const mine = pending.splice(0)
          // Everything that can refuse the plugin is checked before anything is taken or mounted.
          const calls: RouteCall[] = []
          for (const trigger of mine) {
            const owner = owners.get(trigger.id)
            if (owner) throw clash(pluginId, trigger.id, owner)
            recordRoutes(trigger, calls)
          }
          // A scoped plugin gets its own path prefix, so it can neither take nor shadow a path of the server's.
          const prefix = `/api/plugins/${pluginId}/`
          const declared = new Set<string>()
          for (const { verbs, url } of calls) {
            if (!url.startsWith(prefix) || url.includes("*")) {
              throw new Error(`Plugin '${pluginId}' declared route ${url}. Its routes must be under ${prefix} and have no wildcard.`)
            }
            // Fastify adds a HEAD route for every GET, so the two count as one.
            for (const verb of new Set(verbs.flatMap(verb => (verb === "GET" || verb === "HEAD" ? ["GET", "HEAD"] : [verb])))) {
              const key = `${verb} ${url}`
              if (declared.has(key) || app.hasRoute({ method: verb as "GET", url })) {
                throw new Error(`Plugin '${pluginId}' declared route ${key}, which is already taken.`)
              }
              declared.add(key)
            }
          }
          // Hooks next, because they can be taken back: if one is refused, or a route then fails to mount, none stays.
          const hooks = pendingHooks.splice(0).filter(entry => !entry.removed)
          try {
            for (const entry of hooks) entry.remove = addHook(pluginId, entry.call)
            // Routes before triggers: if mounting one fails after all, the plugin still keeps no trigger to start.
            for (const { method, args } of calls) (app[method] as (...args: unknown[]) => unknown)(...args)
          } catch (error) {
            for (const entry of hooks) entry.remove?.()
            throw error
          }
          for (const trigger of mine) take(pluginId, trigger, true)
        },
      }
    },
    removeHooks(pluginId) {
      const mine = [...hookRemovers.get(pluginId) ?? []]
      for (const remove of mine) remove()
      return mine.length
    },
    async start() {
      for (const entry of triggers) {
        const { trigger, pluginId, scoped } = entry
        if (!scoped) {
          await trigger.start?.()
          continue
        }
        // A host that was stopped while it was still starting starts nothing more.
        if (stopped) continue
        let timer: NodeJS.Timeout | undefined
        const starting = Promise.resolve().then(() => trigger.start?.())
        try {
          await Promise.race([
            starting,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`it did not finish within ${startTimeoutMs} ms`)), startTimeoutMs)
            }),
          ])
          // Stopped while this one was starting: its stop already ran too early, so run it again.
          if (stopped) stopScoped(entry)
        } catch (error) {
          log(`Plugin '${pluginId}' trigger '${trigger.id}' did not start: ${errorText(error)}`)
          // A start that was given up on still runs. If it finishes after the host stopped, stop it again.
          void starting.then(() => { if (stopped) stopScoped(entry) }, () => {})
        } finally {
          clearTimeout(timer)
        }
      }
    },
    stop() {
      stopped = true
      for (const entry of triggers) {
        if (entry.scoped) stopScoped(entry)
        else entry.trigger.stop?.()
      }
    },
  }
}
