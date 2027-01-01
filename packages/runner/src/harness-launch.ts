import { builtinHarnesses, type HarnessDefinition } from "@moyai/core"
import { HARNESS_CATALOG } from "@moyai/shared"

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
