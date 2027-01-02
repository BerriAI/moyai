// A small bash policy. It shows how to write a before("tool") rule. It is not a
// security boundary: a pattern cannot see through every way to spell a command.
const RULES = [
  {
    reason: "deletes the root, home or current directory recursively",
    pattern: /\brm\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:-[a-zA-Z-]+\s+)*(?:--\s+)?["']?(?:\/|~|\$HOME|\$\{HOME\}|\.|\*)\/?\*?["']?(?:\s|;|&|\||$)/,
  },
  { reason: "pipes a download into a shell", pattern: /\b(?:curl|wget)\b[^|;&]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/ },
  { reason: "force-pushes", pattern: /\bgit\s+push\b[^;&|]*\s(?:--force(?:-with-lease)?|-[a-zA-Z]*f[a-zA-Z]*)(?:[\s=]|$)/ },
  { reason: "writes to a disk device", pattern: /(?:\bdd\b[^;&|]*\bof=\/dev\/|\bmkfs(?:\.\w+)?\b|>\s*\/dev\/(?:sd|nvme|vd|hd)\w*)/ },
  { reason: "is a fork bomb", pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
]

/** The reason a command is refused, or undefined when the policy allows it. */
export function riskyBashReason(command) {
  return RULES.find(rule => rule.pattern.test(command))?.reason
}

/**
 * The shell command in a tool call, if there is one. Harnesses put it under
 * `command` or `cmd`, as a string or an argv list. The tool payload is not
 * defined yet (#2130), so both `input` and ACP's `rawInput` are read.
 */
export function bashCommand(call) {
  const input = call?.input ?? call?.rawInput
  const value = input?.command ?? input?.cmd
  if (typeof value === "string") return value
  if (Array.isArray(value) && value.every(part => typeof part === "string")) return value.join(" ")
  return undefined
}
