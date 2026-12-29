import React from "react"
import { Archive, BriefcaseBusiness, Ellipsis, Info, Palette, Pause, Pencil, Play, Users } from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { canEditBot, type Bot } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, ApiError } from "../v2-api"
import { BotAccessSettings } from "./BotAccess"
import { BotAvatar, BotAvatarPicker } from "./BotAvatar"
import { MuteAction, MutedBell } from "./Notifications"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"

type Panel = "avatar" | "job" | "share" | "archive" | "about"

/** One bot in the left bar, with the everyday actions behind three dots. */
export function BotRow({ bot: listed, accountId, state, current, disabled, canShareWithTeam, onOpen, onRefresh, onError }: {
  bot: Bot; accountId?: string; state?: "Needs you" | "Working"; current: boolean; disabled: boolean; canShareWithTeam: boolean
  onOpen: () => void; onRefresh: () => Promise<void>; onError: (message: string) => void
}) {
  // What the last save returned, until the list has caught up, so the next change builds on it.
  const [saved, setSaved] = React.useState(listed)
  const bot = saved.updatedAt > listed.updatedAt ? saved : listed
  const mine = !accountId || bot.ownerId === accountId
  // An owner with a workspace version waiting picks between the two in Settings first.
  const editable = mine ? !bot.workspaceEdit : canEditBot(bot, accountId)
  const [panel, setPanel] = React.useState<Panel>()
  const [renaming, setRenaming] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  // Edits start from the version they were opened on, so saving never undoes what the bot wrote since.
  const [draft, setDraft] = React.useState(bot)
  const [conflict, setConflict] = React.useState(false)
  const paused = bot.schedulePaused === true
  const input = React.useRef<HTMLInputElement>(null)
  const show = (next: Panel) => { setError(""); setDraft(bot); setConflict(false); setPanel(next) }
  const close = () => { if (!busy) setPanel(undefined) }
  async function update(change: Parameters<typeof api.updateBot>[1], on = bot) {
    setBusy(true)
    setError("")
    onError("")
    try {
      setSaved((await api.updateBot(on, change)).bot)
      window.dispatchEvent(new Event("moyai:bots-updated"))
      return true
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) { await onRefresh(); setConflict(true) }
      if (panel) setError(errorMessage(cause))
      else onError(errorMessage(cause))
      return false
    }
    finally { setBusy(false) }
  }
  async function saveDraft(change: Parameters<typeof api.updateBot>[1]) {
    // After a conflict the latest version is on screen, so saving again replaces it on purpose.
    if (await update(change, conflict ? bot : draft)) setPanel(undefined)
  }
  async function rename(name: string) {
    setRenaming(false)
    if (name.trim() && name.trim() !== bot.name) await update({ name: name.trim() })
  }
  return <div className="bot-row" data-current={current ? "" : undefined}>
    {renaming ? <div className="sidebar-link"><BotAvatar bot={bot} />
      <input ref={input} className="bot-rename" aria-label="Bot name" defaultValue={bot.name} maxLength={80}
        onBlur={event => void rename(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter") event.currentTarget.blur()
          if (event.key === "Escape") { event.stopPropagation(); setRenaming(false) }
        }} /></div>
      : <button className="sidebar-link" disabled={disabled} aria-current={current ? "page" : undefined} onClick={onOpen}>
        <BotAvatar bot={bot} /><span className="bot-sidebar-copy"><span className="sidebar-session-heading"><span className="session-title">{bot.name}</span><MutedBell kind="bot" id={bot.id} /></span>
          {(state || paused) && <small>{state && <span data-tone={state === "Needs you" ? "attention" : "working"}>{state}</span>}{state && paused && " · "}{paused && "Schedule paused"}</small>}</span>
      </button>}
    {!renaming && <DropdownMenu.Root modal={false} onOpenChange={open => {
      // The bot edits itself in chat, so read it again before changing it.
      if (open) void onRefresh()
    }}>
      <DropdownMenu.Trigger className="bot-row-menu" aria-label={`Actions for ${bot.name}`}><Ellipsis size={16} /></DropdownMenu.Trigger>
      <DropdownMenu.Portal><DropdownMenu.Content className="menu bot-menu" align="start" sideOffset={4} collisionPadding={8}
        onCloseAutoFocus={event => { if (input.current) { event.preventDefault(); input.current.focus(); input.current.select() } }}>
        {editable && <>
          <DropdownMenu.Item onSelect={() => setRenaming(true)}><Pencil size={15} />Rename</DropdownMenu.Item>
          <DropdownMenu.Item onSelect={() => show("avatar")}><Palette size={15} />Change avatar</DropdownMenu.Item>
          <DropdownMenu.Item onSelect={() => show("job")}><BriefcaseBusiness size={15} />Edit job</DropdownMenu.Item>
        </>}
        <MuteAction kind="bot" id={bot.id} />
        {mine && <>
          <DropdownMenu.Item onSelect={() => show("share")}><Users size={15} />Share</DropdownMenu.Item>
          <DropdownMenu.Separator className="bot-menu-line" />
        </>}
        {(mine || editable) && <DropdownMenu.Item disabled={busy} onSelect={() => void update({ schedulePaused: !paused })}>{paused ? <><Play size={15} />Resume scheduled runs</> : <><Pause size={15} />Pause scheduled runs</>}</DropdownMenu.Item>}
        {mine && <>
          <DropdownMenu.Item onSelect={() => show("archive")}><Archive size={15} />Archive</DropdownMenu.Item>
        </>}
        {!mine && !editable && <DropdownMenu.Item onSelect={() => show("about")}><Info size={15} />About this bot</DropdownMenu.Item>}
      </DropdownMenu.Content></DropdownMenu.Portal>
    </DropdownMenu.Root>}
    {panel === "avatar" && <ManagementDialog open title="Change avatar" onOpenChange={close} footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button disabled={busy} onClick={() => void saveDraft({ avatarIcon: draft.avatarIcon, avatarColor: draft.avatarColor })}>Save</Button></>}>
      <BotAvatarPicker bot={draft} onChange={next => setDraft({ ...draft, ...next })} />{error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>}
    {panel === "job" && <ManagementDialog open title={`${bot.name}’s job`} onOpenChange={close} footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button disabled={busy || draft.systemPrompt === bot.systemPrompt} onClick={() => void saveDraft({ systemPrompt: draft.systemPrompt })}>Save</Button></>}>
      <Field label="What it does"><textarea rows={8} value={draft.systemPrompt} disabled={busy} onChange={event => setDraft({ ...draft, systemPrompt: event.target.value })} /></Field>
      {conflict && <Field label="Latest saved version"><textarea rows={6} readOnly value={bot.systemPrompt} /></Field>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>}
    {panel === "share" && <ManagementDialog open title={`Share ${bot.name}`} onOpenChange={close} footer={<Button onClick={close}>Done</Button>}>
      <div className="bot-general"><BotAccessSettings bot={bot} canShareWithTeam={canShareWithTeam} busy={busy} update={update} refresh={() => void onRefresh()} /></div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>}
    {panel === "archive" && <ManagementDialog open title={`Archive ${bot.name}?`} onOpenChange={close} footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button variant="destructive" disabled={busy} onClick={() => void update({ enabled: false })}>{busy ? "Archiving…" : "Archive bot"}</Button></>}>
      <p>This stops new work. Its sessions stay in place, and you can restore it from the bots list.</p>{error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>}
    {panel === "about" && <ManagementDialog open title={bot.name} icon={<BotAvatar bot={bot} />} onOpenChange={close} footer={<Button onClick={close}>Done</Button>}>
      <p>{bot.description || "You can chat with this bot. Only its owner can change it."}</p>
    </ManagementDialog>}
  </div>
}
