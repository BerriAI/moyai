import React from "react"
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

export function SlackProfileLink({ token, onDone }: { token: string; onDone: () => void }) {
  const [profile, setProfile] = React.useState<{ slackUserId: string; workspace: string }>()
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
          ? <p>Link Slack user <strong>@{profile.slackUserId}</strong> in workspace <strong>{profile.workspace}</strong> to your Moyai account?</p>
          : !error && <p role="status">Checking your Slack link…</p>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {!linked && profile && <Button onClick={() => void link()} disabled={busy}>{busy ? "Linking…" : "Link"}</Button>}
      <Button variant="outline" onClick={dismiss} disabled={busy}>{linked ? "Return to Moyai" : "Cancel"}</Button>
    </section>
  </main>
}
