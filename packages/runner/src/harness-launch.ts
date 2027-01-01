import { access, constants } from "node:fs/promises"
import { delimiter, isAbsolute, join } from "node:path"
import { builtinHarnesses, type HarnessDefinition, type HarnessRegistry } from "@moyai/core"
import { HARNESS_CATALOG } from "@moyai/shared"
import { isEnvironmentSecret } from "./telemetry.js"

/** Every built-in harness, read from the catalog in harnesses.json. */
export const HARNESSES = builtinHarnesses(HARNESS_CATALOG)

/** The registered harness a command launches, or nothing when the command is not allowed. */
export function harnessForCommand(command: string): HarnessDefinition | undefined {
  // A turn names the command to launch, so a registered harness is found by its executable
  // or by another name the catalog gives that executable.
  return HARNESSES.list().find(({ launch }) => launch.executable === command || launch.aliases?.includes(command))
}

/** How to launch an allowed harness command, or nothing when the command is not allowed. */
export function harnessInvocation(command: string): { executable: string; args: string[] } | undefined {
  const registered = harnessForCommand(command)
  if (registered) return { executable: command, args: [...registered.launch.args] }
}

/** Harnesses added with `moyai.harness()`, on top of the built-in ones. */
export type AddedHarnesses = Pick<HarnessRegistry, "get">

function addedHarness(id: string, added: AddedHarnesses | undefined) {
  // A built-in id keeps its built-in launch, so a registration cannot change what it starts.
  return HARNESSES.get(id) ? undefined : added?.get(id)
}

/** How to launch the harness a turn names, or nothing when that launch is not allowed. */
export function harnessLaunch(harness: { id: string; command: string }, added?: AddedHarnesses) {
  const registered = addedHarness(harness.id, added)
  if (!registered) {
    const builtIn = harnessForCommand(harness.command)
    // The catalog's own spelling of the name, so no text from the turn is used as a file path.
    const executable = builtIn && [builtIn.launch.executable, ...(builtIn.launch.aliases ?? [])].find(name => name === harness.command)
    return builtIn && executable ? { executable, args: [...builtIn.launch.args] } : undefined
  }
  const { executable } = registered.launch
  // The turn must name the registered executable, so it cannot swap in another one.
  // A relative path would start from the workspace, which the agent can write to, so it is never allowed.
  if (executable !== harness.command || (!isAbsolute(executable) && /[\\/]/.test(executable))) return undefined
  return { executable: registered.launch.executable, args: [...registered.launch.args] }
}

/** The environment an added harness registered. It applies like a built-in harness's catalog defaults. */
export function addedHarnessEnv(id: string, added?: AddedHarnesses): Readonly<Record<string, string>> {
  return addedHarness(id, added)?.env ?? {}
}

/** The registered values to hide from output and logs, chosen by name like any other environment secret. */
export function addedHarnessSecrets(id: string, added?: AddedHarnesses): string[] {
  return Object.entries(addedHarnessEnv(id, added)).filter(([name, value]) => isEnvironmentSecret(name, value)).map(([, value]) => value)
}

/** Whether the executable can be started: an absolute path, or a command found on PATH. */
export async function isExecutableAvailable(executable: string | undefined): Promise<boolean> {
  if (!executable) return false
  const candidates = isAbsolute(executable) ? [executable]
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => join(dir, executable))
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return true
    } catch {
      // continue checking PATH
    }
  }
  return false
}
