import React from "react"
import type { Bot, BotChatAccessChange } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Field } from "./ManagementUI"

type Visibility = NonNullable<Bot["visibility"]>

export function BotSharing({ bot, canShareWithTeam, busy, update, refresh }: {
  bot: Bot
  canShareWithTeam: boolean
  busy: boolean
  update: (change: { visibility: Visibility } | { chatAccess: BotChatAccessChange }) => Promise<boolean>
  refresh: () => void
}) {
  const [email, setEmail] = React.useState("")
  const [pending, setPending] = React.useState<Visibility>()
  const visibility = bot.visibility ?? "private"
  const guests = bot.chatGuests ?? []
  const publishing = pending === "public"

  function select(next: Visibility) {
    if (next === visibility) setPending(undefined)
    else if (next === "public" || guests.length || visibility === "public") {
      setPending(next)
      // Leaving Public discards the workspace version: show the latest one while the owner confirms.
      if (visibility === "public") refresh()
    }
    else {
      setPending(undefined)
      void update({ visibility: next })
    }
  }

  async function grant(event: React.FormEvent) {
    event.preventDefault()
    if (await update({ chatAccess: { addEmail: email.trim() } })) setEmail("")
  }

  return <section className="bot-sharing" aria-label="Bot sharing">
    <Field label="Visibility">
      <select className="management-input" value={pending ?? visibility} disabled={busy}
        onChange={event => select(event.target.value as Visibility)}>
        <option value="private">Private</option>
        {(canShareWithTeam || visibility === "team") && <option value="team" hidden={!canShareWithTeam}>My team · Chat only</option>}
        <option value="organization">Everyone in this workspace · Chat only</option>
        <option value="public">Public · Everyone can edit</option>
      </select>
    </Field>
    {pending ? <>
      <p role="status">{publishing && "Everyone in this workspace will be able to see and edit this bot’s instructions, name, description and avatar. You choose when to use their edits for your own runs. "}
        {guests.length > 0 && "Changing visibility clears individual chat grants. You can grant access again when the bot is private."}
        {visibility === "public" && "Workspace members will no longer be able to edit this bot. A workspace version you have not used is discarded and everyone gets your version."}</p>
      <div className="management-actions">
        <Button disabled={busy} onClick={async () => {
          if (await update({ visibility: pending })) setPending(undefined)
        }}>{publishing ? "Make public" : "Change visibility"}</Button>
        <Button variant="ghost" disabled={busy} onClick={() => setPending(undefined)}>Cancel</Button>
      </div>
    </> : visibility === "private" ? <>
      <p className="management-muted">Only you can edit this bot. People you add can find it under Shared with me and start their own chats.</p>
      <form className="bot-grant" onSubmit={grant}>
        <Field label="Chat access">
          <input type="email" aria-label="Workspace member email" placeholder="Member email" required maxLength={254}
            disabled={busy} value={email} onChange={event => setEmail(event.target.value)} />
        </Field>
        <Button type="submit" variant="outline" disabled={busy || !email.trim()}>Grant access</Button>
      </form>
      <ul aria-live="polite">{guests.map(guest => <li key={guest.userId}>
        <span>{guest.email}</span>
        <Button variant="ghost" size="sm" disabled={busy} aria-label={`Remove chat access for ${guest.email}`}
          onClick={() => void update({ chatAccess: { removeUserId: guest.userId } })}>Remove</Button>
      </li>)}</ul>
    </> : <p className="management-muted">{visibility === "public"
      ? "Workspace members can edit general settings. Only you manage sharing, tools, Slack and automations."
      : "Only you can edit this bot. Each person gets a separate chat."} Your chats and work stay private.</p>}
  </section>
}
