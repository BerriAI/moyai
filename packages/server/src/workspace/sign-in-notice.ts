import type { GrantStatus } from "../gateway/login.js"

const day = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : undefined)

/**
 * The sign-in prompt for a sender whose profile link is intact but whose
 * account cannot work. When the grant records why it stopped working, the
 * prompt says so, with the last sign-in date, so a re-ask explains itself.
 * A private link lets Moyai confirm the sign-in afterwards. The link is left
 * out of the sentence when a button under it carries the link.
 */
export function signInNotice(
  channelName: string, publicUrl: string, status?: GrantStatus, privateLink?: string, resuming = false, button = false,
): string {
  const linked = `Your ${channelName} profile is still linked.`
  const signIn = button ? "Sign in to Moyai" : `[Sign in to Moyai](<${privateLink}>)`
  const next = resuming ? "and I’ll pick up your message" : "then send your message again"
  const ask = privateLink
    ? `${signIn} with the same account, ${next}. This link expires in five minutes.`
    : `Sign in to Moyai at ${publicUrl} with the same account, then try again.`
  if (!status || status.active) return `${linked} ${ask}`
  const since = day(status.signedInAt)
  const ended = day(status.parkedAt)
  const when = ended ? ` on ${ended}` : ""
  const why = status.reason === "interrupted" ? `a server restart interrupted its renewal${when}`
    : status.reason === "expired" ? `it expired${when}`
      : `the gateway ended it${when}`
  return `${linked} Your sign-in${since ? ` from ${since}` : ""} stopped working because ${why}. ${ask}`
}
