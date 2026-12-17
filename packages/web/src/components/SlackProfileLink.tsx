import React from "react"
import { Slack } from "lucide-react"
import type { SlackProfileLinkPreview } from "@commit/shared"
import { Button } from "@/components/ui/button"
import { Initials, CommitBrand } from "../brand"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"

const storageKey = "commit-slack-profile-link"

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
      <CommitBrand />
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
