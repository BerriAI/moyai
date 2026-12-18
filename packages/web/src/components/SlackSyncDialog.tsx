import React from "react"
import { ExternalLink, MessageSquare, Slack } from "lucide-react"
import type { SlackSync } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, ManagementDialog, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"

export function SlackSyncDialog({ sessionId, onClose, onSetup }: {
  sessionId: string; onClose(): void; onSetup(): void
}) {
  const [sync, setSync] = React.useState<SlackSync>()
  const [channel, setChannel] = React.useState("dm")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [attempt, retry] = React.useReducer(n => n + 1, 0)

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError("")
    void api.slackSync(sessionId, signal).then(result => {
      if (!signal.aborted) setSync(result)
    }).catch(err => { if (!signal.aborted) setError(errorMessage(err)) })
    return () => controller.abort()
  }, [sessionId, attempt])

  async function submit() {
    if (busy || sync?.state !== "ready") return
    setBusy(true)
    setError("")
    try {
      setSync(await api.syncToSlack(sessionId, { channel, revision: sync.revision }))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const linked = sync?.state === "synced"
  return <ManagementDialog open title={linked ? (sync.webMessages ? "Synced with Slack" : "Slack conversation") : "Sync with Slack"}
    onOpenChange={open => { if (!open && !busy) onClose() }}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={onClose}>{linked ? "Done" : "Cancel"}</Button>
      {!sync && error && <Button onClick={retry}>Retry</Button>}
      {(sync?.state === "setup" || sync?.state === "link") && <Button onClick={onSetup}>Open integrations</Button>}
      {sync?.state === "ready" && <Button disabled={busy} onClick={() => void submit()}>
        <Slack />{busy ? "Syncing…" : "Sync with Slack"}
      </Button>}
      {linked && <Button asChild><a href={sync.url} target="_blank" rel="noreferrer" onClick={onClose}>
        Open in Slack <ExternalLink />
      </a></Button>}
    </>}>
    {!sync && !error && <p role="status">Checking Slack access…</p>}
    {sync?.state === "setup" && <p>Connect your Slack workspace in Integrations to continue this session in Slack.</p>}
    {sync?.state === "link" && <p>Link one Slack profile in Integrations so Moyai can identify your replies.</p>}
    {linked && <p role="status">{sync.webMessages && "Moyai posts your new web messages in this thread. "}
      Reply in Slack to continue this session with its existing context.</p>}
    {sync?.state === "ready" && <div className="management-form">
      <p>Moyai will post <strong>“{sync.title}”</strong> and a session link in {sync.workspace}. Earlier messages stay in Moyai.</p>
      <SearchSelect label="Slack destination" value={channel} disabled={busy} onChange={setChannel}
        options={[
          { value: "dm", label: "Direct message (you)", icon: <MessageSquare size={15} /> },
          ...(sync.channels ?? []).map(({ id, name }) => ({ value: id, label: `#${name}` })),
        ]} />
      {sync.channels === null && <p className="management-muted">Couldn’t load shared channels. You can still sync to your DM.</p>}
      {channel === "dm" ? <p>Your new web messages will appear in the DM thread. Reply there to continue this session.</p>
        : <p>Everyone in the channel can see your new web messages and replies in the Slack thread. {sync.allowOrganization
          ? "Linked teammates in this channel can direct the session using your tools."
          : "Only you can direct the session unless you grant access."}</p>}
      <p className="management-muted">Moyai’s answers to web messages stay in the web chat.</p>
    </div>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
  </ManagementDialog>
}
