import type { WorkspaceThreadPage } from "@moyai/shared"

export function accessDenied(error: unknown) {
  return error instanceof Error && "status" in error && [401, 403, 404, 409].includes(Number(error.status))
}

// Serialize reads for one open thread. Changes received mid-page become a
// single follow-up from the earliest changed timestamp, including edits.
export function workspaceHistory(
  read: (cursor?: string, oldest?: string) => Promise<WorkspaceThreadPage>,
  publish: (page: WorkspaceThreadPage | undefined, failed: boolean) => void,
  signal: AbortSignal,
) {
  let current: WorkspaceThreadPage | undefined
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
      let cursor: string | undefined
      const seen = new Set<string>()
      const messages = new Map(current?.messages.filter(m => from && Number(m.ts) < Number(from)).map(m => [m.ts, m]))
      try {
        do {
          const page = await read(cursor, from)
          if (signal.aborted) return
          for (const message of page.messages) messages.set(message.ts, message)
          cursor = page.nextCursor
          if (cursor && seen.has(cursor)) throw new Error("Repeated Slack cursor")
          if (cursor) seen.add(cursor)
          // Only the first load renders progressively. A retry after a failed
          // refresh must retain the last good snapshot until all pages arrive.
          if (!cursor || initial) {
            current = { ...page, turns: page.turns ?? current?.turns, messages: [...messages.values()] }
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
