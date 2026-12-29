import React from "react"
import { Plus, Search, X } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { membersEditBot, type Bot, type BotChatAccessChange, type WorkspacePerson } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { BotChoice, BotPrivacy } from "./BotChoice"
import { botSlackKey, useBotSlack } from "./BotSlack"
import { errorMessage } from "./ManagementUI"

export type Access = "me" | "people" | "team" | "everyone"
type Visibility = NonNullable<Bot["visibility"]>

const help: Record<Access, string> = {
  me: "Only you can use it.",
  people: "People you add can use it.",
  team: "Your team can use it.",
  everyone: "Everyone in your workspace can use it.",
}

export const accessVisibility: Record<Access, Visibility> = { me: "private", people: "private", team: "team", everyone: "organization" }

function initials(name: string) {
  return name.split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(word => word[0]).join("").toUpperCase()
}

function PeopleSearch({ added, disabled, onAdd }: { added: readonly string[]; disabled?: boolean; onAdd: (person: WorkspacePerson) => void }) {
  const [query, setQuery] = React.useState("")
  const [found, setFound] = React.useState<WorkspacePerson[]>()
  const [error, setError] = React.useState("")
  const term = query.trim()
  React.useEffect(() => {
    setFound(undefined)
    setError("")
    if (term.length < 2) return
    let active = true
    const timer = window.setTimeout(() => {
      api.people(term).then(({ people }) => { if (active) setFound(people) }).catch(cause => { if (active) setError(errorMessage(cause)) })
    }, 150)
    return () => { active = false; window.clearTimeout(timer) }
  }, [term])
  const options = found?.filter(person => !added.includes(person.email))
  const add = (person: WorkspacePerson) => { onAdd(person); setQuery("") }
  return <>
    <label className="management-search"><Search size={16} aria-hidden />
      <input type="search" autoComplete="off" aria-label="Add people" placeholder="Add people by name or email" value={query} disabled={disabled}
        onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return
          event.preventDefault()
          if (options?.[0]) add(options[0])
        }} /></label>
    {term.length >= 2 && <div className="bot-people-found">
      {options?.map(person => <button type="button" key={person.email} disabled={disabled} onClick={() => add(person)}>
        <i aria-hidden>{initials(person.name)}</i><span>{person.name}<small>{person.email}</small></span><Plus size={15} aria-hidden /></button>)}
      {!options?.length && <p role="status">{error || (!options ? "Searching…" : found?.length ? "Already added." : "No one in your workspace matches.")}</p>}
    </div>}
  </>
}

/** Who can use a bot. One setting for Moyai and Slack. */
export function BotAccess({ value, onChange, people, onAdd, onRemove, canShareWithTeam, disabled, children }: {
  value: Access; onChange: (access: Access) => void
  people: readonly WorkspacePerson[]; onAdd: (person: WorkspacePerson) => void; onRemove: (person: WorkspacePerson) => void
  canShareWithTeam?: boolean; disabled?: boolean; children?: React.ReactNode
}) {
  return <div className="bot-access">
    <BotChoice<Access> label="Who can use it" value={value} disabled={disabled} onChange={onChange}
      options={[["me", "Only me"], ["people", "Specific people"], ...(canShareWithTeam || value === "team" ? [["team", "My team"] as const] : []), ["everyone", "Everyone"]]}>
      {help[value]} Same in Moyai and Slack.
    </BotChoice>
    {value === "people" && <div className="bot-people">
      <PeopleSearch added={people.map(person => person.email)} disabled={disabled} onAdd={onAdd} />
      <ul aria-live="polite">{people.map(person => <li key={person.email}>
        <i aria-hidden>{initials(person.name)}</i><span>{person.name}{person.name !== person.email && <small>{person.email}</small>}</span>
        <button type="button" disabled={disabled} aria-label={`Remove ${person.name}`} onClick={() => onRemove(person)}><X size={15} /></button>
      </li>)}</ul>
    </div>}
    {children}
  </div>
}

