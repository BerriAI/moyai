import type { SlackThreadPage } from "@moyai/shared"

export function accessDenied(error: unknown) {
  return error instanceof Error && "status" in error && [401, 403, 404, 409].includes(Number(error.status))
}

// Serialize reads for one open thread. Changes received mid-page become a
// single follow-up from the earliest changed timestamp, including edits.
export function slackHistory(
  read: (cursor?: string, oldest?: string) => Promise<SlackThreadPage>,
  publish: (page: SlackThreadPage | undefined, failed: boolean) => void,
  signal: AbortSignal,
) {
  let current: SlackThreadPage | undefined
  let pending: { oldest?: string } | undefined
  let reading = false
  let complete = false

  return async function refresh(oldest?: string) {
    if (!pending || !oldest || Number(oldest) < Number(pending.oldest)) pending = { oldest }
    if (reading) return
    reading = true
    while (pending && !signal.aborted) {
      const from = complete ? pending.oldest : undefined
      const initial = !current
      pending = undefined
      // Only full reads include the header label, on their first page. The server omits
      // it when Slack is slow, so keep the known one while the channel is the same.
      const known = current
      let channelName = known?.channelName
      let cursor: string | undefined
      const seen = new Set<string>()
      const users = { ...known?.users }
      const avatars = { ...known?.avatars }
      const messages = new Map(current?.messages.filter(m => from && Number(m.ts) < Number(from)).map(m => [m.ts, m]))
      try {
        do {
          const page = await read(cursor, from)
          if (signal.aborted) return
          if (!cursor && !from) {
            channelName = page.channelName ?? (page.channel === known?.channel ? known.channelName : undefined)
          }
          for (const message of page.messages) messages.set(message.ts, message)
          Object.assign(users, page.users)
          Object.assign(avatars, page.avatars)
          cursor = page.nextCursor
          if (cursor && seen.has(cursor)) throw new Error("Repeated Slack cursor")
          if (cursor) seen.add(cursor)
          // Only the first load renders progressively. A retry after a failed
          // refresh must retain the last good snapshot until all pages arrive.
          if (!cursor || initial) {
            current = { ...page, channelName, turns: page.turns ?? current?.turns,
              users: { ...users }, avatars: { ...avatars }, messages: [...messages.values()] }
            publish(current, false)
          }
        } while (cursor)
        complete = true
      } catch (error) {
        if (signal.aborted) return
        if (accessDenied(error)) current = undefined
        complete = false
        publish(current, true)
      }
    }
    reading = false
  }
}
