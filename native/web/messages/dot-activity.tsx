import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { getDotActivity, type DotActivityView } from "../generated/api"

export function DotActivity() {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<DotActivityView | null>(null)
  const [error, setError] = useState("")
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    setData(null)
    setError("")
    if (!open) return
    const controller = new AbortController()
    void getDotActivity({ signal: controller.signal }).then(({ data: value }) => {
      if (!controller.signal.aborted) setData(value)
    }, reason => {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : "Could not load attention activity.")
    })
    return () => controller.abort()
  }, [open, refresh])
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button variant="ghost" size="sm">Activity</Button></DialogTrigger>
    <DialogContent className="dot-following-dialog">
      <DialogHeader>
        <DialogTitle>Your Dot’s recent checks</DialogTitle>
        <DialogDescription>See what was read, what remains unchecked, and why an update did or didn’t appear.</DialogDescription>
      </DialogHeader>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">Loading attention activity…</p>}
      {data && <>
        {!data.scheduling_available && <p>Scheduled account checks are unavailable on this installation.</p>}
        {data.scheduling_available && !data.schedules.length && <p>No account attention schedule is configured. Enable “Use proactively” on a personal connection.</p>}
        {data.schedules.map(schedule => <div key={schedule.automation_id} className="dot-following-item">
          <h3>{schedule.name}</h3>
          <p>{schedule.state === "pending" ? "Waiting for schedule synchronization" : schedule.state} · {schedule.account_count} accounts enrolled</p>
          {schedule.timings.map((timing, index) => <p className="muted" key={index}>
            {timing.frequency}{timing.run_at ? ` · ${new Date(timing.run_at).toLocaleString()}` : ""}
            {timing.timezone ? ` · ${timing.timezone}` : ""}
          </p>)}
        </div>)}
        <div className="dot-following-items">
          {!data.checks.length && <p>No account checks have run yet.</p>}
          {data.checks.map(check => <article key={check.turn_id} className="dot-following-item">
            <h3>{new Date(check.created_at).toLocaleString()}</h3>
            <p>{check.explanation}</p>
            <p className="muted">{check.status} · {check.coverage === "unknown" ? "Coverage not recorded" : `${check.coverage} coverage`}</p>
            {check.accounts.length > 0 && <ul className="dot-check-accounts">
              {check.accounts.map(account => <li key={account.connection_id}>
                <span>{account.name}</span>
                <span className="muted">{account.read_status === "checked" ? "Read" : account.read_status === "unchanged" ? account.provider === "gmail" ? "No mailbox changes" : "No calendar changes" : account.read_status === "selected" ? "Selected, read not confirmed" : "Read details not recorded"}</span>
              </li>)}
            </ul>}
            {check.deferred_account_count > 0 && <p>{check.deferred_account_count} enrolled accounts deferred to another check.</p>}
            {check.unavailable_account_count > 0 && <p className="muted">Historical account details are unavailable for {check.unavailable_account_count} selected accounts.</p>}
          </article>)}
        </div>
        {data.checks.length > 0 && <p className="muted">Showing up to 10 recent checks. Slack notifications shows external delivery status.</p>}
      </>}
      <div className="dot-following-actions">
        <Button variant="outline" size="sm" disabled={!data && !error} onClick={() => setRefresh(value => value + 1)}>{error ? "Retry" : "Refresh"}</Button>
        <a href="#settings/automations">Manage attention schedule</a>
      </div>
    </DialogContent>
  </Dialog>
}
