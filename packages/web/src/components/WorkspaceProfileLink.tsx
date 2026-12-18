import React from "react"
import { MessagesSquare, Slack } from "lucide-react"
import type { ProfilePreview, WorkspaceProvider } from "../v2-api"
import { Button } from "@/components/ui/button"
import { Initials, MoyaiBrand } from "../brand"
import { clearSlackReturn } from "../sessionRoute"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"

export function WorkspaceSignIn({ provider = "slack", token, account, onDone }: { provider?: WorkspaceProvider; token: string; account?: string; onDone: () => void }) {
  const name = provider === "teams" ? "Teams" : "Slack"
  const [confirmed, setConfirmed] = React.useState(false)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    void api.confirmWorkspaceSignIn(provider, token).then(() => {
      clearSlackReturn()
      setConfirmed(true)
    }).catch(error => setError(errorMessage(error)))
  }, [provider, token])

  function dismiss() {
    clearSlackReturn()
    onDone()
  }

  return <main className="center">
    <section className="login slack-confirm">
      <MoyaiBrand />
      <div className="login-heading">
        <h1>{confirmed ? "Signed in to Moyai" : `${name} sign-in`}</h1>
        {account && <p className="muted">{account}</p>}
      </div>
      {error ? <ErrorNotice>{error}</ErrorNotice> : <p role="status">{confirmed
        ? `Return to ${name} and resend your message where you first sent it.`
        : `Checking your ${name} connection…`}</p>}
      <div className="slack-confirm-actions">
        <Button onClick={dismiss}>Return to Moyai</Button>
      </div>
    </section>
  </main>
}

function WorkspaceIdentity({ profile, name }: { profile: ProfilePreview; name: string }) {
  const Icon = name === "Teams" ? MessagesSquare : Slack
  const [failedAvatar, setFailedAvatar] = React.useState<string>()
  const { avatarUrl, displayName, handle, userId, workspace } = profile
  const label = displayName || handle
  return <div className="slack-identity">
    <div className="slack-portrait" aria-hidden="true">
      {avatarUrl && failedAvatar !== avatarUrl
        ? <img src={avatarUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailedAvatar(avatarUrl)} />
        : label ? <Initials name={label} /> : <Icon size={24} />}
    </div>
    <div>
      <div className="slack-name">
        <strong>{displayName || (handle ? `@${handle}` : workspace)}</strong>
        {handle && displayName && handle !== displayName && <span>@{handle}</span>}
      </div>
      <small>{label ? `${workspace} · ` : `${name} member ID `}<code>{userId}</code></small>
    </div>
  </div>
}

export function WorkspaceProfileLink({ provider = "slack", token, account, allowToolChoice, onDone }: {
  provider?: WorkspaceProvider; token: string; account?: string; allowToolChoice?: boolean; onDone: () => void
}) {
  const name = provider === "teams" ? "Teams" : "Slack"
  const [profile, setProfile] = React.useState<ProfilePreview>()
  const [busy, setBusy] = React.useState(false)
  const [linked, setLinked] = React.useState<"resuming" | "linked">()
  const [tools, setTools] = React.useState(true)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    let active = true
    void api.previewProfileLink(provider, token).then(profile => {
      if (active) setProfile(profile)
    }).catch(error => {
      if (active) setError(errorMessage(error))
    })
    return () => { active = false }
  }, [provider, token])

  async function link() {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const { resuming } = await api.confirmProfileLink(provider, token, !!allowToolChoice && tools)
      clearSlackReturn()
      setLinked(resuming ? "resuming" : "linked")
    } catch (error) {
      setError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  function dismiss() {
    clearSlackReturn()
    onDone()
  }

  return <main className="center">
    <section className="login slack-confirm">
      <MoyaiBrand />
      <h1>{linked ? `${name} profile linked` : `Link ${name} profile`}</h1>
      {linked
        ? <p role="status">{linked === "resuming"
          ? `Moyai is picking up your latest request. Check ${name} for a reply.`
          : `Mention Moyai in ${name} to start a task. If you sent a command, send it again.`}</p>
        : profile
          ? <>
            <WorkspaceIdentity name={name} profile={profile} />
            <p>Link this profile to {account ? <strong>{account}</strong> : "your Moyai account"}?</p>
            {allowToolChoice && <label className="management-check">
              <input type="checkbox" checked={tools} disabled={busy} onChange={e => setTools(e.target.checked)} />
              Use my tools and skills for my DMs and channel requests
            </label>}
          </>
          : !error && <p role="status">Checking your {name} link…</p>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="slack-confirm-actions">
        <Button variant={linked ? "default" : "ghost"} onClick={dismiss} disabled={busy}>
          {linked ? "Return to Moyai" : "Cancel"}
        </Button>
        {!linked && profile && <Button onClick={() => void link()} disabled={busy}>{busy ? "Linking…" : "Link profile"}</Button>}
      </div>
    </section>
  </main>
}
