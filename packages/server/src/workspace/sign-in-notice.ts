import type { GrantStatus } from "../gateway/login.js"

const day = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : undefined)

/**
 * The sign-in prompt for a sender whose profile link is intact but whose
 * account cannot work. When the grant records why it stopped working, the
 * prompt says so, with the last sign-in date, so a re-ask explains itself.
 */
export function signInNotice(channelName: string, publicUrl: string, status?: GrantStatus): string {
  const linked = `Your ${channelName} profile is still linked.`
  const ask = `Sign in to Commit at ${publicUrl} with the same account, then try again.`
  if (!status || status.active) return `${linked} ${ask}`
  const since = day(status.signedInAt)
  const ended = day(status.parkedAt)
  const when = ended ? ` on ${ended}` : ""
  const why = status.reason === "interrupted" ? `a server restart interrupted its renewal${when}`
    : status.reason === "expired" ? `it expired${when}`
      : `the gateway ended it${when}`
  return `${linked} Your sign-in${since ? ` from ${since}` : ""} stopped working because ${why}. ${ask}`
}
