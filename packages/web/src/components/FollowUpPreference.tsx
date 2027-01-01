import React from "react"
import type { FollowUpMode } from "@moyai/shared"
import { api } from "../v2-api"
import type { AccountUpdate, GatewayAccount } from "./GatewaySignIn"
import { ErrorNotice, Field, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"

const options: { value: FollowUpMode; label: string }[] = [
  { value: "steer", label: "Send now" },
  { value: "queue", label: "Queue" },
]

/** What each choice does, and the one case it does not cover. */
function followUpHint(mode: FollowUpMode, queuesFollowUps?: boolean) {
  if (queuesFollowUps === false) return "This server runs one task at a time, so it can’t queue messages."
  return mode === "queue"
    ? "Enter queues your message until the task finishes. Cmd+Enter or Ctrl+Enter sends it now."
    : "Your message goes to the task in progress. A message with files or tools still waits for the task to finish."
}

export function FollowUpPreference({ account, onAccountChange, queuesFollowUps }: {
  account: GatewayAccount
  onAccountChange: AccountUpdate
  /** False when the server reported it cannot queue follow-ups; the choice then has nothing to act on. */
  queuesFollowUps?: boolean
}) {
  const [pending, setPending] = React.useState<FollowUpMode>()
  const [saved, setSaved] = React.useState(false)
  const [error, setError] = React.useState("")
  const mode = queuesFollowUps === false ? "steer" : pending ?? account.followUpMode ?? "steer"

  async function choose(next: FollowUpMode) {
    setPending(next); setError(""); setSaved(false)
    try {
      onAccountChange(await api.saveFollowUpMode(account.directoryId ?? account.subject ?? account.id, next))
      setSaved(true)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setPending(undefined)
    }
  }

  return <section className="settings-section-group">
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <div className="follow-up-picker">
      <Field label="Messages sent while a task is running">
        <SearchSelect label="Messages sent while a task is running" value={mode} options={options}
          disabled={Boolean(pending) || queuesFollowUps === false} onChange={next => { if (next !== mode) void choose(next) }} />
      </Field>
    </div>
    <div className="session-default-status">
      <span className="management-muted">{followUpHint(mode, queuesFollowUps)} Applies to your own sessions on the web and in the CLI.</span>
      <span role="status" className="management-muted">{pending ? "Saving…" : saved && !error ? "Saved." : ""}</span>
    </div>
  </section>
}
