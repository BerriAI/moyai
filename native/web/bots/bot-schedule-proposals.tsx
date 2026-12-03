import { useState } from "react"
import { Button } from "@/components/ui/button"
import {
  decideBotScheduleProposal, listBotScheduleProposals,
  type BotScheduleDecision, type BotScheduleProposal, type BotScheduleProposalPage,
} from "../generated/api"
import { automationTiming } from "../automations/automation-helpers.js"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

const actions = {
  create: ["Create", "Saves this schedule paused. Enable it separately when it should run."],
  update: ["Update", "Replaces these instructions and schedules, and pauses future runs. Work already started continues."],
  enable: ["Enable", "Starts future scheduled work using the bot’s current accounts and settings, charged to its creator."],
  pause: ["Pause", "Stops future scheduled work. Work already started continues."],
  retire: ["Remove", "Removes future scheduling and retains its history. Work already started continues."],
} satisfies Record<BotScheduleProposal["request"]["intent"]["action"], [string, string]>

export function BotScheduleProposals({ botId, onSaved, onAccessLost }: {
  botId: string; onSaved: () => void; onAccessLost: () => void
}) {
  const [pages, setPages] = useState(1)
  const read = useBotRead(`${botId}:schedule-proposals:${pages}`, async signal => {
    let result: BotScheduleProposalPage = { proposals: [], next_before: null }
    for (let page = 0; page < pages; page++) {
      const { data } = await listBotScheduleProposals({
        path: { bot_id: botId }, query: { before: result.next_before, limit: 20 }, signal,
      })
      result = { ...data, proposals: [...result.proposals, ...data.proposals] }
      if (data.next_before === null) break
    }
    return result
  }, { clearOnError: true })
  return <section aria-label="Schedule proposals" className="ns-records">
    <div className="ns-toolbar"><h2>Schedule proposals</h2>
      <Button variant="outline" onClick={read.refresh}>Refresh proposals</Button></div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {!read.data.proposals.length && <p className="ns-help">No schedule proposals to review.</p>}
      {read.data.proposals.map(proposal => <ScheduleProposal key={proposal.id} proposal={proposal}
        onSaved={() => { read.refresh(); onSaved() }}
        onAccessLost={() => { read.clear(); onAccessLost() }} />)}
      {read.data.next_before !== null && <Button variant="outline" onClick={() => setPages(value => value + 1)}>Load older proposals</Button>}
    </>}
  </section>
}

function ScheduleProposal({ proposal, onSaved, onAccessLost }: {
  proposal: BotScheduleProposal; onSaved: () => void; onAccessLost: () => void
}) {
  const write = useBotWrite(onAccessLost)
  const [settled, setSettled] = useState<BotScheduleProposal | null>(null)
  const value = settled ?? proposal
  const [label, effect] = actions[value.request.intent.action]
  const pending = value.state === "pending"
  const decide = (decision: BotScheduleDecision["decision"]) => void write.run(async () => (
    await decideBotScheduleProposal({
      path: { bot_id: value.bot_id, proposal_id: value.id }, body: { decision },
    })
  ).data, result => { setSettled(result); onSaved() })
  return <article className="ns-record" aria-label={`${label} ${value.definition.name}`}>
    <div className="ns-record-copy">
      <div className="ns-record-title"><h3>{label} {value.definition.name}</h3>
        <span className="ns-badge">{pending ? "Needs approval" : value.state}</span></div>
      <p>{effect}</p>
      <details><summary>Review exact proposal</summary>
        <p className="bot-inbox-summary" tabIndex={0} aria-label="Proposed instructions">{value.definition.prompt}</p>
        {value.definition.triggers.map(trigger => trigger.schedule && <p key={trigger.id}>{automationTiming(trigger.schedule)}</p>)}
        {value.definition.max_runs_per_hour !== null && <p>At most {value.definition.max_runs_per_hour} runs per hour.</p>}
        <p>Edits need a new proposal. Bot changes and restarts invalidate this proposal.</p>
        <p>Expires <time dateTime={value.expires_at}>{new Date(value.expires_at).toLocaleString()}</time>.</p>
      </details>
      <p role="status">{value.reason}</p>
      {write.error && <p role="alert">{write.error} <Button variant="outline" size="sm" onClick={onSaved}>Refresh proposal</Button></p>}
      {pending && <div className="bot-actions">
        <Button disabled={write.busy} onClick={() => decide("approve")}>Apply exact change</Button>
        <Button variant="outline" disabled={write.busy} onClick={() => decide("decline")}>Decline</Button>
      </div>}
    </div>
  </article>
}
