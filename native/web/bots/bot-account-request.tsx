import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { decideBotAccountRequest, listBotConnections, type PendingRequests } from "../generated/api"
import { csrfToken } from "../api"
import { BotConnectionForm } from "./bot-connection-form"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

type AccountRequestProps = {
  request: NonNullable<PendingRequests["account_request"]>
  botId: string; userId: string; sessionId: string; turnId: string; toolCallId: string
  submitted: boolean; onAccepted: () => void; onDone: () => Promise<void>
}

export function BotAccountRequest(props: AccountRequestProps) {
  const { request, botId, sessionId, turnId, toolCallId, submitted, onAccepted, onDone } = props
  const [review, setReview] = useState(false), [decided, setDecided] = useState(false)
  const [refreshError, setRefreshError] = useState(""), [accessLost, setAccessLost] = useState(false)
  const live = useRef(true), auth = useRef(csrfToken())
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  const current = () => live.current && auth.current === csrfToken()
  const refresh = async () => {
    setRefreshError("")
    try { await onDone() }
    catch { if (current()) setRefreshError("The request could not be refreshed. Refresh to check its current state.") }
  }
  const lost = () => { setAccessLost(true); setReview(false); void refresh() }
  const write = useBotWrite(lost, () => { void refresh() })
  const accepted = () => { setDecided(true); setReview(false); onAccepted(); void refresh() }
  if (submitted || decided || accessLost) return <div className="pending" role="status">
    <p>{accessLost ? "Your access changed. Refresh to check this request." : "Decision sent."}</p>
    {refreshError && <p role="alert">{refreshError}</p>}
    <Button type="button" variant="outline" onClick={() => void refresh()}>Refresh request</Button>
  </div>
  return <section className="pending" aria-label="Account access requested">
    <h3>Account access requested</h3><p>{request.provider} · {request.reason}</p>
    <p>Review and explicitly grant access, or decline. A chat message does not grant access.</p>
    <div className="bot-actions">
      <Button type="button" disabled={write.busy} onClick={() => setReview(true)}>Review account access</Button>
      <Button type="button" variant="outline" disabled={write.busy || review} onClick={() => void write.run(() =>
        decideBotAccountRequest({ path: { bot_id: botId, session_id: sessionId, turn_id: turnId },
          body: { action: "decline", tool_call_id: toolCallId } }), accepted)}>Decline</Button>
    </div>
    {write.error && <p role="alert">{write.error}</p>}
    {refreshError && <p role="alert">{refreshError}</p>}
    <Dialog open={review} onOpenChange={setReview}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Give personal read access</DialogTitle>
        <DialogDescription>Review a private {request.provider} account you own for this request.</DialogDescription></DialogHeader>
      {review && <AccountReview {...props} onSaved={accepted} onClose={() => setReview(false)} onAccessLost={lost} />}
    </DialogContent></Dialog>
  </section>
}

function AccountReview({ request, botId, userId, sessionId, turnId, toolCallId, onSaved, onClose, onAccessLost }: AccountRequestProps & {
  onSaved: () => void; onClose: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${userId}:${botId}:account-request`, async signal =>
    (await listBotConnections({ path: { bot_id: botId }, signal })).data, { poll: false })
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  return <>
    <ReadNotice error={read.error} retry={read.refresh} />
    {read.data.can_give_personal ? <BotConnectionForm access={read.data} userId={userId} personal poll={false}
      eligible={connection => connection.kind === request.provider && (!request.connection_id || connection.id === request.connection_id)}
      onRefresh={read.refresh} onSaved={onSaved} onClose={onClose} onAccessLost={onAccessLost}
      onGrant={body => decideBotAccountRequest({ path: { bot_id: botId, session_id: sessionId, turn_id: turnId },
        body: { ...body, action: "grant", tool_call_id: toolCallId, acknowledge_access: true } })} />
      : <p role="alert">You cannot give personal access to this bot. You can still decline the request.</p>}
  </>
}
