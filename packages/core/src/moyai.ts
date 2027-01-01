import { HarnessRegistry, type HarnessDefinition } from "./harness.js"

/** Where model calls go: a LiteLLM gateway, or a Moyai server that holds one. */
export type MoyaiOptions = { gateway: string; apiKey: string } | { server: string }

export class Moyai {
  /** The harnesses added with `harness()`. Whatever runs the turn reads this to launch them. */
  readonly harnesses = new HarnessRegistry()

  // Nothing reads the options yet. `run()` will, when it lands (#2126).
  constructor(_options: MoyaiOptions) {}

  /** Adds a harness that is not built in. Throws when the id is taken or the definition has no id or executable. */
  harness(definition: HarnessDefinition): this {
    this.harnesses.register(definition)
    return this
  }
}
