import { profileModelPattern, type Run } from "@moyai/shared"

const maxReasonChars = 300
const secrets = /\b(Bearer|Basic)\s+[\w.~+/=-]+|\b(?:sk-|gh[pousr]_|github_pat_|xox[a-z]-|eyJ|AKIA)[\w.-]+|(?<=:\/\/)[^\s/@]+@/gi
const wrappers = /^(?:(?:Internal error|Error|API Error|litellm\.\w+|\w+Exception|\w+Error)\s*(?::|-)\s*|(?:HTTP )?[1-5]\d\d\b[\s:-]*)+/i

/** Gateways wrap the provider's JSON in their own, so the innermost message is the one that says what happened. */
function innermostMessage(error: string): string {
  let text = error
  for (let depth = 0; depth < 5; depth++) {
    // The end of the string may be cut off by the runner's length limit.
    const body = /"message"\s*:\s*"((?:[^"\\]|\\.)+)/.exec(text)?.[1]
    if (!body) break
    try { text = JSON.parse(`"${body}"`) as string } catch { break }
  }
  return text
}

/** One line saying why a run failed, safe to post as Slack text. */
export function failureReason(error: string): string | undefined {
  const line = innermostMessage(error).trim().replace(wrappers, "").split(/[\r\n]/, 1)[0]
    .replace(secrets, "[redacted]")
    // Angle brackets start Slack mentions and links. Format characters can hide text.
    .replace(/[<>]/g, "").replace(/[\p{C}\s]+/gu, " ").trim()
  if (!/[\p{L}\p{N}]/u.test(line)) return
  return line.length > maxReasonChars ? line.slice(0, maxReasonChars - 1).trimEnd() + "…" : line
}

/** What the requester reads in Slack when a turn fails, so they need not open the session to learn why. */
export function failureNotice(run: Pick<Run, "error" | "modelId">, botSession: boolean): string | undefined {
  const error = run.error
  if (!error?.trim()) return
  const model = profileModelPattern.test(run.modelId) ? `Model \`${run.modelId}\`` : "This model"
  const recover = botSession ? "Ask the bot owner to choose another model."
    : "The session owner can switch with `!model`, then resend the request."
  if (/\bcredit balance is too low\b|\binsufficient_quota\b|\bexceeded your current quota\b/i.test(error)) {
    return `The task failed: the provider account behind ${model.replace(/^[MT]/, first => first.toLowerCase())} is out of credits. `
      + `An admin needs to add credits. ${recover}`
  }
  if (/\b(?:HTTP|API Error:)\s*(?:400|404)\b/i.test(error)) {
    const rejected = /\b(?:the provided model identifier is invalid|invalid model(?: identifier)?)\b/i.test(error)
      ? "the provider rejected the model identifier"
      : /\b(?:model[ _]not[ _]found|model (?:was not found|does not exist))\b/i.test(error)
        ? "the provider couldn’t find the model" : undefined
    if (rejected) return `${model} can’t be called: ${rejected}. ${recover}`
  }
  const reason = failureReason(error)
  return reason && `The task failed: ${reason}`
}
