import { profileModelPattern, type Run } from "@moyai/shared"

const maxReasonChars = 300
// The patterns below backtrack, so a huge error must not reach them whole.
const maxErrorChars = 20_000
const maxLineChars = 2_000
const secrets = [
  // The words that follow a scheme's name in prose, as in "Bearer token is missing", are not its credential.
  /\b(?:Bearer|Basic)\s+(?:token\s+)?(?!(?:auth(?:entication|orization)?|tokens?|credentials?|scheme|header|is|was|not|required|missing|invalid|expired)(?![\w~+/=-]|\.\w))[\w.~+/=-]+/gi,
  // A labeled value can hold spaces or a scheme, so the rest of the line goes too. Counts such as "tokens: 210000" stay.
  // Names count when they contain a credential word, apart from error names and ordinary words such as "keyboard".
  // Matching starts only at the beginning of a name, so a long one is scanned once.
  /(?<![\w-])(?![\w-]*(?:error|exception)(?![\w-]))(?!(?:api )?[\w-]*tokens["')\\]*\s*[:=]\s*\d[\d,.]*(?![\w~+/=-]))(?=(?:api )?[\w-]*(?:(?<!mon|don|tur|hoc|joc|whis)key(?!board|word|note|pad|stroke|frame)|token(?!i)|secret(?!ar)|passw(?:or)?d|passphrase|pwd|credential|authorization|cookie|signature))(?:api )?[\w-]+["')\\]*(?:\s+(?:provided|received|used))?\s*[:=].*/gi,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[a-z]-|eyJ|A[KS]IA|AIza)[\w.-]+/gi,
  // Long opaque values, such as key hashes.
  /\b(?=\w*\d)\w{24,}\b/g,
]
// Slack also links bare www addresses and emails.
const links = /\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+|[^\s<>()"']+@[\w-]+\.[\w.-]+/gi
const internalFailure = /^\s*(?:Runner error \(|Checkpoint failed \(|Could not switch harnesses: )/
// Hosts, addresses, file paths, database errors and stack frames describe our own systems, not the turn.
const internals = [
  /\bE(?:CONN[A-Z]+|HOST[A-Z]+|NET[A-Z]+|ADDR[A-Z]+|NOTFOUND|AI_AGAIN|TIMEDOUT|PIPE|NOENT|ACCES|PERM|EXIST|NOTDIR|ISDIR|MFILE|NOSPC|ROFS|BUSY|IO)\b/,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b|\blocalhost\b|\b[\w-]+\.(?:internal|local|svc|cluster)\b/i,
  // API routes such as /v1/chat/completions are not file paths.
  /(?:^|[\s'"`(=:])(?:(?:~|\.{1,2})\/[\w.@-]|\/(?!(?:api|v\d\w*)\/)[\w.@-]+\/[\w.@-])/,
  /\bviolates [\w-]+ (?:\w+ )?constraint\b|\brelation "|\bsyntax error at or near\b|\bSQLSTATE\b|\bdeadlock detected\b/i,
  /\.(?:[cm]?[jt]sx?|py):\d+/,
]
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

/** One line saying why a run failed, safe to post as Slack text. Nothing when only internal diagnostics are left. */
export function failureReason(error: string): string | undefined {
  // Format characters can hide text.
  let line = innermostMessage(error.slice(0, maxErrorChars)).trim().replace(wrappers, "").split(/[\r\n]/, 1)[0].replace(/[\p{C}\s]+/gu, " ").trim()
  // A line this long is a dump, not a reason. Cutting it could hide a diagnostic or split a credential.
  if (line.length > maxLineChars) return
  if (internalFailure.test(error) || internals.some(pattern => pattern.test(line))) return
  line = line.replace(links, "[link]")
  for (const secret of secrets) line = line.replace(secret, "[redacted]")
  // Angle brackets start Slack mentions and links, and "](" joins a Markdown link.
  line = line.replace(/[<>]/g, "").replace(/\](?=\()/g, "] ").trim()
  if (!/[\p{L}\p{N}]/u.test(line.replace(/\[(?:redacted|link)\]/g, ""))) return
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
