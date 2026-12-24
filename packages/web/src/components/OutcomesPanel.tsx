import React from "react"
import type { Bot, OutcomeDetail, OutcomeMetric, OutcomePanel, OutcomePost, OutcomeSummary } from "@moyai/shared"
import { ArrowLeft, CornerDownRight, Loader2, Pause, Play, Plus, Target, Trash2, Zap } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { EmptyState, ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { Markdown } from "./Markdown"
import "./outcomes.css"

type Tab = "overview" | "dashboards" | "feed" | "sessions"
const SERIES = ["var(--outcome-s1)", "var(--outcome-s2)", "var(--outcome-s3)", "var(--outcome-s4)"]
const CADENCES = [
  ["Every day at 9:00", "0 9 * * *"],
  ["Weekdays at 9:00", "0 9 * * 1-5"],
  ["Every 3 days at 9:00", "0 9 */3 * *"],
  ["Every Monday at 9:00", "0 9 * * 1"],
  ["Every 4 hours", "0 */4 * * *"],
] as const
export const KIND_LABEL: Record<OutcomePost["kind"], string> = { update: "Update", finding: "Finding", blocked: "Blocked", win: "Win", lesson: "Lesson" }
const STATE_LABEL = { active: "Working", paused: "Paused", done: "Done" } as const

function isPercent(unit: string) { return unit.includes("%") || unit.toLowerCase().includes("percent") }

export function formatMetric(value: number | null | undefined, unit = ""): string {
  if (value == null || !Number.isFinite(value)) return "—"
  if (isPercent(unit)) return `${value > 0 ? "+" : ""}${value.toFixed(1)}%`
  const abs = Math.abs(value)
  const suffix = unit && !/^(count|downloads?|#)$/i.test(unit) ? ` ${unit}` : ""
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B${suffix}`
  if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M${suffix}`
  if (abs >= 1e4) return `${(value / 1e3).toFixed(1)}k${suffix}`
  return `${Number.isInteger(value) ? value.toLocaleString() : value.toFixed(2)}${suffix}`
}

// Axis labels sit on round steps, so drop the ".0" and abbreviate thousands too.
function axisLabel(value: number, unit: string) {
  const text = !isPercent(unit) && Math.abs(value) >= 1e3 && Math.abs(value) < 1e4 ? `${Number((value / 1e3).toPrecision(3))}k` : formatMetric(value, unit)
  return text.replace(/\.0(?=\D|$)/, "")
}

function dateTime(value: string) {
  return new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}

export function shortDate(date: string) {
  const value = new Date(date.length === 10 ? `${date}T00:00:00Z` : date)
  return Number.isNaN(value.getTime()) ? date : value.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: date.length === 10 ? "UTC" : undefined })
}

function cadenceLabel(cron: string) {
  return CADENCES.find(([, value]) => value === cron)?.[0] ?? `Custom · ${cron}`
}

// Change vs the previous point: percentage points for % metrics, percent otherwise.
function delta(metric: OutcomeMetric) {
  const [b, a] = metric.points.slice(-2)
  if (!a || !b) return null
  const pct = isPercent(metric.unit)
  const diff = pct ? a.value - b.value : b.value ? (a.value - b.value) / Math.abs(b.value) * 100 : 0
  return { diff, text: `${Math.abs(diff).toFixed(1)}${pct ? " pts" : "%"}`, since: shortDate(b.date) }
}

function Stat({ metric }: { metric?: OutcomeMetric }) {
  if (!metric) return <div className="outcome-stat"><div className="label">No metric yet</div><div className="value">—</div></div>
  const latest = metric.points.at(-1)
  const change = delta(metric)
  return <div className="outcome-stat">
    <div className="label">{metric.name}</div>
    <div className="value">{formatMetric(latest?.value, metric.unit)}</div>
    <div className="delta">
      {change && <><span className={change.diff >= 0 ? "outcome-up" : "outcome-down"}>{change.diff >= 0 ? "▲" : "▼"} {change.text}</span> vs {change.since}</>}
      {metric.target != null && <>{change ? " · " : ""}target {formatMetric(metric.target, metric.unit)}</>}
    </div>
  </div>
}

