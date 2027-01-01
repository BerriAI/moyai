import { HarnessRegistry, type HarnessDefinition } from "./harness.js"
import { runTurn, type Run, type RunOptions } from "./run.js"

/** Where model calls go: a LiteLLM gateway, or a Moyai server that holds one. */
export type MoyaiOptions = { gateway: string; apiKey: string } | { server: string }

export class Moyai {
  /** The harnesses added with `harness()`. Whatever runs the turn reads this to launch them. */
  readonly harnesses = new HarnessRegistry()

  readonly #options: MoyaiOptions

  constructor(options: MoyaiOptions) {
    this.#options = options
  }

  /** Adds a harness that is not built in. Throws when the id is taken or the definition has no id or executable. */
  harness(definition: HarnessDefinition): this {
    this.harnesses.register(definition)
    return this
  }

  /**
   * Runs one agent turn in this process, with no Moyai server: no sandbox and no crash recovery.
   * The harness reads the gateway from MOYAI_LITELLM_BASE_URL and MOYAI_LITELLM_API_KEY.
   * Throws for a harness that was never added, and for a `{ server }` instance, whose turns the server runs.
   */
  run(options: RunOptions): Run {
    if ("server" in this.#options) throw new Error("run() needs a gateway: this Moyai was created with a server, which runs its own turns")
    const harness = this.harnesses.get(options.harness)
    if (!harness) throw new Error(`Unknown harness '${options.harness}'. Add it with moyai.harness() first.`)
    const { gateway, apiKey } = this.#options
    return { events: runTurn(harness, options, { MOYAI_LITELLM_BASE_URL: gateway, MOYAI_LITELLM_API_KEY: apiKey }) }
  }
}
