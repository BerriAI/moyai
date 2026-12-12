import { useWorkspaceFeatures } from "../workspace-features"
import React, { useEffect, useRef, useState } from "react"
import { ArrowRight, CalendarDays, Check, Github, Gitlab, Link2, Mail } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { csrfToken } from "../api"
import {
  disconnectPersonalConnection, listPersonalConnections, startPersonalConnection, updatePersonalConnectionAttention,
  type PersonalOAuthView,
} from "../generated/api"

const descriptions: Record<PersonalOAuthView["provider"], string> = {
  github: "Read commits, work with issues, and open pull requests as your GitHub account.",
  gitlab: "Read commits, work with issues, and open merge requests as your GitLab account.",
  google_calendar: "Let Moyai read your calendars and help you prepare for upcoming meetings.",
  gmail: "Let Moyai read your email and suggest replies or follow-ups.",
}

function connectedNotice(row: PersonalOAuthView) {
  const destination = row.provider === "github" ? "private chats and linked Slack requests" : "private chats"
  const connected = `${row.name} is connected for ${destination}.`
  if (!row.use_proactively) return connected
  switch (row.attention_status) {
    case "active": return `${connected} Dot attention is active.`
    case "pending": return `${connected} Dot is setting up its next check.`
    case "paused": return `${connected} Dot attention is paused.`
    default: return `${connected} Check its attention status below.`
  }
}

