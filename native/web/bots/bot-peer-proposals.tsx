import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  decideBotPeerProposal, listBotPeerProposals,
  type BotPeerProposal, type BotPeerProposalDecision, type BotSummary,
} from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

export function BotPeerProposals({ bot, onSaved, onAccessLost }: {
  bot: BotSummary; onSaved: () => void; onAccessLost: () => void
}) {
  const [before, setBefore] = useState<number>()
  const read = useBotRead(`${bot.id}:peer-proposals:${before ?? ""}`, async signal => (
    await listBotPeerProposals({ path: { bot_id: bot.id }, query: { before, limit: 20 }, signal })
  ).data, { clearOnError: true })
  return <section aria-label="Bot connection proposals" className="bot-peer-section">
    <div className="bot-section-heading"><div><h2>Bot connection proposals</h2>
      <p>Review requests suggested in chat before sharing them with another bot’s reviewers.</p></div>
      <Button variant="outline" onClick={read.refresh}>Refresh connection proposals</Button></div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {!read.data.proposals.length && <p>No connection proposals to review.</p>}
      {read.data.proposals.map(proposal => <PeerProposal key={proposal.id} bot={bot} proposal={proposal}
        onSaved={() => { read.refresh(); onSaved() }}
        onAccessLost={() => { read.clear(); onAccessLost() }} />)}
      {(before !== undefined || read.data.next_before !== null) && <div className="bot-actions">
        {before !== undefined && <Button variant="outline" onClick={() => setBefore(undefined)}>Newest proposals</Button>}
        {read.data.next_before !== null && <Button variant="outline" onClick={() => setBefore(read.data!.next_before ?? undefined)}>Older proposals</Button>}
      </div>}
    </>}
  </section>
}

function PeerProposal({ bot, proposal, onSaved, onAccessLost }: {
  bot: BotSummary; proposal: BotPeerProposal; onSaved: () => void; onAccessLost: () => void
}) {
  const id = useId(), write = useBotWrite(onAccessLost)
  const [ack, setAck] = useState(false), [settled, setSettled] = useState<BotPeerProposal | null>(null)
  const value = settled ?? proposal, pending = value.state === "pending", request = value.request.action === "request"
  const decide = (decision: BotPeerProposalDecision["decision"]) => void write.run(async () => (
    await decideBotPeerProposal({
      path: { bot_id: bot.id, proposal_id: value.id },
      body: { decision, acknowledge_audience: decision === "approve" && request && ack },
    })
  ).data, result => { setSettled(result); onSaved() })
  return <article className="ns-record" aria-label={`${request ? "Request" : "Cancel"} connection to ${value.request.target_bot_id}`}>
    <div className="ns-record-copy">
      <div className="ns-record-title"><h3>{request ? "Request a bot connection" : "Cancel a connection request"}</h3>
        <span className="ns-badge">{pending ? "Needs approval" : value.state}</span></div>
      <p>Target bot: {value.request.target_bot_id}</p>
      {value.request.reason && <p className="bot-inbox-summary" tabIndex={0} aria-label="Proposed connection note">{value.request.reason}</p>}
      <p>{request
        ? "Sending this request does not grant access. A different person with Can share on the target must approve it."
        : "Cancels the pending request to this bot. Existing grants are not removed."}</p>
      <p className="bot-hint">Expires <time dateTime={value.expires_at}>{new Date(value.expires_at).toLocaleString()}</time>. Changes and restarts require a new proposal.</p>
      <p role="status">{value.reason}</p>
      {pending && <>
        {request && <div className="bot-permission-option bot-sharing-ack">
          <Checkbox id={`${id}-ack`} checked={ack} onCheckedChange={checked => setAck(checked === true)} />
          <label htmlFor={`${id}-ack`}>I agree to share {bot.name}, its audience counts, my name, sign-in account and this note with the target’s reviewers. If approved, everyone who can use {bot.name}, now or later and through other bots, can reach the target’s web history and granted resources.</label>
        </div>}
        <div className="bot-actions">
          <Button disabled={write.busy || (request && !ack)} onClick={() => decide("approve")}>{request ? "Send exact request" : "Cancel target request"}</Button>
          <Button variant="outline" disabled={write.busy} onClick={() => decide("decline")}>Decline proposal</Button>
        </div>
      </>}
      {write.error && <p role="alert">{write.error} <Button variant="outline" size="sm" onClick={onSaved}>Refresh proposal</Button></p>}
    </div>
  </article>
}
