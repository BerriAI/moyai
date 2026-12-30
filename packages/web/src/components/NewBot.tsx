import React from "react"
import type { Bot, WorkspacePerson } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { accessVisibility, BotAccess, type Access } from "./BotAccess"
import { BotAvatar, BotAvatarPicker } from "./BotAvatar"
import { BotPrivacy } from "./BotChoice"
import { BotTools } from "./BotTools"
import type { BotExample } from "./botExamples"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"

/** Only the choices a person has to make. The bot works out its job from the first message. */
export function NewBot({ example, toolsEnabled, canShareWithTeam, onClose, onCreated }: {
  example?: BotExample; toolsEnabled?: boolean; canShareWithTeam?: boolean
  onClose: () => void; onCreated: (bot: Bot) => Promise<void> | void
}) {
  const [draft, setDraft] = React.useState<Pick<Bot, "name" | "avatarIcon" | "avatarColor">>(
    { name: example?.name ?? "", avatarIcon: example?.avatarIcon ?? "moyai", avatarColor: "original" })
  const [access, setAccess] = React.useState<Access>("me")
  const [people, setPeople] = React.useState<WorkspacePerson[]>([])
  const [mcpAccess, setMcpAccess] = React.useState<NonNullable<Bot["mcpAccess"]>>("all")
  const [incognito, setIncognito] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  // Kept when adding someone fails, so trying again finishes this bot instead of making a second one.
  const created = React.useRef<Bot>(undefined)
  async function start(event: React.FormEvent) {
    event.preventDefault()
    if (busy || !draft.name.trim()) return
    setBusy(true)
    setError("")
    try {
      const settings = { ...draft, name: draft.name.trim(), mcpAccess, incognito, visibility: incognito ? "private" as const : accessVisibility[access] }
      let bot = created.current ? (await api.updateBot(created.current, settings)).bot : (await api.createBot(settings)).bot
      created.current = bot
      // A retry can follow changes to the list, so the saved bot ends up with exactly the people shown.
      const chosen = !incognito && access === "people" ? people : []
      for (const guest of bot.chatGuests ?? []) {
        if (chosen.some(person => person.email === guest.email)) continue
        bot = (await api.updateBot(bot, { chatAccess: { removeUserId: guest.userId } })).bot
        created.current = bot
      }
      if (chosen.length) {
        for (const person of chosen) {
          if (bot.chatGuests?.some(guest => guest.email === person.email)) continue
          bot = (await api.updateBot(bot, { chatAccess: { addEmail: person.email } })).bot
          created.current = bot
        }
      }
      window.dispatchEvent(new Event("moyai:bots-updated"))
      await onCreated(bot)
      onClose()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  return <ManagementDialog open title="New bot" onOpenChange={open => { if (!open && !busy) onClose() }}
    footer={<Button type="submit" form="new-bot" disabled={busy || !draft.name.trim()}>{busy ? "Starting…" : "Start"}</Button>}>
    <form id="new-bot" className="management-form" onSubmit={start}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="bot-identity">
        <BotAvatar bot={draft} />
        <Field label="Name"><input autoFocus required maxLength={80} placeholder="Name your bot" value={draft.name}
          onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
      </div>
      <BotAvatarPicker bot={draft} onChange={appearance => setDraft({ ...draft, ...appearance })} />
      {!incognito && <BotAccess value={access} onChange={setAccess} canShareWithTeam={canShareWithTeam} disabled={busy} people={people}
        onAdd={person => setPeople([...people, person])} onRemove={person => setPeople(people.filter(item => item.email !== person.email))} />}
      {toolsEnabled && <BotTools compact value={mcpAccess} disabled={busy} onChange={setMcpAccess} />}
      <BotPrivacy incognito={incognito} disabled={busy} onChange={setIncognito} />
    </form>
  </ManagementDialog>
}