/** The same choice for a saved bot. Each change saves right away. */
export function BotAccessSettings({ bot, canShareWithTeam, busy, update, refresh }: {
  bot: Bot; canShareWithTeam: boolean; busy: boolean
  update: (change: { visibility: Visibility } | { incognito: boolean } | { visibility?: Visibility; chatAccess: BotChatAccessChange }) => Promise<boolean>
  refresh: () => void
}) {
  const queryClient = useQueryClient()
  const slackStatus = useBotSlack(bot, !bot.incognito)
  const slack = slackStatus.data?.access
  const visibility = bot.visibility ?? "private"
  const guests = bot.chatGuests ?? []
  // Added one by one in Slack before Moyai and Slack shared this setting.
  const slackOnly = slack?.audience === "shared" ? slack.members.length : 0
  const editable = membersEditBot({ visibility })
  const saved: Access = visibility === "team" || visibility === "team_edit" ? "team" : visibility !== "private" ? "everyone" : guests.length || slackOnly ? "people" : "me"
  const [choosing, setChoosing] = React.useState(false)
  const [pending, setPending] = React.useState<Access | "edit" | "incognito">()
  const [error, setError] = React.useState("")
  const access = choosing && saved === "me" ? "people" : saved
  const losing = guests.length + slackOnly

  async function saveSlack(change: Partial<NonNullable<typeof slack>>, current = slack) {
    if (!current) return false
    try {
      await api.saveBotSlackAccess(bot.id, { ...current, ...change })
      setError("")
      return true
    } catch (cause) {
      setError(errorMessage(cause))
      return false
    } finally { await queryClient.invalidateQueries({ queryKey: botSlackKey(bot.id) }) }
  }
  async function apply(next: Access) {
    // Slack can still let people in, so an unread list is not an empty one. And clear
    // Slack first: if that fails, the bot must not look more private than it is.
    const status = slackStatus.data ?? (await slackStatus.refetch()).data
    if (!status) return setError("Couldn’t check who can use this bot in Slack, so nothing changed. Try again.")
    if (next !== "people" && status.access?.audience === "shared" && status.access.members.length && !await saveSlack({ members: [] }, status.access)) return
    const done = next === "me" && visibility === "private"
      ? !guests.length || await update({ chatAccess: { removeEveryone: true } })
      : await update({ visibility: accessVisibility[next] })
    if (done) { setPending(undefined); setChoosing(next === "people") }
  }
  function select(next: Access) {
    setPending(undefined)
    if (next === "people" && visibility === "private") return setChoosing(true)
    if (editable || (losing > 0 && next !== "everyone")) {
      // Leaving "can edit" drops the workspace's version, so show the latest one first.
      if (editable) refresh()
      return setPending(next)
    }
    setChoosing(false)
    void apply(next)
  }

  const confirm = (label: string, onConfirm: () => void) => <div className="management-actions">
    <Button size="sm" disabled={busy} onClick={onConfirm}>{label}</Button>
    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPending(undefined)}>Cancel</Button>
  </div>
  const people = (count: number) => count === 1 ? "1 person" : `${count} people`
  return <>
    {!bot.incognito && <BotAccess value={access} onChange={select} canShareWithTeam={canShareWithTeam} disabled={busy}
      people={guests.map(guest => ({ name: guest.email, email: guest.email }))}
      onAdd={person => void update({ chatAccess: { addEmail: person.email } })}
      onRemove={person => {
        const guest = guests.find(item => item.email === person.email)
        if (guest) void update({ chatAccess: { removeUserId: guest.userId } })
      }}>
      {slackStatus.isError && <p className="bot-access-note"><span>Couldn’t check who can use it in Slack.</span>
        <button type="button" onClick={() => void slackStatus.refetch()}>Retry</button></p>}
      {access === "people" && slackOnly > 0 && <p className="bot-access-note"><span>{people(slackOnly)} added in Slack can also use it there.</span>
        <button type="button" disabled={busy} onClick={() => void saveSlack({ members: [] })}>Remove</button></p>}
      {slack?.audience === "owner" && access !== "me" && <p className="bot-access-note"><span>In Slack, only you can use it right now.</span>
        <button type="button" disabled={busy} onClick={() => void saveSlack({ audience: "shared" })}>Use this setting in Slack</button></p>}
      {(access === "everyone" || access === "team") && <label className="management-check">
        <input type="checkbox" disabled={busy} checked={editable}
          onChange={event => event.target.checked ? setPending("edit") : select(access)} />{access === "team" ? "My team" : "Everyone"} can edit it too</label>}
      {pending === "edit" && <div role="status"><p>{access === "team" ? "Your team" : "Everyone in this workspace"} will be able to see and edit this bot’s name, avatar and instructions, and pause its scheduled runs. You choose when to use their edits for your own runs.</p>
        {confirm(access === "team" ? "Let my team edit" : "Let everyone edit", () => void update({ visibility: access === "team" ? "team_edit" : "public" }).then(ok => { if (ok) setPending(undefined) }))}</div>}
      {pending && pending !== "edit" && pending !== "incognito" && <div role="status">
        <p>{editable ? "People will no longer be able to edit this bot. Edits you haven’t used are discarded." : `${people(losing)} you added will lose access${pending === "team" ? " unless they’re on your team" : ""}.`}</p>
        {confirm("Change access", () => void apply(pending))}</div>}
    </BotAccess>}
    <BotPrivacy incognito={bot.incognito === true || pending === "incognito"} disabled={busy}
      onChange={next => { if (next) setPending("incognito"); else if (bot.incognito) void update({ incognito: false }); else setPending(undefined) }} />
    {pending === "incognito" && !bot.incognito && <div role="status">
      <p>{losing > 0 && `${people(losing)} will lose access. `}The bot stops working in Slack, and its past sessions are hidden from your other sessions and bots.</p>
      {confirm("Turn on incognito", () => void update({ incognito: true }).then(ok => { if (ok) setPending(undefined) }))}</div>}
    {error && <p role="alert">{error}</p>}
  </>
}
