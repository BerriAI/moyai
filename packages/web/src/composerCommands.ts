import type { Mention } from "@moyai/shared"

/**
 * A session command typed into the web composer. Both the `!` and `/`
 * prefixes work here — the web does not have to fight Slack's own slash
 * commands — and `!flag` or `/flag` is parsed separately by feedbackCommand.
 */
export type ComposerCommand =
  | { action: "model"; modelId?: string }
  | { action: "agent"; harnessId?: string; modelId?: string }
  | { action: "pin"; pinned: boolean }
  | { action: "help" }
  | { action: "slack-only"; keyword: string }

const keywords = new Set(["model", "agent", "harness", "help", "commands", "profile", "profiles", "allow", "revoke", "pin", "unpin"])
const slackOnly = new Set(["profile", "profiles", "allow", "revoke"])

/** Resolves a typed agent name against the catalog by id, slug, or display name. */
export function findHarness<H extends { id: string; slug: string; name: string }>(
  harnesses: readonly H[],
  wanted: string,
): H | undefined {
  const lowered = wanted.toLowerCase()
  return harnesses.find(h => [h.id, h.slug, h.name].some(name => name.toLowerCase() === lowered))
}

export const composerCommandHelp = [
  "Composer commands (prefix with ! or /):",
  "!model — show the session’s harness and model · !model <model-id> — use another model from the next turn",
  "!harness — show the current harness and alternatives · !harness <harness> [model-id] — switch harnesses",
  "!pin and !unpin — pin this session in your sidebar, or remove the pin",
  "!flag <what you expected> — flag this session for admin review",
  "!profile, !allow and !revoke manage Slack threads — send them in a Slack thread instead.",
].join("\n")

/**
 * Parses a composer prompt into a session command. Only the keywords above
 * are intercepted, so a prefixed prompt meant for the coding agent (such as
 * /review or a skill invocation) still becomes a turn; a malformed known
 * command shows usage instead of starting one.
 */
export function composerCommand(prompt: string, mentions?: readonly Mention[],
  harnesses?: readonly { id: string; slug: string; name: string }[]): ComposerCommand | undefined {
  const trimmed = prompt.trim()
  const [keyword, ...args] = trimmed.split(/\s+/)
  if (keyword.length < 2 || (keyword[0] !== "!" && keyword[0] !== "/")) return
  const action = keyword.slice(1).toLowerCase()
  if (!keywords.has(action)) return
  // A skill mention at the leading token means a skill with a command's name
  // was picked from the hub, not the command typed.
  const leading = prompt.length - prompt.trimStart().length
  if (mentions?.some(mention => mention.kind === "skill" && mention.start === leading)) return
  if (slackOnly.has(action)) return { action: "slack-only", keyword: action }
  // `/pin the dependency versions` is a prompt for the agent.
  if (action === "pin" || action === "unpin") return args.length ? undefined : { action: "pin", pinned: action === "pin" }
  if (action === "help" || action === "commands") return { action: "help" }
  if (action === "model") {
    return args.length <= 1 ? { action: "model", modelId: args[0] } : { action: "help" }
  }
  // Prefer the full display name before interpreting the last word as a model.
  // Without the catalog, keep the complete argument so the UI can retain the draft for retry.
  if (harnesses?.length === 0 && args.length) return { action: "agent", harnessId: args.join(" ") }
  if (harnesses && args.length >= 2) {
    const full = findHarness(harnesses, args.join(" "))
    if (full) return { action: "agent", harnessId: full.id }
    const target = findHarness(harnesses, args.slice(0, -1).join(" "))
    if (target) return { action: "agent", harnessId: target.id, modelId: args.at(-1) }
  }
  return args.length <= 2 ? { action: "agent", harnessId: args[0], modelId: args[1] } : { action: "help" }
}
