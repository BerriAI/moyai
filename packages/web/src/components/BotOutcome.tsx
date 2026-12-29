import React from "react"
import { X } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { outcomeDay, primaryMetric, type Bot, type OutcomeSummary } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { automationScheduleLabel, relativeTime } from "./automationState"
import { useBotSlack } from "./BotSlack"
import { ErrorNotice, errorMessage } from "./ManagementUI"
import { dailyCounts, lately, outcomeHeadline } from "./outcomeNumbers"
import { Chart } from "./OutcomesPanel"

/** What the bot is for, the one number that shows it, and when it works. */
export function BotOutcome({ bot, outcome, earlier, onClose, onOpenAutomations, onOpenOutcome }: {
  bot: Bot; outcome: OutcomeSummary; earlier: OutcomeSummary[]
  onClose: () => void; onOpenAutomations: () => void; onOpenOutcome: (id: string) => void
}) {
  const detail = useQuery({ queryKey: ["outcome", outcome.id], queryFn: () => api.outcome(outcome.id), refetchInterval: 30_000 })
  const automations = useQuery({ queryKey: ["automations"], queryFn: ({ signal }) => api.listAutomations(signal) })
  const inSlack = !!useBotSlack(bot, !bot.incognito).data?.name
  const data = detail.data?.data
  const today = outcomeDay((detail.data?.outcome ?? outcome).timezone)
  const metric = data && primaryMetric(data)
  const headline = metric && outcomeHeadline(metric, today)
  const others = data?.metrics.filter(item => item !== metric) ?? []
  const works = automations.data?.automations.filter(item => item.botId === bot.id && item.enabled) ?? []
  const older = Boolean(data?.dashboards.length || detail.data?.feed.length)
  const chart = metric?.kind === "count" ? { ...metric, points: dailyCounts(metric.points, today) } : metric
  return <aside className="bot-work-panel outcomes-panel" aria-label="Outcome">
    <div className="bot-work-heading"><h2>Outcome</h2>
      <Button variant="ghost" size="icon-sm" aria-label="Close outcome" onClick={onClose}><X size={16} /></Button></div>
    <section className="bot-outcome-main">
      <p>{detail.data?.outcome.statement ?? outcome.statement}</p>
      {detail.error && <ErrorNotice>{errorMessage(detail.error)}<Button variant="ghost" size="sm" onClick={() => void detail.refetch()}>Retry</Button></ErrorNotice>}
      {headline && <p className="bot-outcome-number"><b>{headline.value}</b> <span>{headline.detail}</span></p>}
      {data && !metric && <p className="management-muted">No number yet. Ask the bot what it should track.</p>}
      {chart && chart.points.length > 1 && <Chart metrics={[chart]} kind={chart.kind === "count" ? "bar" : "line"} width={440} height={180} />}
    </section>
    {others.length > 0 && <section className="bot-outcome-facts"><h3>Last 7 days</h3>
      <dl>{others.map(item => <div key={item.id}><dt>{item.name}</dt><dd>{lately(item, today)}</dd></div>)}</dl></section>}
    {automations.data && <section className="bot-outcome-facts"><h3>When it works</h3>
      {works.length ? <><dl>{works.map(item => {
        const next = automations.data.nextRuns?.[item.id]
        return <div key={item.id}><dt>{item.name}</dt><dd>{automationScheduleLabel(item)}{next && <small>Next {relativeTime(next).replace(/^To/, "to")}</small>}</dd></div>
      })}</dl><button type="button" className="bot-link" onClick={onOpenAutomations}>Open in Automations</button></>
        : <p>{inSlack ? "Whenever someone asks, here or in Slack" : "Whenever you ask"}</p>}</section>}
    {(older || earlier.length > 0) && <section className="bot-outcome-facts"><h3>Earlier</h3>
      {older && <button type="button" className="bot-link" onClick={() => onOpenOutcome(outcome.id)}>Older updates and dashboards</button>}
      {earlier.map(item => <button type="button" key={item.id} className="bot-link" onClick={() => onOpenOutcome(item.id)}>{item.statement}</button>)}</section>}
  </aside>
}
