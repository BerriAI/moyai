import { useState, type ReactNode } from "react"
import { AtSign, BookOpen, Paperclip, Plus } from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { BotAvatar } from "./BotAvatar"
import { useHomeBots } from "./BotsPanel"

/** On a phone, one + holds everything that can go into a message, so the composer row stays short. */
export function ComposerMenu({ disabled, onAttach, onInsert, skills = true, mention, bots }: {
  disabled: boolean; onAttach(): void
  /** Types the trigger that opens the skill picker, or the one for connectors and teammates. */
  onInsert?(trigger: "/" | "@"): void
  /** Whether skills are offered here. */
  skills?: boolean
  /** What @ is offered as, where it offers more than connectors. */
  mention?: string | false
  bots?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  // Not modal, so the editor can take focus as the menu closes. The sheet covers its own trigger, so it opens on the
  // finished tap: opening on touch down, as the menu does by default, would let the same tap pick an item.
  return <DropdownMenu.Root modal={false} open={open} onOpenChange={setOpen}>
    <DropdownMenu.Trigger className="composer-add" aria-label="Add to message" disabled={disabled}
      onPointerDown={event => event.preventDefault()} onClick={() => setOpen(true)}><Plus size={20} /></DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="menu phone-sheet composer-menu" onCloseAutoFocus={event => event.preventDefault()}>
        <DropdownMenu.Item onSelect={onAttach}><Paperclip size={20} />Attach files</DropdownMenu.Item>
        {onInsert && <>
          {skills && <DropdownMenu.Item onSelect={() => onInsert("/")}><BookOpen size={20} />Use a skill</DropdownMenu.Item>}
          <DropdownMenu.Item onSelect={() => onInsert("@")}><AtSign size={20} />{mention || "Mention a connector"}</DropdownMenu.Item>
        </>}
        {bots}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}

/** Bot chats, one tap from Home. */
export function ComposerBots({ onOpenSession }: { onOpenSession: (id: string) => void }) {
  const { bots, chat } = useHomeBots(onOpenSession)
  if (!bots?.length) return null
  return <>
    <DropdownMenu.Label className="composer-menu-label">Chat with a bot</DropdownMenu.Label>
    {bots.map(bot => <DropdownMenu.Item key={bot.id} disabled={Boolean(chat.opening)}
      onSelect={event => { event.preventDefault(); void chat.open(bot) }}><BotAvatar bot={bot} />{bot.name}</DropdownMenu.Item>)}
    {chat.error && <p role="alert">{chat.error}</p>}
  </>
}