/** Something that happened on a date, drawn on the first line of the chart. */
export interface ChartMark { id: string; date: string; label: string }

export function Chart({ metrics, kind, lastN, width = 640, height = 210, marks = [], selectedMarks = [], onSelectMarks }: {
  metrics: OutcomeMetric[]; kind: "line" | "bar"; lastN?: number; width?: number; height?: number
  marks?: ChartMark[]; selectedMarks?: string[]; onSelectMarks?: (ids: string[]) => void
}) {
  const [hover, setHover] = React.useState<{ date: string; x: number; y: number } | null>(null)
  const ref = React.useRef<HTMLDivElement>(null)
  // One axis: only metrics that share the first metric's unit are drawn.
  const unit = metrics[0]?.unit ?? ""
  const series = metrics.filter(m => m.unit === unit).slice(0, 4).map((m, i) => ({
    metric: m, color: SERIES[i], points: m.points.slice(-(lastN ?? (kind === "bar" ? 8 : m.points.length))),
  }))
  const dates = [...new Set(series.flatMap(s => s.points.map(p => p.date)))].sort()
  if (!dates.length) return <p className="management-muted">No data yet.</p>
  const values = series.flatMap(s => s.points.map(p => p.value))
  const target = series.length === 1 ? series[0].metric.target : null
  let lo = Math.min(...values, ...(target != null ? [target] : []))
  let hi = Math.max(...values, ...(target != null ? [target] : []))
  if (kind === "bar" || (lo > 0 && !isPercent(unit))) lo = Math.min(0, lo)
  const pad = (hi - lo) * 0.08 || 1
  hi += pad
  if (lo < 0 || (kind === "line" && isPercent(unit))) lo -= pad
  // Snap the axis to round steps so tick labels read 0, 10, 20 rather than 5.7, 13.9.
  const step = niceStep((hi - lo) / 4)
  lo = Math.floor(lo / step) * step
  hi = Math.ceil(hi / step) * step
  const L = 52, R = 14, T = 8, B = 26
  const y = (v: number) => T + (height - T - B) * (1 - (v - lo) / (hi - lo))
  const time = (d: string) => Date.parse(d.length === 10 ? `${d}T00:00:00Z` : d)
  const t0 = time(dates[0]), t1 = time(dates[dates.length - 1])
  const slot = (width - L - R) / dates.length
  const x = kind === "bar"
    ? (d: string) => L + slot * dates.indexOf(d) + slot / 2
    : (d: string) => L + (t1 === t0 ? (width - L - R) / 2 : (time(d) - t0) * (width - L - R) / (t1 - t0))
  const ticks = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, i) => lo + step * i)
  const labelCount = kind === "bar" ? dates.length : Math.max(2, Math.min(6, Math.floor((width - L - R) / 90)))
  const xLabels = kind === "bar"
    ? dates.filter((_, i) => i % Math.ceil(dates.length / 8) === 0)
    : Array.from({ length: labelCount }, (_, i) => new Date(t0 + (t1 - t0) * i / (labelCount - 1)).toISOString().slice(0, 10))
  // Label the target at whichever end the line is further from it.
  const [start, end] = [series[0].points[0], series[0].points.at(-1)]
  const targetLeft = target != null && kind === "line" && start && end && Math.abs(start.value - target) > Math.abs(end.value - target)
  const barWidth = Math.max(4, Math.min(28, (slot - 8) / series.length - 2))

  const move = (event: React.MouseEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    const px = (event.clientX - box.left) * width / box.width
    const nearest = dates.reduce((best, d) => Math.abs(x(d) - px) < Math.abs(x(best) - px) ? d : best, dates[0])
    const host = ref.current!.getBoundingClientRect()
    setHover({ date: nearest, x: event.clientX - host.left + 12, y: event.clientY - host.top - 10 })
  }
  return <>
    {series.length > 1 && <div className="outcome-legend">
      {series.map(s => <span key={s.metric.id}><i style={{ background: s.color }} />{s.metric.name}</span>)}
    </div>}
    <div className="outcome-chart" ref={ref}>
      <svg viewBox={`0 0 ${width} ${height}`} role={marks.length ? "group" : "img"} aria-label={series.map(s => s.metric.name).join(", ")}
        onMouseMove={move} onMouseLeave={() => setHover(null)}>
        {ticks.map(v => <g key={v}>
          <line className="grid" x1={L} x2={width - R} y1={y(v)} y2={y(v)} />
          <text x={L - 8} y={y(v) + 4} textAnchor="end">{axisLabel(v, unit)}</text>
        </g>)}
        {lo < 0 && <line className="grid" x1={L} x2={width - R} y1={y(0)} y2={y(0)} style={{ opacity: 2 }} />}
        {target != null && <>
          <line className="target" x1={L} x2={width - R} y1={y(target)} y2={y(target)} />
          <text className="target-label" x={targetLeft ? L + 4 : width - R} y={y(target) - 5} textAnchor={targetLeft ? "start" : "end"}>target {formatMetric(target, unit)}</text>
        </>}
        {xLabels.map((d, i) => <text key={d + i} x={x(d)} y={height - 6}
          textAnchor={kind === "line" && i === 0 ? "start" : kind === "line" && i === xLabels.length - 1 ? "end" : "middle"}>{shortDate(d)}</text>)}
        {kind === "line" ? series.map(s => {
          const last = s.points.at(-1)
          return <g key={s.metric.id}>
            <path d={s.points.map((p, i) => `${i ? "L" : "M"}${x(p.date).toFixed(1)} ${y(p.value).toFixed(1)}`).join(" ")}
              fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {last && <circle cx={x(last.date)} cy={y(last.value)} r={4} fill={s.color} stroke="var(--ui-background)" strokeWidth={2} />}
          </g>
        }) : dates.map(d => series.map((s, j) => {
          const p = s.points.find(point => point.date === d)
          if (!p) return null
          const x0 = x(d) - series.length * (barWidth + 2) / 2 + j * (barWidth + 2)
          const top = y(Math.max(0, p.value)), bottom = y(Math.min(0, p.value))
          return <rect key={s.metric.id + d} x={x0} y={top} width={barWidth} height={Math.max(1, bottom - top)} rx={4} fill={s.color} />
        }))}
        {kind === "line" && [...marksByPoint(marks, series[0].points)].map(([point, group]) => {
          const label = group.length === 1 ? group[0].label : `${group.length} posts: ${group.map(mark => mark.label).join("; ")}`
          const select = () => onSelectMarks?.(group.map(mark => mark.id))
          return <circle key={point.date} className="mark" cx={x(point.date)} cy={y(point.value)} r={5}
            role="button" tabIndex={0} aria-label={label} aria-pressed={group.some(mark => selectedMarks.includes(mark.id))}
            onClick={select}
            onKeyDown={event => {
              if (event.key !== "Enter" && event.key !== " ") return
              event.preventDefault()
              select()
            }}><title>{label}</title></circle>
        })}
        {hover && <line className="cross" x1={x(hover.date)} x2={x(hover.date)} y1={T} y2={height - B} />}
      </svg>
      {hover && <div className="outcome-tip" style={{ left: hover.x, top: hover.y }}>
        <div className="management-muted">{shortDate(hover.date)}</div>
        {series.map(s => {
          const p = s.points.find(point => point.date === hover.date)
          return p && <div key={s.metric.id}><i style={{ background: s.color }} />{s.metric.name}: <b>{formatMetric(p.value, s.metric.unit)}</b></div>
        })}
      </div>}
    </div>
  </>
}

