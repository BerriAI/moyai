import { builtinHarnesses } from "@moyai/core"
import { DEFAULT_HARNESSES } from "@moyai/shared"

/** Every built-in harness, read from the catalog in harnesses.json. */
export const HARNESSES = builtinHarnesses(DEFAULT_HARNESSES)

/** How to launch an allowed harness command, or nothing when the command is not allowed. */
export function harnessInvocation(command: string): { executable: string; args: string[] } | undefined {
  // A turn names the command to launch, so a registered harness is found by its executable.
  const registered = HARNESSES.list().find(harness => harness.launch.executable === command)
  if (registered) return { executable: registered.launch.executable, args: [...registered.launch.args] }
  // Claude Code's adapter under its upstream name, which the catalog does not list.
  if (command === "claude-agent-acp") return { executable: command, args: [] }
}
