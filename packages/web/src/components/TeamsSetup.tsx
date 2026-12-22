import React from "react"
import { Check, Copy, Download, ExternalLink, Loader2 } from "lucide-react"
import type { TeamsSetupView, TeamsStatus } from "@moyai/shared"
import { ApiError, api } from "../v2-api"
import { Button } from "@/components/ui/button"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import "./integrations.css"

export function TeamsLogo({ size = 20 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
    <path d="M20.625 8.127q-.55 0-1.025-.205-.475-.205-.832-.563-.358-.357-.563-.832Q18 6.053 18 5.502q0-.54.205-1.02t.563-.837q.357-.358.832-.563.474-.205 1.025-.205.54 0 1.02.205t.837.563q.358.357.563.837.205.48.205 1.02 0 .55-.205 1.025-.205.475-.563.832-.357.358-.837.563-.48.205-1.02.205zm0-3.75q-.469 0-.797.328-.328.328-.328.797 0 .469.328.797.328.328.797.328.469 0 .797-.328.328-.328.328-.797 0-.469-.328-.797-.328-.328-.797-.328zM24 10.002v5.578q0 .774-.293 1.46-.293.685-.803 1.194-.51.51-1.195.803-.686.293-1.459.293-.445 0-.908-.105-.463-.106-.85-.329-.293.95-.855 1.729-.563.78-1.319 1.336-.756.557-1.67.861-.914.305-1.898.305-1.148 0-2.162-.398-1.014-.399-1.805-1.102-.79-.703-1.312-1.664t-.674-2.086h-5.8q-.411 0-.704-.293T0 16.881V6.873q0-.41.293-.703t.703-.293h8.59q-.34-.715-.34-1.5 0-.727.275-1.365.276-.639.75-1.114.475-.474 1.114-.75.638-.275 1.365-.275t1.365.275q.639.276 1.114.75.474.475.75 1.114.275.638.275 1.365t-.275 1.365q-.276.639-.75 1.113-.475.475-1.114.75-.638.276-1.365.276-.188 0-.375-.024-.188-.023-.375-.058v1.078h10.875q.469 0 .797.328.328.328.328.797zM12.75 2.373q-.41 0-.78.158-.368.158-.638.434-.27.275-.428.639-.158.363-.158.773 0 .41.158.78.159.368.428.638.27.27.639.428.369.158.779.158.41 0 .773-.158.364-.159.64-.428.274-.27.433-.639.158-.369.158-.779 0-.41-.158-.773-.159-.364-.434-.64-.275-.275-.639-.433-.363-.158-.773-.158zM6.937 9.814h2.25V7.94H2.814v1.875h2.25v6h1.875zm10.313 7.313v-6.75H12v6.504q0 .41-.293.703t-.703.293H8.309q.152.809.556 1.5.405.691.985 1.19.58.497 1.318.779.738.281 1.582.281.926 0 1.746-.352.82-.351 1.436-.966.615-.616.966-1.43.352-.815.352-1.752zm5.25-1.547v-5.203h-3.75v6.855q.305.305.691.452.387.146.809.146.469 0 .879-.176.41-.175.715-.48.304-.305.48-.715t.176-.879Z" />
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