export function PersonalConnections({ userId, individual, children }: { userId: string; individual: boolean; children?: React.ReactNode }) {
  const { automations } = useWorkspaceFeatures()
  const [revision, setRevision] = useState(0)
  const [state, setState] = useState<{ userId: string; rows?: PersonalOAuthView[]; error?: string }>({ userId })
  const [busy, setBusy] = useState<{ provider: PersonalOAuthView["provider"]; action: "connect" | "disconnect" | "attention" } | null>(null)
  const [calendarWrites, setCalendarWrites] = useState<boolean | null>(null)
  const [calendarExisting, setCalendarExisting] = useState<boolean | null>(null)
  const [proactive, setProactive] = useState<Partial<Record<PersonalOAuthView["provider"], boolean>>>({})
  const [disconnect, setDisconnect] = useState<PersonalOAuthView | null>(null)
  const [notice, setNotice] = useState("")
  const generation = useRef(0)
  const pending = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    generation.current++
    setState({ userId }); setDisconnect(null); setBusy(null)
    if (individual) void listPersonalConnections({ signal: controller.signal }).then(
      ({ data }) => { if (!controller.signal.aborted) setState({ userId, rows: data }) },
      () => { if (!controller.signal.aborted) setState({ userId, error: "Your apps could not be loaded. Try again." }) },
    )
    return () => { generation.current++; controller.abort() }
  }, [userId, individual, revision])
  useEffect(() => { setNotice(""); setProactive({}); setCalendarWrites(null); setCalendarExisting(null) }, [userId, individual])
  useEffect(() => {
    const clear = () => {
      generation.current++; setState({ userId }); setDisconnect(null); setNotice("")
      setRevision(value => value + 1)
    }
    window.addEventListener("moyai:access-changed", clear)
    window.addEventListener("moyai:signed-out", clear)
    return () => {
      window.removeEventListener("moyai:access-changed", clear)
      window.removeEventListener("moyai:signed-out", clear)
    }
  }, [userId])
  const rows = state.userId === userId ? state.rows : undefined
  useEffect(() => {
    if (!rows?.some(row => row.attention_status === "pending") || busy !== null) return
    const controller = new AbortController()
    const started = generation.current, auth = csrfToken()
    const timer = window.setTimeout(() => {
      void listPersonalConnections({ signal: controller.signal }).then(
        ({ data }) => {
          if (!controller.signal.aborted && started === generation.current && auth === csrfToken()) {
            setState({ userId, rows: data })
          }
        },
        () => { /* Preserve the saved state; a later visit can retry. */ },
      )
    }, 2000)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [rows, busy, userId])
  const run = async (row: PersonalOAuthView, action: "connect" | "disconnect") => {
    if (pending.current) return
    pending.current = true
    const started = generation.current, auth = csrfToken()
    const current = () => started === generation.current && auth === csrfToken()
    setBusy({ provider: row.provider, action }); setNotice("")
    try {
      if (action === "connect") {
        const { data } = await startPersonalConnection({
          path: { provider: row.provider },
          body: { use_proactively: automations ? proactive[row.provider] ?? row.use_proactively ?? false : row.connected && (row.use_proactively ?? false),
            ...(row.provider === "google_calendar" && (calendarWrites ?? row.calendar_event_writes) ? { calendar_event_writes: true } : {}),
            ...(row.provider === "google_calendar" && (calendarExisting ?? row.calendar_existing_changes) ? { calendar_existing_changes: true } : {}) },
        })
        if (!current()) return
        const destination = new URL(data.url)
        if (destination.protocol !== "https:" || destination.username || destination.password) throw new Error()
        window.location.assign(destination.href)
      } else {
        await disconnectPersonalConnection({ path: { provider: row.provider } })
        if (!current()) return
        setDisconnect(null); setNotice(`${row.name} disconnected.`); setRevision(value => value + 1)
      }
    } catch {
      if (current()) setNotice(`Could not ${action} ${row.name}. Try again.`)
    } finally {
      pending.current = false
      if (current()) setBusy(null)
    }
  }
  const updateAttention = async (row: PersonalOAuthView, enabled: boolean) => {
    if (!row.connected) { setProactive(value => ({ ...value, [row.provider]: enabled })); return }
    if (pending.current) return
    pending.current = true
    const started = generation.current, auth = csrfToken()
    const current = () => started === generation.current && auth === csrfToken()
    setBusy({ provider: row.provider, action: "attention" }); setNotice("")
    try {
      await updatePersonalConnectionAttention({
        path: { provider: row.provider }, body: { revision: row.revision, use_proactively: enabled },
      })
      if (current()) {
        setNotice(enabled ? `Proactive use of ${row.name} is on.` : `Proactive use of ${row.name} is off.`)
        setRevision(value => value + 1)
      }
    } catch {
      if (current()) setNotice(`Could not change proactive use of ${row.name}. Refresh and try again.`)
    } finally {
      pending.current = false
      if (current()) setBusy(null)
    }
  }
  const params = new URLSearchParams(location.search)
  const outcome = params.get("personal_connection")
  const connected = rows?.find(row => row.provider === params.get("provider") && row.connected)
  const callbackNotice = outcome === "success" && connected ? connectedNotice(connected)
    : outcome === "cancelled" ? "Authorization cancelled. Your existing connections are unchanged."
      : outcome === "expired" ? "This authorization request expired or was replaced. Click Connect to try again."
        : outcome === "mcp_failed" ? "GitHub signed you in, but GitHub's tool server rejected the connection. Ask your administrator to check the GitHub app setup, or try again."
          : outcome === "failed" ? "The provider did not confirm authorization. Click Connect to try again." : ""
  return <section className="ns-personal-connections" aria-label="Your apps">
    <h2>Your apps</h2>
    <p className="ns-help">Connect your own account and approve access.{automations && " With “Use proactively” enabled, your Dot checks for useful updates automatically. Background checks only read; changes you request in chat still require approval."}</p>
    {!individual ? <p className="ns-notice">Sign in with your individual work account to connect your apps.</p> : <>
      {(notice || callbackNotice) && <p className="ns-notice" role="status">{notice || callbackNotice}</p>}
      {state.error && <div className="ns-error" role="alert">{state.error} <Button variant="outline" onClick={() => setRevision(value => value + 1)}>Retry</Button></div>}
      {!rows && !state.error && <p role="status">Loading your apps…</p>}
      {rows && <div className="ns-records">{rows.map(row => {
        const Icon = row.provider === "github" ? Github : row.provider === "gitlab" ? Gitlab : row.provider === "gmail" ? Mail : row.provider === "google_calendar" ? CalendarDays : Link2
        const readOnly = row.provider === "gmail" || (row.provider === "google_calendar" && !row.calendar_event_writes && !row.calendar_existing_changes)
        const hasGrant = row.connected || row.reconnect_required
        const connectLabel = hasGrant ? "Reconnect" : "Connect"
        return <article className="ns-record" key={row.provider}>
          <Icon className="ns-record-icon" aria-hidden="true" />
          <div className="ns-record-copy">
            <div className="ns-record-title"><h3>{row.name}</h3>{row.connected && <span className="ns-badge ns-oauth-connected"><Check size={13} aria-hidden="true" />Connected</span>}</div>
            <p>{descriptions[row.provider]}</p>
            {row.provider === "github" && <p className="ns-help">With a GitHub App, you can use repositories that both you and the installation can access. Your organization may require approval or SSO. Slack requests use your verified work email and share results with the conversation.</p>}
            {row.reconnect_required && <p className="ns-notice">Your workspace changed its {row.name} connection. Reconnect to authorize the current app.</p>}
            <small>{row.connected ? readOnly ? "Your account · Read-only access" : "Your account · Changes require your approval" : row.configured ? "Approve access on the provider’s website." : "Not enabled on this Moyai deployment yet. Ask your administrator."}</small>
            {row.provider === "google_calendar" && <div className="ns-google-attention">
              <label htmlFor="personal-calendar-event-writes"><Switch id="personal-calendar-event-writes"
                checked={calendarWrites ?? row.calendar_event_writes ?? false} disabled={busy !== null || !row.configured}
                onCheckedChange={setCalendarWrites} />Allow meeting creation</label>
              <label htmlFor="personal-calendar-existing"><Switch id="personal-calendar-existing"
                checked={calendarExisting ?? row.calendar_existing_changes ?? false} disabled={busy !== null || !row.configured}
                onCheckedChange={setCalendarExisting} />Allow meeting edits and cancellations</label>
              <p className="ns-help">{row.connected ? "Reconnect to apply these choices. " : ""}You review each change before Moyai sends it to Google.</p>
            </div>}
            {automations && typeof row.use_proactively === "boolean" && <div className="ns-google-attention">
              <label htmlFor={`proactive-${row.provider}`}><Switch id={`proactive-${row.provider}`}
                checked={row.connected ? row.use_proactively : proactive[row.provider] ?? row.use_proactively}
                disabled={busy !== null || !row.configured}
                onCheckedChange={enabled => void updateAttention(row, enabled)} />Use proactively</label>
              <p className="ns-help">{!row.connected ? "Dot checks periodically with read-only tools and messages you when useful. You can turn this off at any time."
                : row.attention_status === "active" ? "Included in your Dot’s scheduled attention checks."
                  : row.attention_status === "pending" ? "Saved. Dot is setting up its next check."
                    : row.attention_status === "paused" ? "Saved. Your Dot attention is paused."
                      : row.attention_status === "unavailable" ? "Connected for chat. Background attention is unavailable on this installation."
                        : "Available in chat. Automatic checks are off."}</p>
            </div>}
          </div>
          <div className="ns-row-actions">
            <Button size="sm" variant={row.connected ? "outline" : "default"} disabled={busy !== null || !row.configured}
              aria-label={`${connectLabel} personal ${row.name}`}
              onClick={() => void run(row, "connect")}>{busy?.provider === row.provider && busy.action === "connect" ? "Connecting…" : connectLabel}<ArrowRight aria-hidden="true" /></Button>
            {hasGrant && <Button size="sm" variant="ghost" disabled={busy !== null} aria-label={`Disconnect personal ${row.name}`} onClick={() => setDisconnect(row)}>Disconnect</Button>}
          </div>
        </article>
      })}</div>}
      {children}
    </>}
    {disconnect && <Dialog open onOpenChange={open => { if (!open && !busy) setDisconnect(null) }}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Disconnect {disconnect.name}?</DialogTitle><DialogDescription>Moyai will remove your saved tokens and stop using this account. You can also revoke Moyai in the provider’s settings.</DialogDescription></DialogHeader>
      <div className="ns-dialog-actions"><Button variant="outline" disabled={busy !== null} onClick={() => setDisconnect(null)}>Cancel</Button>
        <Button variant="destructive" disabled={busy !== null} onClick={() => void run(disconnect, "disconnect")}>{busy?.action === "disconnect" ? "Disconnecting…" : "Disconnect account"}</Button></div>
    </DialogContent></Dialog>}
  </section>
}
