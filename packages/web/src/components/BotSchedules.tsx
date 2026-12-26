import React from "react"
import type { Automation, Bot, Session } from "@moyai/shared"
import { CalendarClock, Check, GitPullRequest, Loader2, Pause, Pencil, Play, Plus, Webhook } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { EmptyState, ErrorNotice, ManagementDialog, errorMessage } from "./ManagementUI"
import { AutomationEditor, WebhookCredentials, type WebhookCredential } from "./AutomationEditor"
import { automationScheduleLabel, dateLabel } from "./automationState"
import "./automations.css"

type AutomationList = Awaited<ReturnType<typeof api.listAutomations>>
const automationsKey = ["automations"]

// Bots own scheduled runs, dedicated-webhook one-shot tasks and GitHub event runs.
function belongsToBot(item: Automation, botId: string) {
  return item.botId === botId && (item.triggerType === "cron" || item.webhookProvider === "webhook" || item.webhookProvider === "github")
}

export function BotSchedules({ scopedBot, sessions = [], onOpenSession }: {
  scopedBot: Bot
  sessions?: Session[]
  onOpenSession: (id: string) => void
}) {
  const queryClient = useQueryClient()
  const automations = useQuery({ queryKey: automationsKey, queryFn: ({ signal }) => api.listAutomations(signal) })
  const [notice, setNotice] = React.useState("")
  const [editor, setEditor] = React.useState<{ item?: Automation }>()
  const [removing, setRemoving] = React.useState<Automation>()
  const [history, setHistory] = React.useState<Automation>()
  const [credentials, setCredentials] = React.useState<WebhookCredential>()

  React.useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(""), 3500)
    return () => clearTimeout(timer)
  }, [notice])

  // Every write ends here: it shows its own response at once, even before the first list has loaded, then
  // refetches the list. That refetch replaces a list request still in flight, so a response that started
  // before the write never lands after it.
  function applyWrite(change: (list: Automation[]) => Automation[]) {
    queryClient.setQueryData<AutomationList>(automationsKey, list => ({ ...list, automations: change(list?.automations ?? []) }))
    void queryClient.invalidateQueries({ queryKey: automationsKey })
    if (rowAction.isError) rowAction.reset()
  }
  function openEditor(item?: Automation) {
    setNotice("")
    setEditor({ item })
  }
  const loading = automations.isPending
  const items = React.useMemo(
    () => (automations.data?.automations ?? []).filter(item => belongsToBot(item, scopedBot.id)),
    [automations.data, scopedBot.id],
  )
  const timezone = automations.data?.schedulerTimezone ?? ""
  const nextRuns = automations.data?.nextRuns ?? {}

  const rowAction = useMutation({
    mutationFn: async ({ item, action }: { item: Automation; action: "run" | "toggle" }) => {
      if (action === "run") {
        const { sessionId } = await api.runAutomation(item.id)
        if (!sessionId) throw new Error("Task limit reached. Try again when a session finishes.")
        return onOpenSession(sessionId)
      }
      const { automation } = await api.updateAutomation(item.id, { enabled: !item.enabled })
      applyWrite(list => list.map(value => value.id === item.id ? automation : value))
      setNotice(`${item.name} ${automation.enabled ? "resumed" : "paused"}.`)
    },
    onMutate: () => setNotice(""),
  })
  const busy = rowAction.isPending ? rowAction.variables : undefined
  const failure = rowAction.error ?? automations.error
  const error = failure ? errorMessage(failure) : ""
  function onSaved(saved: Automation, credential?: WebhookCredential) {
    if (credential) setCredentials(credential)
    applyWrite(list => list.some(item => item.id === saved.id) ? list.map(item => item.id === saved.id ? saved : item) : [saved, ...list])
    setNotice(`${saved.name} ${editor?.item ? "updated" : "created"}.`)
    setEditor(undefined)
  }
  const removeMutation = useMutation({
    mutationFn: (item: Automation) => api.deleteAutomation(item.id),
    onSuccess: (_removed, item) => {
      applyWrite(list => list.filter(value => value.id !== item.id))
      setRemoving(undefined)
    },
  })
  const removeBusy = removeMutation.isPending
  const removeError = removeMutation.error ? errorMessage(removeMutation.error) : ""

  return <div className="bot-scoped-automations">
    <div className="panel-content">
      <div className="bot-work-heading"><h2>Schedules and webhooks</h2><Button size="sm" disabled={!scopedBot.enabled} onClick={() => openEditor()}><Plus />New trigger</Button></div>
      {error && <ErrorNotice>{error}<Button variant="ghost" onClick={() => { if (rowAction.isError) rowAction.reset(); void automations.refetch() }}>Refresh</Button></ErrorNotice>}
      {notice && <div className="action-toast" role="status"><Check size={16} />{notice}</div>}
      {loading ? <p className="management-muted loading-hint" role="status">Loading triggers…</p>
        : !items.length && !error ? <EmptyState icon={CalendarClock} title="No triggers yet"
          description="Run this bot on a schedule, when a webhook arrives, or on a GitHub event." />
        : <div>{items.map(item => {
          const Icon = item.triggerType === "cron" ? CalendarClock : item.webhookProvider === "github" ? GitPullRequest : Webhook
          const action = busy?.item.id === item.id ? busy.action : undefined
          const toggleLabel = item.enabled ? "Pause" : "Resume"
          return <article className="management-row automation-row" key={item.id}>
            <Icon size={20} aria-hidden />
            <div className="management-row-copy">
              <button onClick={() => openEditor(item)}>{item.name}</button>
              {!item.enabled && <span className="management-status">Paused</span>}
              <p>{[automationScheduleLabel(item), item.triggerType === "cron" && (item.timezone ?? timezone)].filter(Boolean).join(" · ")}</p>
              <details>
                <summary>{item.enabled && nextRuns[item.id] ? `Next ${dateLabel(nextRuns[item.id]!)}`
                  : item.lastRunAt ? `Last run ${dateLabel(item.lastRunAt)}` : "No runs yet"}</summary>
                {item.enabled && nextRuns[item.id] && item.lastRunAt && <small>Last run {dateLabel(item.lastRunAt)}</small>}
                <p>{item.prompt}</p>
              </details>
            </div>
            <div className="management-actions">
              <Button variant="ghost" size="sm" disabled={Boolean(busy) || !scopedBot.enabled} onClick={() => rowAction.mutate({ item, action: "run" })}>
                {action === "run" ? <Loader2 className="spinning" /> : <Play />}Run now
              </Button>
              <Button size="icon" variant="ghost" disabled={Boolean(busy)} title={toggleLabel}
                aria-label={`${toggleLabel} ${item.name}`} onClick={() => rowAction.mutate({ item, action: "toggle" })}>
                {action === "toggle" ? <Loader2 className="spinning" /> : item.enabled ? <Pause /> : <Play />}
              </Button>
              <Button size="icon" variant="ghost" title="Edit trigger" aria-label={`Edit ${item.name}`}
                onClick={() => openEditor(item)}><Pencil /></Button>
              <Button variant="ghost" size="sm" onClick={() => setHistory(item)}>View runs</Button>
              <Button variant="ghost" size="sm" onClick={() => { removeMutation.reset(); setRemoving(item) }}>Remove</Button>
            </div>
          </article>
        })}</div>}
    </div>
    {editor && <AutomationEditor noun="trigger" bot={scopedBot} editing={editor.item} onClose={() => setEditor(undefined)} onSaved={onSaved} />}
    {credentials && <WebhookCredentials {...credentials} onClose={() => setCredentials(undefined)} />}
    {history && <ManagementDialog open title={`Runs for ${history.name}`} onOpenChange={open => { if (!open) setHistory(undefined) }}>
      {sessions.some(session => session.automationId === history.id) ? <ul className="bot-work-list">
        {sessions.filter(session => session.automationId === history.id).map(session => <li key={session.id}>
          <span>{dateLabel(session.createdAt)}</span><Button variant="outline" size="sm" onClick={() => onOpenSession(session.id)}>Open session</Button>
        </li>)}</ul> : <p className="management-muted">No runs yet.</p>}
    </ManagementDialog>}
    {removing && <ManagementDialog open title="Remove trigger?" onOpenChange={open => { if (!open && !removeBusy) setRemoving(undefined) }}
      footer={<><Button variant="ghost" disabled={removeBusy} onClick={() => setRemoving(undefined)}>Cancel</Button>
        <Button variant="destructive" disabled={removeBusy} onClick={() => removing && removeMutation.mutate(removing)}>{removeBusy ? "Removing…" : "Remove trigger"}</Button></>}>
      <p>Existing runs will stay in your session history.</p>{removeError && <ErrorNotice>{removeError}</ErrorNotice>}
    </ManagementDialog>}
  </div>
}
