import React from "react"
import type { Bot, BotChatAccessChange } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Field, Select } from "./ManagementUI"
import { BotPrivacy } from "./BotChoice"

type Visibility = NonNullable<Bot["visibility"]>

export function BotSharing({ bot, canShareWithTeam, busy, update, refresh }: {
  bot: Bot
  canShareWithTeam: boolean
  busy: boolean
  update: (change: { visibility: Visibility } | { incognito: boolean } | { chatAccess: BotChatAccessChange }) => Promise<boolean>
  refresh: () => void
}) {
  const [email, setEmail] = React.useState("")
  const [pending, setPending] = React.useState<Visibility>()
  const visibility = bot.visibility ?? "private"
  const guests = bot.chatGuests ?? []
  const [hiding, setHiding] = React.useState(false)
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

  function setIncognito(next: boolean) {
    if (next) setHiding(true)
    else void update({ incognito: false })
  }

  return <section className="bot-sharing" aria-label="Bot sharing">
    <BotPrivacy incognito={bot.incognito || hiding} disabled={busy} onChange={setIncognito} />
    {hiding && !bot.incognito && <>
      <p role="status">{guests.length > 0 && `${guests.length === 1 ? guests[0].email : `${guests.length} people`} will lose chat access. `}The bot leaves Slack, and its past sessions are hidden from your other sessions and bots.</p>
      <div className="management-actions">
        <Button disabled={busy} onClick={async () => { if (await update({ incognito: true })) setHiding(false) }}>Turn on incognito</Button>
        <Button variant="ghost" disabled={busy} onClick={() => setHiding(false)}>Cancel</Button>
      </div>
    </>}
    <Field label="Access">
      <Select value={pending ?? visibility} disabled={busy || bot.incognito || hiding}
        onChange={event => select(event.target.value as Visibility)}>
        <option value="private">Personal</option>
        {(canShareWithTeam || visibility === "team") && <option value="team" hidden={!canShareWithTeam}>My team · Chat only</option>}
        <option value="organization">Everyone · Chat only</option>
        <option value="public">Everyone can edit</option>
      </Select>
    </Field>
    {bot.incognito || hiding ? null : pending ? <>
      <p role="status">{publishing && "Everyone in this workspace will be able to see and edit this bot’s instructions, name, description and avatar. You choose when to use their edits for your own runs. "}
        {guests.length > 0 && "Changing access clears individual chat grants. You can grant them again when the bot is personal."}
        {visibility === "public" && "Workspace members will no longer be able to edit this bot. A workspace version you have not used is discarded and everyone gets your version."}</p>
      <div className="management-actions">
        <Button disabled={busy} onClick={async () => {
          if (await update({ visibility: pending })) setPending(undefined)
        }}>{publishing ? "Let everyone edit" : "Change access"}</Button>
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
      ? "Workspace members can edit general settings. Only you manage sharing, tools, Slack and triggers."
      : "Only you can edit this bot. Each person gets a separate chat."} Your chats and work stay private.</p>}
  </section>
}
