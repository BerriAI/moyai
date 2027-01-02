/** The program that speaks ACP over stdio for a harness, and the arguments that start it. */
export type HarnessLaunch = {
  readonly executable: string
  readonly args: readonly string[]
  /** Other names the same program ships under. They launch with the same arguments. */
  readonly aliases?: readonly string[]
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
  /** The process is kept between turns of a session instead of started for each turn. */
  readonly reusable?: boolean
  /** A process can be started before the first turn arrives. */
  readonly prewarm?: boolean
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
      launch: Object.freeze({
        executable: harness.launch.executable, args: Object.freeze([...harness.launch.args]),
        ...(harness.launch.aliases ? { aliases: Object.freeze([...harness.launch.aliases]) } : {}),
      }),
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

/** What the registry reads from one entry of the built-in harness catalog, `harnesses.json`. */
export type HarnessCatalogEntry = {
  readonly id: string
  readonly command: string
  readonly args: readonly string[]
  readonly defaults?: { readonly env?: Readonly<Record<string, string>> }
  readonly commandAliases?: readonly string[]
  readonly reusable?: boolean
  readonly prewarm?: boolean
}

/**
 * A new registry holding one harness for every entry of the built-in catalog.
 * The catalog is the only list of built-in harnesses. The caller passes it in as data,
 * because core imports no other package in this repo. More harnesses register on top.
 */
export function builtinHarnesses(catalog: readonly HarnessCatalogEntry[]): HarnessRegistry {
  const registry = new HarnessRegistry()
  for (const { id, command, args, defaults, commandAliases, reusable, prewarm } of catalog) {
    registry.register({
      id, launch: { executable: command, args, ...(commandAliases?.length ? { aliases: commandAliases } : {}) },
      ...(defaults?.env ? { env: defaults.env } : {}), ...(reusable ? { reusable } : {}), ...(prewarm ? { prewarm } : {}),
    })
  }
  return registry
}
