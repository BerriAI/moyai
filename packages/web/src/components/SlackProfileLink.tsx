import React from "react"
import { Slack } from "lucide-react"
import type { SlackProfileLinkPreview } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Initials, MoyaiBrand } from "../brand"
import { clearSlackReturn } from "../routing"
import type { ChatSignInSurface } from "../sessionRoute"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"

const chatNames: Record<ChatSignInSurface, string> = { slack: "Slack", teams: "Microsoft Teams" }

/** Confirms a "sign in to Moyai again" prompt from Slack or another chat app. */
export function SlackSignIn({ token, account, onDone, surface = "slack" }: {
  token: string; account?: string; onDone: () => void; surface?: ChatSignInSurface
}) {
  const [confirmed, setConfirmed] = React.useState<"resuming" | "signed_in">()
  const [error, setError] = React.useState("")
  const name = chatNames[surface]

  React.useEffect(() => {
    const confirm = surface === "slack" ? api.confirmSlackSignIn(token) : api.confirmChatSignIn(surface, token)
    void confirm.then(({ resuming }) => {
      clearSlackReturn()
      setConfirmed(resuming ? "resuming" : "signed_in")
    }).catch(error => setError(errorMessage(error)))
  }, [token, surface])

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
      {error ? <ErrorNotice>{error}</ErrorNotice> : <p role="status">{confirmed === "resuming"
        ? `Moyai is picking up your message. Check ${name} for a reply.`
        : confirmed
          ? `Return to ${name} and resend your message where you first sent it.`
          : `Checking your ${name} connection…`}</p>}
      <div className="slack-confirm-actions">
        <Button onClick={dismiss}>Return to Moyai</Button>
      </div>
    </section>
  </main>
}

function SlackIdentity({ profile }: { profile: SlackProfileLinkPreview }) {
  const [failedAvatar, setFailedAvatar] = React.useState<string>()
  const { avatarUrl, displayName, handle, slackUserId, workspace } = profile
  const name = displayName || handle
  return <div className="slack-identity">
    <div className="slack-portrait" aria-hidden="true">
      {avatarUrl && failedAvatar !== avatarUrl
        ? <img src={avatarUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailedAvatar(avatarUrl)} />
        : name ? <Initials name={name} /> : <Slack size={24} />}
    </div>
    <div>
      <div className="slack-name">
        <strong>{displayName || (handle ? `@${handle}` : workspace)}</strong>
        {handle && displayName && handle !== displayName && <span>@{handle}</span>}
      </div>
      <small>{name ? `${workspace} · ` : "Slack member ID "}<code>{slackUserId}</code></small>
    </div>
  </div>
}

export function SlackProfileLink({ token, account, allowToolChoice, onDone }: {
  token: string; account?: string; allowToolChoice?: boolean; onDone: () => void
}) {
  const [profile, setProfile] = React.useState<SlackProfileLinkPreview>()
  const [busy, setBusy] = React.useState(false)
  const [linked, setLinked] = React.useState<"resuming" | "linked">()
  const [tools, setTools] = React.useState(true)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    let active = true
    void api.previewSlackProfileLink(token).then(profile => {
      if (active) setProfile(profile)
    }).catch(error => {
      if (active) setError(errorMessage(error))
    })
    return () => { active = false }
  }, [token])

  async function link() {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const { resuming } = await api.confirmSlackProfileLink(token, !!allowToolChoice && tools)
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
      <h1>{linked ? "Slack profile linked" : "Link Slack profile"}</h1>
      {linked
        ? <p role="status">{linked === "resuming"
          ? "Commit is picking up your latest request. Check the Slack thread for a reply."
          : "Mention Commit in Slack to start a task. If you sent a command, send it again."}</p>
        : profile
          ? <>
            <SlackIdentity profile={profile} />
            <p>Link this profile to {account ? <strong>{account}</strong> : "your Commit account"}?</p>
            {allowToolChoice && <label className="management-check">
              <input type="checkbox" checked={tools} disabled={busy} onChange={e => setTools(e.target.checked)} />
              Use my tools and skills for my DMs and channel requests
            </label>}
          </>
          : !error && <p role="status">Checking your Slack link…</p>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="slack-confirm-actions">
        <Button variant={linked ? "default" : "ghost"} onClick={dismiss} disabled={busy}>
          {linked ? "Return to Commit" : "Cancel"}
        </Button>
        {!linked && profile && <Button onClick={() => void link()} disabled={busy}>{busy ? "Linking…" : "Link profile"}</Button>}
      </div>
    </section>
  </main>
}
