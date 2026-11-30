import { useState } from "react"
import { Button } from "@/components/ui/button"
import { ApiError } from "../api"
import { createSessionPeerAnswer, listSessionPeerRequests } from "../generated/api"
import { PendingRequests } from "../messages/pending-requests"
import { ReadNotice, useBotRead } from "./bot-state"

/** The same human answer form, submitted through the original source chat. */
export function BotPeerResponses({ sessionId }: { sessionId: string }) {
  const [before, setBefore] = useState<string>()
  const [submitted, setSubmitted] = useState<Set<string>>(() => new Set())
  const read = useBotRead(`${sessionId}:peer-answers:${before || ""}`, async signal => (
    await listSessionPeerRequests({ path: { session_id: sessionId }, query: { before }, signal })
  ).data, { pollMs: 3000 })
  if (!read.data?.items.length && !read.error && !before && !read.data?.next_before) return null
  return <section aria-label="Replies from connected bots">
    <ReadNotice error={read.error} retry={read.refresh} />
    {read.data?.items.map(item => <div className="pending" key={item.turn_id}>
      <h3>Reply to {item.bot_name}</h3>
      <p>This bot is working on your request through this chat. Your response continues that task.</p>
      {item.blocked_reason && <p role="status">{item.blocked_reason}</p>}
      {item.pending && <PendingRequests pending={item.pending} turnId={item.turn_id} sessionId={sessionId}
        submitted={submitted.has(item.turn_id)}
        onAccepted={() => setSubmitted(previous => new Set([...previous, item.turn_id]))}
        onDone={async () => read.refresh()} onOpenComputer={() => {}}
        submitAnswer={async body => {
          try { await createSessionPeerAnswer({ path: { session_id: sessionId }, body }) }
          catch (error) {
            if (error instanceof ApiError && [401, 403, 404].includes(error.status)) read.clear()
            throw error
          }
        }} />}
    </div>)}
    {(before || read.data?.next_before) && <div className="bot-actions">
      {before && <Button variant="outline" onClick={() => setBefore(undefined)}>Newest requests</Button>}
      {read.data?.next_before && <Button variant="outline" onClick={() => setBefore(read.data?.next_before || undefined)}>Older requests</Button>}
    </div>}
  </section>
}
