import type { AfterHook, BeforeHook, HookOptions } from "@moyai/core"
import type { FastifyInstance } from "fastify"
import type { TurnPayload } from "../runtime/turn-hooks.js"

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

/** The turn hooks a plugin can register. The host hands these out next to `PluginApi`. */
export interface PluginHooks {
  /**
   * Runs before every turn, in the order plugins were loaded. It may return a changed turn. A hook
   * that throws or times out blocks the turn. Returns a function that removes the hook.
   */
  before(point: "turn", fn: BeforeHook<TurnPayload>, options?: HookOptions): () => void
  /**
   * Runs after every turn has ended and been saved. It only observes: a hook that throws or times
   * out is logged and skipped. Returns a function that removes the hook.
   */
  after(point: "turn", fn: AfterHook<TurnPayload>, options?: HookOptions): () => void
}

export interface Plugin {
  id: string
  register(moyai: PluginApi): void
}
