import type { GrantStatus } from "../gateway/login.js"

const day = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : undefined)

/**
 * The sign-in prompt for a sender whose profile link is intact but whose
 * account cannot work. When the grant records why it stopped working, the
 * prompt says so, with the last sign-in date, so a re-ask explains itself.
 * A private link lets Moyai confirm the sign-in afterwards.
 */
function signInNoticeLead(channelName: string, status?: GrantStatus): string {
  const linked = `Your ${channelName} profile is still linked.`
  if (!status || status.active) return linked
  const since = day(status.signedInAt)
  const ended = day(status.parkedAt)
  const when = ended ? ` on ${ended}` : ""
  const why = status.reason === "interrupted" ? `a server restart interrupted its renewal${when}`
    : status.reason === "expired" ? `it expired${when}`
      : `the gateway ended it${when}`
  return `${linked} Your sign-in${since ? ` from ${since}` : ""} stopped working because ${why}.`
}

export function signInNotice(channelName: string, publicUrl: string, status?: GrantStatus, privateLink?: string, resuming = false): string {
  const lead = signInNoticeLead(channelName, status)
  const next = resuming ? "and I’ll pick up your message." : "then send your message again."
  const ask = privateLink
    ? `[Sign in to Moyai](<${privateLink}>) with the same account, ${next} This link expires in five minutes.`
    : `Sign in to Moyai at ${publicUrl} with the same account, then try again.`
  return `${lead} ${ask}`
}

export function signInNoticePrompt(channelName: string, status?: GrantStatus, resuming = false): string {
  const next = resuming ? "and I’ll pick up your message." : "then send your message again."
  return `${signInNoticeLead(channelName, status)} Sign in to Moyai with the same account, ${next} This link expires in five minutes.`
}
