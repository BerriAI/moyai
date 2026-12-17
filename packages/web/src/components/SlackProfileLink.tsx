import React from "react"
import { Slack } from "lucide-react"
import type { SlackProfileLinkPreview } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Initials, MoyaiBrand } from "../brand"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"

const profileKey = "moyai-slack-profile-link"
const signInKey = "moyai-slack-sign-in"

// Keep the private fragment in this tab through the identity provider redirect.
export function readSlackReturn() {
  const hash = new URLSearchParams(location.hash.slice(1))
  const signIn = hash.get("slack_sign_in")
  const token = signIn || hash.get("slack_profile_link")
  if (token) {
    history.replaceState(history.state, "", location.pathname + location.search)
    try {
      sessionStorage.removeItem(signIn ? profileKey : signInKey)
      sessionStorage.setItem(signIn ? signInKey : profileKey, token)
    } catch {
      // Without storage the link can still work in an authenticated tab.
    }
    return { signIn: !!signIn, token }
  }
  try {
    const pending = sessionStorage.getItem(signInKey)
    if (pending) {
      sessionStorage.removeItem(signInKey)
      if (!new URLSearchParams(location.search).has("signin")) return { signIn: true, token: pending }
    }
    const link = sessionStorage.getItem(profileKey)
    return link ? { signIn: false, token: link } : null
  } catch {
    return null
  }
}

export function SlackSignIn({ token, account, onDone }: { token: string; account?: string; onDone: () => void }) {
  const [confirmed, setConfirmed] = React.useState(false)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    try { sessionStorage.removeItem(signInKey) } catch {}
    void api.confirmSlackSignIn(token).then(() => setConfirmed(true)).catch(error => setError(errorMessage(error)))
  }, [token])

  return <main className="center">
    <section className="login slack-confirm">
      <MoyaiBrand />
      <div className="login-heading">
        <h1>{confirmed ? "Signed in to Moyai" : "Slack sign-in"}</h1>
        {account && <p className="muted">{account}</p>}
      </div>
      {error ? <ErrorNotice>{error}</ErrorNotice> : <p role="status">{confirmed
        ? "Return to Slack and resend your message where you first sent it."
        : "Checking your Slack connection…"}</p>}
      <div className="slack-confirm-actions">
        <Button onClick={onDone}>Return to Moyai</Button>
      </div>
    </section>
  </main>
}

function clearSlackProfileLink() {
  try { sessionStorage.removeItem(profileKey) } catch {}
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
      clearSlackProfileLink()
      setLinked(resuming ? "resuming" : "linked")
    } catch (error) {
      setError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  function dismiss() {
    clearSlackProfileLink()
    onDone()
  }

  return <main className="center">
    <section className="login slack-confirm">
      <MoyaiBrand />
      <h1>{linked ? "Slack profile linked" : "Link Slack profile"}</h1>
      {linked
        ? <p role="status">{linked === "resuming"
          ? "Moyai is picking up your latest request. Check the Slack thread for a reply."
          : "Mention Moyai in Slack to start a task. If you sent a command, send it again."}</p>
        : profile
          ? <>
            <SlackIdentity profile={profile} />
            <p>Link this profile to {account ? <strong>{account}</strong> : "your Moyai account"}?</p>
            {allowToolChoice && <label className="management-check">
              <input type="checkbox" checked={tools} disabled={busy} onChange={e => setTools(e.target.checked)} />
              Use my tools and skills for my DMs and channel requests
            </label>}
          </>
          : !error && <p role="status">Checking your Slack link…</p>}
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
