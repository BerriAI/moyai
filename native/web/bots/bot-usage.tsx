import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { dollars } from "../analytics/analytics-format"
import { getBotUsage, setBotUsageLimit, type BotUsage, type BotSummary } from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

const usd = (value: string | null) => value === null ? "Not priced" : dollars(Number(value))
const date = (value: string) => new Date(value).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" })
const states = { unlimited: "No limit", available: "Within limit", reached: "Limit reached", awaiting_prices: "Waiting for prices" } satisfies Record<BotUsage["state"], string>

export function BotUsagePage({ bot, onChanged, onAccessLost }: {
  bot: BotSummary; onChanged: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${bot.id}:usage`, async signal => (await getBotUsage({ path: { bot_id: bot.id }, signal })).data)
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const usage = read.data, total = usage.total
  return <div className="bot-usage">
    <ReadNotice error={read.error} retry={read.refresh} />
    <p>Model spending for this bot’s chat, Slack conversations, and every session it starts. Billed to the creator.</p>
    <div className="bot-section-heading"><p>{date(usage.start_at)} – {date(usage.resets_at)} · UTC</p>
      <Button variant="outline" size="sm" onClick={read.refresh}>Refresh usage</Button></div>
    <dl className="bot-usage-totals">
      <div><dt>Recorded model spending</dt><dd>{total.pricing_status === "empty" ? "No requests yet" : usd(total.cost_usd_exact)}</dd></div>
      <div><dt>Model requests</dt><dd>{total.requests.toLocaleString()}</dd></div>
      <div><dt>Priced requests</dt><dd>{total.priced_requests.toLocaleString()} / {total.requests.toLocaleString()}</dd></div>
    </dl>
    {total.cost_usd_exact !== null && <details><summary>Exact recorded amount</summary><p><code>{total.cost_usd_exact} USD</code></p></details>}
    {(usage.in_flight_requests > 0 || usage.unsettled_requests > 0) && <p role="status">
      {usage.in_flight_requests} requests in flight · {usage.unsettled_requests} finished requests awaiting final prices.
      {" "}Recorded spending is incomplete until those prices arrive.
    </p>}
    <div className="bot-usage-limit">
      <div className="bot-section-heading"><h2>Monthly model limit</h2><span className="bot-state" role="status">{states[usage.state]}</span></div>
      <p>New model requests stop once recorded spending reaches this amount. Requests already in flight can finish and exceed it.
        {" "}Unpriced finished requests block further model spending when a limit is set.</p>
      <BudgetForm initial={usage} onChanged={() => { read.refresh(); onChanged() }} onAccessLost={onAccessLost} />
      <p className="bot-hint">Resets {date(usage.resets_at)} at 00:00 UTC. Computer, storage, and connected-service costs are not included.
        {" "}Only the creator and administrators can view usage or change this limit.</p>
    </div>
    {usage.models.length > 0 && <section aria-label="Usage by model">
      <h2>By model</h2>
      <div className="bot-member-list">{usage.models.map(row => <div className="bot-member-row" key={row.model || "unknown"}>
        <div><strong>{row.model || "Unattributed model"}</strong><p>{row.requests} requests · {row.sessions} conversations</p></div>
        <span>{usd(row.cost_usd_exact)}{row.pricing_status !== "priced" && " · Incomplete"}</span>
      </div>)}</div>
    </section>}
    {usage.daily.length > 0 && <details className="bot-usage-days"><summary>Daily spending · UTC</summary>
      <div className="bot-member-list">{usage.daily.map(row => <div className="bot-member-row" key={row.date}>
        <strong>{row.date}</strong><span>{row.total.requests} requests</span><span>{usd(row.total.cost_usd_exact)}</span>
      </div>)}</div>
    </details>}
  </div>
}

function BudgetForm({ initial, onChanged, onAccessLost }: {
  initial: BotUsage; onChanged: () => void; onAccessLost: () => void
}) {
  const [draft, setDraft] = useState({ revision: initial.revision, amount: initial.limit_usd ?? "" })
  const [saved, setSaved] = useState(false), write = useBotWrite(onAccessLost), id = useId()
  const stale = draft.revision !== initial.revision
  const valid = draft.amount === "" || /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/.test(draft.amount)
  return <form className="bot-general-form" onSubmit={event => {
    event.preventDefault()
    if (!valid || stale || !initial.limit_supported) return
    void write.run(() => setBotUsageLimit({ path: { bot_id: initial.bot_id }, body: {
      revision: draft.revision, limit_usd: draft.amount === "" ? null : draft.amount,
    } }), ({ data }) => {
      setDraft({ revision: data.revision, amount: data.limit_usd ?? "" }); setSaved(true); onChanged()
    })
  }}>
    <div className="ns-field">
      <label htmlFor={id}>Limit in USD</label>
      <Input id={id} inputMode="decimal" maxLength={16} placeholder="No limit" value={draft.amount}
        disabled={!initial.limit_supported} aria-describedby={`${id}-hint`} aria-invalid={!valid}
        onChange={event => { setDraft({ ...draft, amount: event.target.value }); setSaved(false) }} />
      <p id={`${id}-hint`} className="bot-hint">Leave blank for no limit. Set 0 to stop new model requests. Up to six decimal places.</p>
    </div>
    {!initial.limit_supported && <p role="status">Spending limits require Moyai’s product inference broker. Usage remains visible.</p>}
    {!valid && <p role="alert">Enter a nonnegative USD amount with up to six decimal places.</p>}
    {stale && <p role="status">This bot changed. Your draft is preserved. <Button type="button" variant="outline" onClick={() => {
      setDraft({ revision: initial.revision, amount: initial.limit_usd ?? "" }); setSaved(false)
    }}>Load latest limit</Button></p>}
    {write.error && <p role="alert">{write.error}</p>}
    <div className="bot-actions"><Button disabled={write.busy || stale || !valid || !initial.limit_supported}>{write.busy ? "Saving…" : "Save limit"}</Button>
      {saved && <span role="status">Saved</span>}</div>
  </form>
}