// Marks share a point when they fall on one day or between two measurements, so each point gets one target.
function marksByPoint(marks: ChartMark[], points: OutcomeMetric["points"]) {
  const groups = new Map<OutcomeMetric["points"][number], ChartMark[]>()
  if (!points.length) return groups
  for (const mark of marks) {
    const distance = (point: OutcomeMetric["points"][number]) => Math.abs(Date.parse(point.date) - Date.parse(mark.date))
    const nearest = points.reduce((best, point) => distance(point) < distance(best) ? point : best)
    groups.set(nearest, [...groups.get(nearest) ?? [], mark])
  }
  return groups
}

function niceStep(raw: number) {
  const power = 10 ** Math.floor(Math.log10(raw))
  const fraction = raw / power
  return (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10) * power
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`
}

// Pack panels into 12-column rows: stats are narrow, charts half width, tables full.
export function layoutPanels(panels: OutcomePanel[]) {
  const out: Array<{ panel: OutcomePanel; span: number }> = []
  let used = 0
  for (const panel of panels) {
    let span = panel.type === "stat" ? 4 : panel.type === "table" ? 12 : 6
    if (used === 4 && panel.type !== "stat" && span === 6) span = 8
    if (used + span > 12) {
      if (out.length) out[out.length - 1].span += 12 - used
      used = 0
      if (span === 8) span = 6
    }
    out.push({ panel, span })
    used = (used + span) % 12
  }
  if (used && out.length) out[out.length - 1].span += 12 - used
  return out
}

function Panel({ panel, span, metrics }: { panel: OutcomePanel; span: number; metrics: Map<string, OutcomeMetric> }) {
  const selected = (panel.metrics ?? []).map(id => metrics.get(id)).filter((m): m is OutcomeMetric => Boolean(m))
  const width = span >= 12 ? 1080 : span >= 8 ? 720 : 520
  return <section className="outcome-card" data-type={panel.type} style={{ "--span": span } as React.CSSProperties} aria-label={panel.title}>
    {panel.type !== "stat" && <h2>{panel.title}</h2>}
    {panel.type === "stat" && (selected.length ? selected.map(m => <Stat key={m.id} metric={m} />) : <Stat />)}
    {(panel.type === "line" || panel.type === "bar") && <Chart metrics={selected} kind={panel.type} lastN={panel.lastN} width={width} />}
    {panel.type === "table" && <table className="outcome-table">
      <thead><tr>{(panel.columns ?? []).map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
      <tbody>{(panel.rows ?? []).map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
    </table>}
    {panel.type === "note" && <div className="outcome-note"><Markdown text={panel.text ?? ""} /></div>}
  </section>
}

function Post({ post, metrics, onOpenSession }: { post: OutcomePost; metrics: Map<string, OutcomeMetric>; onOpenSession: (id: string) => void }) {
  return <article className="outcome-post">
    <header>
      <span className="outcome-kind" data-kind={post.kind}>{KIND_LABEL[post.kind]}</span>
      <span>{dateTime(post.createdAt)}</span>
      {post.metricId && metrics.has(post.metricId) && <span className="mono">{post.metricId}</span>}
    </header>
    <p>{post.text}</p>
    {post.sessionId && <button type="button" onClick={() => onOpenSession(post.sessionId!)}>Open session</button>}
  </article>
}

function Feed({ posts, metrics, onOpenSession, clamp = false }: {
  posts: OutcomePost[]; metrics: Map<string, OutcomeMetric>; onOpenSession: (id: string) => void; clamp?: boolean
}) {
  if (!posts.length) return <p className="management-muted">Nothing posted yet. The bot posts after its first check-in.</p>
  let last = ""
  return <div className={`outcome-feed${clamp ? " outcome-clamp" : ""}`}>
    {posts.map(post => {
      const day = new Date(post.createdAt).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })
      const header = !clamp && day !== last ? <div className="outcome-day">{day}</div> : null
      last = day
      return <React.Fragment key={post.id}>{header}<Post post={post} metrics={metrics} onOpenSession={onOpenSession} /></React.Fragment>
    })}
  </div>
}

function OutcomeView({ id, onBack, onOpenSession }: { id: string; onBack: () => void; onOpenSession: (id: string) => void }) {
  const [detail, setDetail] = React.useState<OutcomeDetail>()
  const [error, setError] = React.useState("")
  const [tab, setTab] = React.useState<Tab>("overview")
  const [dashboard, setDashboard] = React.useState<string>()
  const [kind, setKind] = React.useState<OutcomePost["kind"] | "all">("all")
  const [busy, setBusy] = React.useState("")
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const load = React.useCallback(async () => {
    try { setDetail(await api.outcome(id)); setError("") } catch (err) { setError(errorMessage(err)) }
  }, [id])
  React.useEffect(() => {
    void load()
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load() }, 30_000)
    return () => window.clearInterval(timer)
  }, [load])

  if (error && !detail) return <><button className="outcome-back" onClick={onBack}><ArrowLeft size={14} />All Bots</button><ErrorNotice>{error}</ErrorNotice></>
  if (!detail) return <p className="management-muted" role="status">Loading outcome…</p>
  const { outcome, data, feed, sessions } = detail
  const metrics = new Map(data.metrics.map(m => [m.id, m]))
  const primary = data.metrics.find(m => m.isPrimary) ?? data.metrics[0]
  const current = data.dashboards.find(d => d.id === dashboard) ?? data.dashboards[0]
  const act = async (label: string, action: () => Promise<unknown>) => {
    setBusy(label)
    try { await action(); await load() } catch (err) { setError(errorMessage(err)) } finally { setBusy("") }
  }

  return <>
    <div>
      <button className="outcome-back" onClick={onBack}><ArrowLeft size={14} />All Bots</button>
      <div className="outcome-head">
        <div>
          <h1>{outcome.statement}</h1>
          <p>
            Owned by {detail.botName ?? "a deleted bot"} · {cadenceLabel(outcome.cronExpression)} ({outcome.timezone})
            {detail.nextRunAt && <> · next check-in {dateTime(detail.nextRunAt)}</>}
          </p>
        </div>
        <span className="outcome-state" data-state={outcome.state}>{STATE_LABEL[outcome.state]}</span>
        <Button variant="outline" size="sm" disabled={Boolean(busy) || outcome.state !== "active"}
          onClick={() => void act("run", async () => {
            const started = await api.runOutcome(outcome.id)
            if (started.sessionId) onOpenSession(started.sessionId)
          })}>
          {busy === "run" ? <Loader2 className="spinning" size={14} /> : <Zap size={14} />}Check in now
        </Button>
        <Button variant="outline" size="sm" disabled={Boolean(busy) || outcome.state === "done"}
          onClick={() => void act("state", () => api.updateOutcome(outcome.id, { state: outcome.state === "active" ? "paused" : "active" }))}>
          {outcome.state === "active" ? <><Pause size={14} />Pause</> : <><Play size={14} />Resume</>}
        </Button>
        <Button variant="ghost" size="sm" aria-label="Delete outcome" disabled={Boolean(busy)}
          onClick={() => setConfirmDelete(true)}>
          <Trash2 size={14} />
        </Button>
      </div>
    </div>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <ManagementDialog open={confirmDelete} onOpenChange={next => { if (!next && !busy) setConfirmDelete(false) }}
      title="Delete outcome?" footer={<>
        <Button variant="ghost" disabled={Boolean(busy)} onClick={() => setConfirmDelete(false)}>Cancel</Button>
        <Button variant="destructive" disabled={Boolean(busy)} onClick={() => void (async () => {
          setBusy("delete")
          try { await api.deleteOutcome(outcome.id); onBack() } catch (err) { setError(errorMessage(err)); setBusy(""); setConfirmDelete(false) }
        })()}>
          {busy === "delete" ? "Deleting…" : "Delete outcome"}
        </Button>
      </>}>
      <p>{detail.botName ?? "The bot"} stops checking in, and its metrics, dashboards and feed are removed. Sessions it started are kept.</p>
    </ManagementDialog>
    <div className="outcome-tabs" role="tablist">
      {(["overview", "dashboards", "feed", "sessions"] as const).map(name => <button key={name} role="tab" aria-selected={tab === name} onClick={() => setTab(name)}>
        {name[0].toUpperCase() + name.slice(1)}
        {name === "dashboards" && <span className="count">{data.dashboards.length}</span>}
        {name === "sessions" && <span className="count">{sessions.length}</span>}
      </button>)}
    </div>

    {tab === "overview" && <div className="outcome-grid">
      <div style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
        <section className="outcome-card">
          <h3>Outcome</h3>
          <div className="outcome-statement">{outcome.statement}</div>
          <div className="outcome-stats">
            <Stat metric={primary} />
            <div className="outcome-stat"><div className="label">Feed posts</div><div className="value">{feed.length}</div>
              <div className="delta">{feed[0] ? `last ${shortDate(feed[0].createdAt)}` : "none yet"}</div></div>
            <div className="outcome-stat"><div className="label">Sessions</div><div className="value">{sessions.length}</div>
              <div className="delta">{plural(data.metrics.length, "metric")} · {plural(data.dashboards.length, "dashboard")} built by the bot</div></div>
          </div>
          {primary && <div style={{ marginTop: 14 }}>
            <Chart metrics={[primary]} kind="line" width={700} height={200} />
            <p className="outcome-how">How it's measured, in the bot's words: {primary.howComputed}</p>
          </div>}
          {!primary && <p className="outcome-how">The bot defines its own metrics on its first check-in.{sessions.length ? "" : " Use “Check in now” to start it."}</p>}
        </section>
        {data.dashboards.length > 0 && <section className="outcome-card">
          <h2>Dashboards it maintains</h2>
          <div className="outcome-dashlist">
            {data.dashboards.map(d => <button key={d.id} onClick={() => { setDashboard(d.id); setTab("dashboards") }}>
              <strong>{d.title}</strong><small>{plural(d.panels.length, "panel")} · revision {d.revision} · updated {shortDate(d.updatedAt)}</small>
            </button>)}
          </div>
        </section>}
      </div>
      <section className="outcome-card">
        <h2>Feed</h2>
        <Feed posts={feed.slice(0, 6)} metrics={metrics} onOpenSession={onOpenSession} clamp />
        {feed.length > 6 && <Button variant="ghost" size="sm" onClick={() => setTab("feed")}>See all {feed.length} posts</Button>}
      </section>
    </div>}

    {tab === "dashboards" && (current ? <>
      <div className="outcome-chips">
        {data.dashboards.map(d => <button key={d.id} aria-pressed={d.id === current.id} onClick={() => setDashboard(d.id)}>{d.title}</button>)}
        <span className="management-muted" style={{ marginLeft: "auto" }}>Built and kept up to date by the bot</span>
      </div>
      {current.description && <p className="management-muted">{current.description} · revision {current.revision}, updated {shortDate(current.updatedAt)}</p>}
      <div className="outcome-panels">
        {layoutPanels(current.panels).map(({ panel, span }, i) => <Panel key={i} panel={panel} span={span} metrics={metrics} />)}
      </div>
    </> : <EmptyState icon={Target} title="No dashboards yet" description="The bot builds its own dashboards as it learns what to track." />)}

    {tab === "feed" && <section className="outcome-card">
      <div className="outcome-chips" style={{ marginBottom: 6 }}>
        {(["all", ...new Set(feed.map(p => p.kind))] as const).map(k => <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>
          {k === "all" ? "All" : KIND_LABEL[k]}
        </button>)}
      </div>
      <Feed posts={feed.filter(p => kind === "all" || p.kind === kind)} metrics={metrics} onOpenSession={onOpenSession} />
      <p className="outcome-how">Other sessions and bots can read this feed with the read_feed tool.</p>
    </section>}

    {tab === "sessions" && (sessions.length ? <section className="outcome-card">
      <table className="outcome-sessions">
        <thead><tr><th>Session</th><th>Started</th><th>Status</th></tr></thead>
        <tbody>{sessions.map(s => <tr key={s.id}>
          <td><button onClick={() => onOpenSession(s.id)}>{s.parentSessionId && <CornerDownRight size={13} aria-label="Started by a check-in" />}{s.title || "Untitled session"}</button></td>
          <td className="management-muted">{dateTime(s.createdAt)}</td>
          <td className="management-muted">{s.status}</td>
        </tr>)}</tbody>
      </table>
    </section> : <EmptyState title="No sessions yet" description="Each check-in runs as a normal session and shows up here, along with anything it starts." />)}
  </>
}

export function NewOutcome({ open, botId: initialBotId = "", onOpenChange, onCreated }: {
  open: boolean; botId?: string; onOpenChange: (open: boolean) => void; onCreated: (id: string) => void
}) {
  const [bots, setBots] = React.useState<Bot[]>()
  const [statement, setStatement] = React.useState("")
  const [botId, setBotId] = React.useState(initialBotId)
  const [cron, setCron] = React.useState<string>(CADENCES[0][1])
  const [error, setError] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  React.useEffect(() => {
    if (!open) return
    if (initialBotId) setBotId(initialBotId)
    api.listBots("mine").then(({ bots }) => {
      const usable = bots.filter(bot => bot.enabled)
      setBots(usable)
      setBotId(current => current || usable[0]?.id || "")
    }).catch(err => setError(errorMessage(err)))
  }, [open])
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setSaving(true)
    try {
      const { outcome } = await api.createOutcome({ statement, botId, cronExpression: cron, timezone })
      setStatement("")
      onCreated(outcome.id)
    } catch (err) { setError(errorMessage(err)) } finally { setSaving(false) }
  }
  return <ManagementDialog open={open} onOpenChange={value => { if (!saving) onOpenChange(value) }}
    title="New outcome" description="Say what you want, the way you'd tell a teammate. The bot decides how to measure it and keeps working on it."
    footer={<>
      <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
      <Button type="submit" form="outcome-form" disabled={saving || !statement.trim() || !botId}>
        {saving && <Loader2 className="spinning" size={14} />}Start
      </Button>
    </>}>
    <form id="outcome-form" className="outcome-form" onSubmit={submit}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Field label="Outcome"><textarea required maxLength={2000} placeholder="Increase OSS downloads by 10% month over month"
        value={statement} onChange={event => setStatement(event.target.value)} /></Field>
      <div className="outcome-form-row">
        <Field label="Bot" hint={bots && !bots.length ? "Create a bot first in All Bots." : "Runs with this bot's model, instructions and tools."}>
          <select className="management-input" required value={botId} onChange={event => setBotId(event.target.value)} disabled={!bots?.length}>
            {bots?.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
          </select>
        </Field>
        <Field label="Check in" hint={`Times are ${timezone}.`}>
          <select className="management-input" value={cron} onChange={event => setCron(event.target.value)}>
            {CADENCES.map(([label, value]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
      </div>
    </form>
  </ManagementDialog>
}

// Outcomes live on the bots page: each one is a result a bot owns and reports on.
export function OutcomeDetailPanel({ id, onBack, onOpenSession }: { id: string; onBack: () => void; onOpenSession: (id: string) => void }) {
  return <div className="management-panel outcomes-panel"><div className="panel-content">
    <OutcomeView id={id} onBack={onBack} onOpenSession={onOpenSession} />
  </div></div>
}

export function useOutcomes(accountId: string | undefined) {
  const [outcomes, setOutcomes] = React.useState<OutcomeSummary[]>()
  const [error, setError] = React.useState("")
  const load = React.useCallback(async () => {
    if (!accountId) { setOutcomes([]); return }
    try { setOutcomes((await api.listOutcomes()).outcomes); setError("") } catch (err) { setError(errorMessage(err)) }
  }, [accountId])
  React.useEffect(() => { void load() }, [load])
  return { outcomes, error, reload: load }
}

// A bot's outcomes, shown under its row on the bots page.
export function BotOutcomeRows({ outcomes, onSelect, showBot = false }: {
  outcomes: OutcomeSummary[]; onSelect: (id: string) => void; showBot?: boolean
}) {
  if (!outcomes.length) return null
  return <ul className="bot-outcomes outcomes-panel" aria-label="Outcomes">
    {outcomes.map(outcome => <li key={outcome.id}><button className="bot-outcome" onClick={() => onSelect(outcome.id)}>
      <Target size={14} aria-hidden />
      <span className="bot-outcome-copy">
        <strong>{outcome.statement}</strong>
        <small>{showBot ? `${outcome.botName ?? "Deleted bot"} · ` : ""}{cadenceLabel(outcome.cronExpression)} · {outcome.lastPostAt ? `last post ${shortDate(outcome.lastPostAt)}` : "no posts yet"}</small>
      </span>
      <span className="outcome-metric">{outcome.primary
        ? <><b>{formatMetric(outcome.primary.latest?.value, outcome.primary.unit)}</b>
          {outcome.primary.target != null && <small> / {formatMetric(outcome.primary.target, outcome.primary.unit)}</small>}
          <small className="bot-outcome-metric-name">{outcome.primary.name}</small></>
        : <small>No metric yet</small>}</span>
      <span className="outcome-state" data-state={outcome.state}>{STATE_LABEL[outcome.state]}</span>
    </button></li>)}
  </ul>
}
