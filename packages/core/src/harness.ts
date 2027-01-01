/** The program that speaks ACP over stdio for a harness, and the arguments that start it. */
export type HarnessLaunch = {
  readonly executable: string
  readonly args: readonly string[]
}

/**
 * One harness the core can launch. Everything that is particular to a harness belongs on its
 * entry, so adding a harness is one `register` call and never an edit to the code that runs a turn.
 * Today that is how to launch it and the environment it starts with; its sign-in and model rules
 * move here as they leave the runner.
 */
export type HarnessDefinition = {
  readonly id: string
  readonly launch: HarnessLaunch
  /** Environment the harness starts with. The caller's own environment takes precedence. */
  readonly env?: Readonly<Record<string, string>>
}

export class HarnessRegistry {
  readonly #harnesses = new Map<string, HarnessDefinition>()

  /** Adds a harness. An id names one harness, so registering it twice is an error, not a replacement. */
  register(harness: HarnessDefinition): this {
    if (!harness.id) throw new Error("A harness needs an id")
    if (!harness.launch.executable) throw new Error(`Harness '${harness.id}' needs an executable to launch`)
    if (this.#harnesses.has(harness.id)) throw new Error(`Harness '${harness.id}' is already registered`)
    // A copy, so later changes to the caller's object cannot change what launches.
    this.#harnesses.set(harness.id, Object.freeze({
      ...harness,
      launch: Object.freeze({ executable: harness.launch.executable, args: Object.freeze([...harness.launch.args]) }),
      ...(harness.env ? { env: Object.freeze({ ...harness.env }) } : {}),
    }))
    return this
  }

  get(id: string): HarnessDefinition | undefined {
    return this.#harnesses.get(id)
  }

  /** Every registered harness, in the order it was registered. */
  list(): HarnessDefinition[] {
    return [...this.#harnesses.values()]
  }
}

/**
 * A new registry holding the harnesses Moyai ships.
 * The rest still launch from the runner's own list until they move here.
 */
export function builtinHarnesses(): HarnessRegistry {
  return new HarnessRegistry()
    .register({ id: "claude-code", launch: { executable: "claude-code-acp", args: [] } })
}
