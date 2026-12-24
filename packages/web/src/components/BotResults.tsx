import React from "react"
import { Plus } from "lucide-react"
import type { BotWorkOutput, OutcomeDetail, OutcomeSummary, PullRequestRef, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import type { BotChatView } from "./BotChat"
import { ArtifactPanel } from "./ArtifactPanel"
import { tabKey, type ArtifactTab } from "./artifactTabs"
import { BotTaskDialog } from "./BotsPanel"
import { EmptyState, ErrorNotice, errorMessage } from "./ManagementUI"
import { Chart, KIND_LABEL, formatMetric, marksByPoint, shortDate, useOutcomes } from "./OutcomesPanel"
import { PullRequestPanel } from "./PullRequestPanel"
import { changeNumber, pullRequestKey, reviewablePullRequests } from "./pullRequestState"
import { groupBotWork, outcomeProgress, workStatus, type BotWork } from "./botWorkState"

/** One result open beside the chat: a pull request, or a file or preview with its neighbors as tabs. */
export type OpenOutput = { work: BotWork } & (
  | { pullRequest: PullRequestRef; tab?: undefined }
  | { tab: string; tabs: BotWorkOutput[]; pullRequest?: undefined })

const outputId = (workId: string, key: string) => `bot-output-${workId}-${key}`
const title = (work: BotWork) => work.title.replace(/^\[Auto\] /, "")

export function BotResults({ model, session, sessions, onOpenSession, onReview, onOpenOutcome }: {
  model: BotChatView; session: Session; sessions: Session[]; onOpenSession: (id: string) => void
  onReview: (sessionId: string, approvalId: string) => void; onOpenOutcome?: (id: string) => void
}) {
  const { activity, bot, error, select, refresh } = model
  const [task, setTask] = React.useState(false)
  const outcomes = useOutcomes(session.userId)
  const goals = outcomes.outcomes?.filter(outcome => outcome.botId === session.botId) ?? []
  const approvals = activity?.pendingApprovals ?? []
  const asking = new Set(approvals.map(approval => approval.sessionId))
  const { review, working, done } = groupBotWork((activity?.work ?? []).filter(item => !asking.has(item.id)))
  const known = new Set(sessions.map(item => item.id))
  const rows = (work: BotWork[]) => <ul className="bot-work-list">{work.map(item =>
    <WorkRow key={item.id} work={item} onOpenLog={() => onOpenSession(item.id)}
      onOpen={output => output.tab && !known.has(item.id) ? onOpenSession(item.id) : model.setOutput(output)} />)}</ul>
  return <aside className="bot-work-panel outcomes-panel" aria-label="Results">
    <div className="bot-work-heading"><h2>Results</h2>
      {bot?.enabled && bot.ownerId === session.userId && bot.maxChildSessions > 0 && <Button size="sm" onClick={() => setTask(true)}><Plus />New task</Button>}
    </div>
    {(error || model.botError) && <ErrorNotice>{error ? `Couldn’t load results. ${error}` : model.botError}
      <Button variant="ghost" size="sm" onClick={() => { void refresh(); void model.loadBot() }}>Retry</Button>
    </ErrorNotice>}
    {outcomes.error && <ErrorNotice>Couldn’t load goals. {outcomes.error}
      <Button variant="ghost" size="sm" onClick={() => void outcomes.reload()}>Retry goals</Button>
    </ErrorNotice>}
    {approvals.length > 0 && <Section title="Needs you">
      <ul className="bot-work-list">{approvals.map(approval => <li key={approval.id}>
        <div className="bot-work-row"><div><strong>{approval.summary}</strong><small>{approval.sessionTitle}</small></div>
          <Button variant="outline" size="sm" onClick={() => { select(null); onReview(approval.sessionId, approval.id) }}>Review approval</Button></div>
      </li>)}</ul>
    </Section>}
    {goals.map(goal => <Goal key={goal.id} goal={goal} onOpenSession={onOpenSession} onOpenOutcome={onOpenOutcome} />)}
    {review.length > 0 && <Section title="Ready for review">{rows(review)}</Section>}
    {working.length > 0 && <Section title="In progress">{rows(working)}</Section>}
    {done.length > 0 && <Section title="Finished">{rows(done)}</Section>}
    {!activity && !error && <p className="management-muted" role="status">Loading results…</p>}
    {activity && !activity.workCount && !approvals.length && !goals.length && <EmptyState title="No results yet"
      description={bot?.ownerId === session.userId ? "Message the bot or start a task." : "Message the bot to get started."} />}
    {activity && activity.work.length < activity.workCount && <Button variant="outline" disabled={model.loadingMore} onClick={() => void refresh(true)}>Load more</Button>}
    {task && bot && <BotTaskDialog bot={bot} sessionId={session.id} onClose={() => setTask(false)} onStarted={() => { void refresh() }} />}
  </aside>
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="bot-result-section" aria-label={title}><h3>{title}</h3>{children}</section>
}

function WorkRow({ work, onOpen, onOpenLog }: { work: BotWork; onOpen: (output: OpenOutput) => void; onOpenLog: () => void }) {
  const pullRequests = work.pullRequests ?? []
  const outputs = work.outputs ?? []
  return <li>
    <div className="bot-work-row"><div><strong>{title(work)}</strong>
      <small data-status={work.status}>{workStatus[work.status]}{work.updatedAt && ` · ${shortDate(work.updatedAt)}`}</small></div></div>
    {work.result && <p>{work.result}</p>}
    <div className="bot-outputs">
      {reviewablePullRequests(pullRequests).map((pr, index) => <button key={pullRequestKey(pr)} id={outputId(work.id, pullRequestKey(pr))}
        onClick={() => onOpen({ work, pullRequest: pr })}>
        {pr.repository.split("/").at(-1)}{changeNumber(pr.repository, pr.number)} {pullRequests[index].status}</button>)}
      {outputs.map(output => <button key={tabKey(output)} id={outputId(work.id, tabKey(output))}
        onClick={() => onOpen({ work, tab: tabKey(output), tabs: outputs })}>
        {output.kind === "preview" ? `Preview: ${output.name}` : output.name}</button>)}
      <button className="bot-log" aria-label={`Full log: ${title(work)}`} onClick={onOpenLog}>Full log</button>
    </div>
  </li>
}

function Goal({ goal, onOpenSession, onOpenOutcome }: {
  goal: OutcomeSummary; onOpenSession: (id: string) => void; onOpenOutcome?: (id: string) => void
}) {
  const [detail, setDetail] = React.useState<OutcomeDetail>()
  const [error, setError] = React.useState("")
  const [selected, setSelected] = React.useState<string>()
  React.useEffect(() => {
    let active = true
    const load = () => api.outcome(goal.id).then(next => { if (active) { setDetail(next); setError("") } })
      .catch(cause => { if (active) setError(errorMessage(cause)) })
    void load()
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load() }, 30_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [goal.id])
  const metrics = detail?.data.metrics ?? []
  const metric = metrics.find(item => item.isPrimary) ?? metrics[0]
  const state = detail?.outcome.state ?? goal.state
  const progress = outcomeProgress(state, metric)
  const first = metric?.points[0], last = metric?.points.at(-1)
  const feed = detail?.feed ?? []
  // Posts about this number, plus wins, explain why the line moved. Older posts than the chart have nowhere to sit.
  const marks = feed.filter(post => first && post.createdAt.slice(0, 10) >= first.date.slice(0, 10)
    && (post.kind === "win" || (post.metricId !== null && post.metricId === metric?.id)))
    .map(post => ({ id: post.id, date: post.createdAt.slice(0, 10), label: `${KIND_LABEL[post.kind]}, ${shortDate(post.createdAt)}: ${post.text}` }))
  // Keep the chosen point, not its posts, so a refresh that adds a post to it shows that one too.
  const group = [...marksByPoint(marks, metric?.points ?? [])].find(([point]) => point.date === selected)?.[1] ?? []
  const chosen = feed.filter(item => group.some(mark => mark.id === item.id))
  const posts = chosen.length ? chosen : feed.slice(0, 1)
  return <section className="bot-result-section bot-goal" aria-label={goal.statement}>
    <h3>Goal</h3>
    <p className="bot-goal-statement">{detail?.outcome.statement ?? goal.statement}</p>
    {error && <ErrorNotice>Couldn’t load this goal. {error}</ErrorNotice>}
    {detail && <>
      <p className="bot-goal-progress"><strong data-tone={progress.tone}>{progress.label}</strong>
        {metric && last && <span> {metric.name}: {first !== last && first && `${formatMetric(first.value, metric.unit)} to `}<b>{formatMetric(last.value, metric.unit)}</b>
          {first !== last && first && ` since ${shortDate(first.date)}`}{metric.target != null && `, target ${formatMetric(metric.target, metric.unit)}`}</span>}
      </p>
      {metric && metric.points.length > 1 && <Chart metrics={[metric]} kind="line" width={440} height={170}
        marks={marks} selectedPoint={selected} onSelectPoint={setSelected} />}
      <div className="bot-goal-posts" aria-live="polite">{posts.map(post => <div key={post.id} className="bot-goal-post">
        <small>{KIND_LABEL[post.kind]} · {shortDate(post.createdAt)}</small><p>{post.text}</p>
        {post.sessionId && <div className="bot-outputs"><button onClick={() => onOpenSession(post.sessionId!)}>See the work</button></div>}
      </div>)}</div>
    </>}
    {onOpenOutcome && <div className="bot-outputs"><button onClick={() => onOpenOutcome(goal.id)}>All updates and dashboards</button></div>}
  </section>
}

export function BotOutputPanel({ model, output, sessions, expanded, onExpand }: {
  model: BotChatView; output: OpenOutput; sessions: Session[]; expanded: boolean; onExpand: (expanded: boolean) => void
}) {
  const [resuming, setResuming] = React.useState(false)
  const { work } = output
  const [opened] = React.useState(output.pullRequest ? pullRequestKey(output.pullRequest) : output.tab)
  const close = () => {
    onExpand(false)
    model.setOutput(undefined)
    requestAnimationFrame(() => document.getElementById(outputId(work.id, opened))?.focus())
  }
  if (output.pullRequest) return <PullRequestPanel sessionId={work.id} pullRequests={reviewablePullRequests(work.pullRequests)}
    selected={output.pullRequest} onSelect={pullRequest => model.setOutput({ work, pullRequest })}
    expanded={expanded} onExpand={onExpand} onClose={close} />
  // Live, so a preview reconnects once its sandbox is back.
  const session = sessions.find(item => item.id === work.id)
  const active = output.tabs.find(tab => tabKey(tab) === output.tab)
  if (!session || !active) return null
  const resume = async (tab: ArtifactTab) => {
    setResuming(true)
    try {
      await api.sendMessage(work.id, `Restart the application for the existing preview named ${JSON.stringify(tab.name)}. Use publish_preview with the same name once it is running.`)
    } catch (cause) {
      model.setError(errorMessage(cause))
      close()
    } finally { setResuming(false) }
  }
  return <div className="artifact-panel-slot">
    <ArtifactPanel session={session} tabs={output.tabs} publications={output.tabs} active={active}
      expanded={expanded} onExpand={() => onExpand(!expanded)} onClose={close}
      onSelect={tab => {
        const tabs = output.tabs.some(open => tabKey(open) === tabKey(tab)) ? output.tabs : [...output.tabs, tab as BotWorkOutput]
        model.setOutput({ work, tab: tabKey(tab), tabs })
      }}
      onRemove={tab => {
        const at = output.tabs.findIndex(open => tabKey(open) === tabKey(tab))
        const tabs = output.tabs.filter(open => tabKey(open) !== tabKey(tab))
        const next = tabKey(tab) === output.tab ? tabs[at] ?? tabs[at - 1] : active
        if (next) model.setOutput({ work, tab: tabKey(next), tabs })
        else close()
      }}
      resumeDisabled={resuming || session.status === "running"} onResume={tab => void resume(tab)} />
  </div>
}
