import { z } from "zod"
import type { Mention } from "./skills.js"

export const FEEDBACK_EXPECTATIONS_MAX = 4000

export const SessionFeedbackInputSchema = z.object({
  expectations: z.string().trim().min(1).max(FEEDBACK_EXPECTATIONS_MAX),
})

export function feedbackCommand(prompt: string, mentions?: readonly Mention[]): string | undefined {
  const trimmed = prompt.trim()
  const [command] = trimmed.split(/\s/, 1)
  // "feedback" stays as a hidden alias of the documented "flag"; the web
  // composer takes both the ! and / prefixes.
  if (!/^[!/](?:flag|feedback)$/.test(command)) return undefined
  // A skill mention at the leading token means a skill named "flag" or
  // "feedback" was picked from the hub, not the command typed.
  const leading = prompt.length - prompt.trimStart().length
  if (mentions?.some(mention => mention.kind === "skill" && mention.start === leading)) return undefined
  return stripFeedbackQuotes(trimmed.slice(command.length))
}

export function stripFeedbackQuotes(text: string): string {
  const matched = /^(["'“‘])([\s\S]+)(["'”’])$/.exec(text.trim())
  return matched ? matched[2].trim() : text.trim()
}
