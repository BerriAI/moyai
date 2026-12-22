import React from "react"
import { Check, Copy, Download, ExternalLink, Loader2 } from "lucide-react"
import type { TeamsSetupView, TeamsStatus } from "@moyai/shared"
import { ApiError, api } from "../v2-api"
import { Button } from "@/components/ui/button"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import "./integrations.css"

/** A Microsoft Teams-style tile. */
export function TeamsLogo({ size = 20 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <rect width="24" height="24" rx="5" fill="#5B5FC7" />
    <path d="M6.5 7.5h11v2.4h-4.2V18h-2.6V9.9H6.5z" fill="#fff" />
  </svg>
}

const pollMs = 2500

/**
 * "Add to Microsoft Teams": the admin signs in with Microsoft and Moyai creates the
 * bot, publishes the Teams app and saves the credentials. Ends with "Open in Teams".
 */
export function AddToTeams({ revision, onConnected, variant = "default" }: {
  /** The saved Teams settings revision, or null when nothing is saved. */
  revision: string | null
  onConnected: (status: TeamsStatus) => void
  variant?: "default" | "outline"
}) {
  const [view, setView] = React.useState<TeamsSetupView>()
  const [open, setOpen] = React.useState(false)
  const [error, setError] = React.useState("")
  const [copied, setCopied] = React.useState(false)
  const [subscription, setSubscription] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  /** Only the latest start may show its code: an older response belongs to a run the server already replaced. */
  const attempt = React.useRef(0)
  const connected = React.useRef(onConnected)
  connected.current = onConnected
  const state = view?.state

  // Poll while Microsoft sign-in or provisioning is in progress.
  React.useEffect(() => {
    if (!view || (state !== "sign_in" && state !== "working")) return
    let active = true
    const timer = window.setTimeout(() => {
      api.teamsSetup(view.id).then(next => { if (active) setView(next) }).catch(err => {
        if (!active) return
        if (err instanceof ApiError && err.status === 404) setError(err.message)
        else setView({ ...view }) // try again on the next tick
      })
    }, pollMs)
    return () => { active = false; window.clearTimeout(timer) }
  }, [view, state])

  React.useEffect(() => {
    if (view?.state !== "done") return
    // Browsers may block this outside a click; the "Open in Teams" button stays.
    if (view.teamsUrl) window.open(view.teamsUrl, "_blank", "noopener,noreferrer")
  }, [view])

  async function start() {
    setOpen(true)
    setError("")
    setView(undefined)
    setCopied(false)
    const current = ++attempt.current
    setBusy(true)
    try {
      const started = await api.startTeamsSetup(revision)
      if (current === attempt.current) setView(started)
    } catch (err) {
      if (current === attempt.current) setError(errorMessage(err))
    } finally {
      if (current === attempt.current) setBusy(false)
    }
  }

  async function signIn(code: string, url: string) {
    await navigator.clipboard?.writeText(code).then(() => setCopied(true), () => {})
    window.open(url, "_blank", "noopener,noreferrer")
  }

  async function choose(event: React.FormEvent) {
    event.preventDefault()
    if (!view || !subscription || busy) return
    setError("")
    setBusy(true)
    try { setView(await api.chooseTeamsSubscription(view.id, subscription)) } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }

  function close() {
    // An error while working means the run has ended, so there is nothing left to wait for.
    if (state === "working" && !error) return
    attempt.current++
    setBusy(false)
    // Reported on close: the parent may unmount this once Teams is connected, which would hide the install buttons.
    if (view?.state === "done") connected.current(view.status)
    else if (view) void api.cancelTeamsSetup(view.id)
    setOpen(false)
    setView(undefined)
    setError("")
  }

  const title = view?.state === "done" ? "Moyai is ready in Teams" : view?.state === "failed" ? "Microsoft Teams setup stopped" : "Add Moyai to Microsoft Teams"
  return <>
    <Button variant={variant} disabled={busy} onClick={() => void start()}><TeamsLogo size={18} />Add to Microsoft Teams</Button>
    {open && <ManagementDialog open onOpenChange={value => { if (!value) close() }} title={title}
      description={!view && !error ? "Starting Microsoft sign-in…"
        : view?.state === "sign_in" ? "Sign in as a Microsoft 365 admin and approve Moyai for your organization. Moyai creates the bot and adds it to Teams for you."
        : view?.state === "choose_subscription" ? "Azure Bot Service registers the bot in an Azure subscription. The Teams channel is free."
        : view?.state === "working" ? "This usually takes under a minute. Keep this window open."
        : undefined}
      footer={view?.state === "done" ? <>
        {!view.teamsUrl && <Button variant="outline" asChild><a href={api.teamsPackageUrl} download><Download />Download app</a></Button>}
        {view.teamsUrl && <Button asChild><a href={view.teamsUrl} target="_blank" rel="noreferrer"><TeamsLogo size={18} />Open in Teams</a></Button>}
        <Button variant={view.teamsUrl ? "outline" : "default"} onClick={close}>Done</Button>
      </> : view?.state === "failed" || (error && view?.state !== "choose_subscription") ? <Button disabled={busy} onClick={() => void start()}>Start again</Button>
        : view?.state === "choose_subscription" ? <Button type="submit" form="teams-subscription" disabled={!subscription || busy}>Continue</Button>
        : undefined}>
      {view?.state === "sign_in" && <div className="teams-setup-code">
        <span className="management-muted">Your code</span>
        <strong aria-label="Sign-in code">{view.userCode}</strong>
        <Button onClick={() => void signIn(view.userCode, view.verificationUri)}>
          {copied ? <Check /> : <Copy />}Copy code and sign in with Microsoft<ExternalLink />
        </Button>
        <p role="status" className="management-muted"><Loader2 className="spinning" size={14} /> Waiting for you to sign in…</p>
      </div>}
      {view?.state === "choose_subscription" && <form id="teams-subscription" className="management-form" onSubmit={choose}>
        <Field label="Azure subscription">
          <select required value={subscription} onChange={event => setSubscription(event.target.value)}>
            <option value="" disabled>Choose a subscription</option>
            {view.subscriptions.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
      </form>}
      {view?.state === "working" && <p role="status"><Loader2 className="spinning" size={14} /> {view.step}…</p>}
      {view?.state === "done" && <p>{view.teamsUrl
        ? "Moyai is in your organization’s Teams apps. Open it in Teams to add it to a chat or team, then mention @Moyai or send it a direct message."
        : "The bot is connected, but your account can’t add apps to your organization’s Teams catalog. Download the app and upload it in Teams (Apps → Manage your apps → Upload an app), or send it to a Teams admin."}</p>}
      {view?.state === "failed" && <ErrorNotice>{view.error}</ErrorNotice>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>}
  </>
}

/** The Integrations entry point for admins: shown while Teams isn't connected and this server can add it. */
export function TeamsSetupRow({ onConnected }: { onConnected: () => void }) {
  const [status, setStatus] = React.useState<TeamsStatus>()
  React.useEffect(() => {
    let active = true
    void api.teamsStatus().then(s => { if (active) setStatus(s) }).catch(() => {})
    return () => { active = false }
  }, [])
  if (!status?.oneClick || status.revision || status.deployment) return null
  return <section className="management-row integration-access" aria-label="Microsoft Teams">
    <TeamsLogo size={21} />
    <div className="management-row-copy">
      <h2>Microsoft Teams</h2>
      <p>Sign in with Microsoft to add Moyai to your organization’s Teams.</p>
    </div>
    <AddToTeams revision={null} onConnected={onConnected} />
  </section>
}
