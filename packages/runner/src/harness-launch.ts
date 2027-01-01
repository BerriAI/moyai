import { builtinHarnesses } from "@moyai/core"

const HARNESSES = builtinHarnesses()

/** How to launch an allowed harness command, or nothing when the command is not allowed. */
export function harnessInvocation(command: string): { executable: string; args: string[] } | undefined {
  // A turn names the command to launch, so a registered harness is found by its executable.
  const registered = HARNESSES.list().find(harness => harness.launch.executable === command)
  if (registered) return { executable: registered.launch.executable, args: [...registered.launch.args] }
  // Harnesses that have not moved to the registry yet.
  switch (command) {
    case "claude-agent-acp": return { executable: "claude-agent-acp", args: [] }
    case "codex-acp": return { executable: "codex-acp", args: [] }
    case "hermes": return { executable: "hermes", args: ["acp"] }
    case "agy": return { executable: "agy", args: ["acp"] }
    case "opencode": return { executable: "opencode", args: ["acp"] }
    case "pi-acp": return { executable: "pi-acp", args: [] }
    case "copilot": return { executable: "copilot", args: ["--acp"] }
    case "moyai-custom-acp": return { executable: "moyai-custom-acp", args: [] }
  }
}
