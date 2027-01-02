import { HarnessRegistry, type HarnessDefinition } from "./harness.js"
import { HookRunner, type AfterHook, type BeforeHook, type HookOptions, type HookPoint } from "./hooks.js"
import { runTurn, type Run, type RunHooks, type RunOptions, type RunPayloads } from "./run.js"

/** Where model calls go: a LiteLLM gateway, or a Moyai server that holds one. */
export type MoyaiOptions = { gateway: string; apiKey: string } | { server: string }

export class Moyai {
  /** The harnesses added with `harness()`. Whatever runs the turn reads this to launch them. */
  readonly harnesses = new HarnessRegistry()

  readonly #options: MoyaiOptions
  readonly #hooks: RunHooks = new HookRunner()
  #toolPolicies = 0

  constructor(options: MoyaiOptions) {
    this.#options = options
  }

  /** Adds a harness that is not built in. Throws when the id is taken or the definition has no id or executable. */
  harness(definition: HarnessDefinition): this {
    this.harnesses.register(definition)
    return this
  }

  /**
   * Runs before a turn or a tool call, and may change or block it. Fails closed: a throw or a timeout blocks.
   * A before("tool") hook is also the permission policy: with none set, `run()` refuses every tool call
   * the harness asks permission for. Returns a function that removes the hook.
   */
  before<K extends HookPoint>(point: K, fn: BeforeHook<RunPayloads[K]>, options?: HookOptions): () => void {
    const remove = this.#hooks.before(point, fn, options)
    if (point !== "tool") return remove
    this.#toolPolicies++
    let removed = false
    return () => {
      if (!removed) this.#toolPolicies--
      removed = true
      remove()
    }
  }

  /** Runs after a turn. Observes only and fails open. `run()` does not call after("tool") hooks yet. Returns a function that removes the hook. */
  after<K extends HookPoint>(point: K, fn: AfterHook<RunPayloads[K]>, options?: HookOptions): () => void {
    return this.#hooks.after(point, fn, options)
  }

  /**
   * Runs one agent turn in this process, with no Moyai server: no sandbox and no crash recovery.
   * The harness is given the gateway in OPENAI_BASE_URL, OPENAI_API_KEY, ANTHROPIC_BASE_URL and
   * ANTHROPIC_API_KEY, and the model in MOYAI_MODEL_ID, the same variables a Moyai server gives it.
   * before("turn") hooks run first and after("turn") hooks last; a before("tool") hook decides each permission request.
   * Tested on Linux only. On Windows the executable must be a program, not a .cmd or .bat command shim.
   * Throws for a harness that was never added, and for a `{ server }` instance, whose turns the server runs.
   */
  run(options: RunOptions): Run {
    if ("server" in this.#options) throw new Error("run() needs a gateway: this Moyai was created with a server, which runs its own turns")
    const harness = this.harnesses.get(options.harness)
    if (!harness) throw new Error(`Unknown harness '${options.harness}'. Add it with moyai.harness() first.`)
    const { gateway, apiKey } = this.#options
    // OpenAI clients want the /v1 address and Anthropic clients the one above it, whichever the caller gave.
    const root = gateway.replace(/\/+$/, "").replace(/\/v1$/, "")
    return {
      events: runTurn(harness, options, {
        OPENAI_BASE_URL: `${root}/v1`, OPENAI_API_KEY: apiKey,
        ANTHROPIC_BASE_URL: root, ANTHROPIC_API_KEY: apiKey,
        MOYAI_MODEL_ID: options.model,
      }, this.#hooks, () => this.#toolPolicies > 0),
    }
  }
}
