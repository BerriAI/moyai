import React from "react"
import { User } from "lucide-react"
import type { SlackProfileLinkPreview } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { MoyaiBrand } from "../brand"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"

const storageKey = "moyai-slack-profile-link"

export function readSlackProfileLink() {
  const token = new URLSearchParams(location.hash.slice(1)).get("slack_profile_link")
  try {
    if (!token) return sessionStorage.getItem(storageKey)
    sessionStorage.setItem(storageKey, token)
  } catch {
    // This tab may not have browser storage.
  }
  if (token) history.replaceState(history.state, "", location.pathname + location.search)
  return token
}

function clearSlackProfileLink() {
  try { sessionStorage.removeItem(storageKey) } catch {}
}

function profileInitials(name?: string) {
  if (!name) return ""
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return ""
  return parts.length === 1
    ? parts[0].slice(0, 2).toUpperCase()
    : `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase()
}

function SlackProfileCard({ profile }: { profile: SlackProfileLinkPreview }) {
  const [avatarFailed, setAvatarFailed] = React.useState(false)
  React.useEffect(() => { setAvatarFailed(false) }, [profile.avatarUrl])
  const showAvatar = Boolean(profile.avatarUrl && !avatarFailed)
  const initials = profileInitials(profile.displayName ?? profile.handle)
  const primaryLabel = profile.displayName ?? profile.slackUserId
  const metaHandle = profile.handle && profile.handle !== profile.displayName ? `@${profile.handle}` : undefined

  return <div className="slack-profile-card">
    <div className="slack-profile-avatar" aria-hidden="true">
      {showAvatar
        ? <img src={profile.avatarUrl} alt="" referrerPolicy="no-referrer" onError={() => setAvatarFailed(true)} />
        : initials ? <span>{initials}</span> : <User size={20} strokeWidth={1.75} />}
    </div>
    <div className="slack-profile-meta">
      <strong className={profile.displayName ? "slack-profile-name" : "slack-profile-name slack-profile-id"}>
        {primaryLabel}
      </strong>
      <div className="slack-profile-sub">
        {profile.displayName ? <>
          {metaHandle && <span>{metaHandle}</span>}
          {metaHandle && <span aria-hidden="true">·</span>}
          <code className="slack-profile-id">{profile.slackUserId}</code>
        </> : <span>Slack member ID</span>}
      </div>
      <div className="slack-profile-workspace">{profile.workspace}</div>
    </div>
  </div>
}

export function SlackProfileLink({ token, onDone }: { token: string; onDone: () => void }) {
  const [profile, setProfile] = React.useState<SlackProfileLinkPreview>()
  const [busy, setBusy] = React.useState(false)
  const [linked, setLinked] = React.useState(false)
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
    setBusy(true)
    setError("")
    try {
      await api.confirmSlackProfileLink(token)
      clearSlackProfileLink()
      setLinked(true)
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
    <section className="login">
      <MoyaiBrand />
      <h1>{linked ? "Slack profile linked" : "Link Slack profile"}</h1>
      {linked
        ? <p role="status">Mention the bot again in Slack to start your session.</p>
        : profile
          ? <>
            <SlackProfileCard profile={profile} />
            <p className="muted">Link this Slack profile in <strong>{profile.workspace}</strong> to your Moyai account?</p>
          </>
          : !error && <p role="status">Checking your Slack link…</p>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {!linked && profile && <Button onClick={() => void link()} disabled={busy}>{busy ? "Linking…" : "Link"}</Button>}
      <Button variant="outline" onClick={dismiss} disabled={busy}>{linked ? "Return to Moyai" : "Cancel"}</Button>
    </section>
  </main>
}
