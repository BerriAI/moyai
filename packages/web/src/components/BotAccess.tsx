import React from "react"
import { Plus, Search, X } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { membersEditBot, type Bot, type BotChatAccessChange, type WorkspacePerson } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { BotPrivacy } from "./BotChoice"
import { botSlackKey, useBotSlack } from "./BotSlack"
import { errorMessage } from "./ManagementUI"
import { organizationName, sameAudience, ShareAudience, teamNames, useSharingGroups, type Audience } from "./ShareAudience"

type Visibility = NonNullable<Bot["visibility"]>
type Sharing = Pick<Bot, "visibility" | "sharedTeamIds" | "sharedOrganizationId">

const help: Record<Audience["kind"], string> = {
  me: "Only you can use it, in Moyai and Slack.",
  people: "People you add can use it, in Moyai and Slack.",
  teams: "People in these teams can use it, in Moyai and Slack.",
  organization: "Anyone in this organization can use it, in Moyai and Slack.",
  "my-team": "Your team can use it, in Moyai and Slack.",
  everyone: "Everyone in your workspace can use it, in Moyai and Slack.",
}

export function audienceSettings(audience: Audience, edit = false): Sharing {
  switch (audience.kind) {
    case "teams": return { visibility: edit ? "groups_edit" : "groups", sharedTeamIds: [...audience.teamIds], sharedOrganizationId: null }
    case "organization": return { visibility: edit ? "groups_edit" : "groups", sharedTeamIds: [], sharedOrganizationId: audience.id }
    case "everyone": return { visibility: edit ? "public" : "organization" }
    case "my-team": return { visibility: "team" }
    default: return { visibility: "private" }
  }
}

function savedAudience(bot: Bot, individuals: number): Audience {
  switch (bot.visibility) {
    case "groups": case "groups_edit":
      return bot.sharedOrganizationId ? { kind: "organization", id: bot.sharedOrganizationId } : { kind: "teams", teamIds: bot.sharedTeamIds ?? [] }
    case "team": return { kind: "my-team" }
    case "organization": case "public": return { kind: "everyone" }
    default: return { kind: individuals ? "people" : "me" }
  }
}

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
export function BotAccess({ value, onChange, onTeamsClosed, people, onAdd, onRemove, disabled, children }: {
  value: Audience; onChange: (audience: Audience) => void; onTeamsClosed?: () => void
  people: readonly WorkspacePerson[]; onAdd: (person: WorkspacePerson) => void; onRemove: (person: WorkspacePerson) => void
  disabled?: boolean; children?: React.ReactNode
}) {
  return <div className="bot-access">
    <ShareAudience value={value} people disabled={disabled} onChange={onChange} onTeamsClosed={onTeamsClosed} help={help} />
    {value.kind === "people" && <div className="bot-people">
      <PeopleSearch added={people.map(person => person.email)} disabled={disabled} onAdd={onAdd} />
      <ul aria-live="polite">{people.map(person => <li key={person.email}>
        <i aria-hidden>{initials(person.name)}</i><span>{person.name}{person.name !== person.email && <small>{person.email}</small>}</span>
        <button type="button" disabled={disabled} aria-label={`Remove ${person.name}`} onClick={() => onRemove(person)}><X size={15} /></button>
      </li>)}</ul>
    </div>}
    {children}
  </div>
}

/** The same choice for a saved bot. Each change saves right away, and a team list saves when it closes. */
export function BotAccessSettings({ bot, busy, update, refresh }: {
  bot: Bot; busy: boolean
  update: (change: Sharing | { incognito: boolean } | { visibility?: Visibility; chatAccess: BotChatAccessChange }) => Promise<boolean>
  refresh: () => void
}) {
  const queryClient = useQueryClient()
  const groups = useSharingGroups().data
  const slackStatus = useBotSlack(bot, !bot.incognito)
  const slack = slackStatus.data?.access
  const visibility = bot.visibility ?? "private"
  const guests = bot.chatGuests ?? []
  // Added one by one in Slack before Moyai and Slack shared this setting.
  const slackOnly = slack?.audience === "shared" ? slack.members.length : 0
  const editable = membersEditBot({ visibility })
  const saved = savedAudience(bot, guests.length + slackOnly)
  // A level that needs another choice, people or teams, before there is anything to save.
  const [draft, setDraft] = React.useState<Audience>()
  const [pending, setPending] = React.useState<{ to: Audience; edit: boolean } | "edit" | "incognito">()
  const [error, setError] = React.useState("")
  const access = draft ?? saved
  const losing = guests.length + slackOnly
  const people = (count: number) => count === 1 ? "1 person" : `${count} people`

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
  async function apply(next: Audience, edit = false) {
    // Slack can still let people in, so an unread list is not an empty one. And clear
    // Slack first: if that fails, the bot must not look more private than it is.
    const status = slackStatus.data ?? (await slackStatus.refetch()).data
    if (!status) return setError("Couldn’t check who can use this bot in Slack, so nothing changed. Try again.")
    if (next.kind !== "people" && status.access?.audience === "shared" && status.access.members.length && !await saveSlack({ members: [] }, status.access)) return
    const done = next.kind === "me" && visibility === "private"
      ? !guests.length || await update({ chatAccess: { removeEveryone: true } })
      : await update(audienceSettings(next, edit))
    if (done) { setPending(undefined); setDraft(next.kind === "people" ? next : undefined) }
  }
  const warning = (next: Audience, edit: boolean) => [
    editable && !edit && "People will no longer be able to edit this bot.",
    editable && (!edit || bot.workspaceEdit) && "Edits you haven’t used are discarded.",
    losing > 0 && `${people(losing)} you added will lose access${next.kind === "teams" ? " unless they’re in these teams"
      : next.kind === "organization" ? ` unless they’re in ${organizationName(next.id, groups)}` : ""}.`,
  ].filter(Boolean).join(" ")
  function commit(next: Audience) {
    // Moving between teams and an organization keeps whether they can edit.
    const edit = visibility === "groups_edit" && (next.kind === "teams" || next.kind === "organization")
    if (!warning(next, edit)) return void apply(next, edit)
    // Leaving "can edit" drops the workspace's version, so show the latest one first.
    if (editable) refresh()
    setPending({ to: next, edit })
  }
  function select(next: Audience) {
    setPending(undefined)
    if (sameAudience(next, saved)) return setDraft(undefined)
    if (next.kind === "teams" || (next.kind === "people" && visibility === "private")) return setDraft(next)
    setDraft(undefined)
    commit(next)
  }

  const who = saved.kind === "teams" ? "These teams" : saved.kind === "organization" ? `Anyone in ${organizationName(saved.id, groups)}` : saved.kind === "everyone" ? "Everyone" : undefined

  // An empty team list has nothing to save, so say who still has access rather than look unshared.
  const unsaved = draft?.kind === "teams" && !draft.teamIds.length && saved.kind !== "me"
    ? saved.kind === "teams" ? teamNames(saved.teamIds, groups) : saved.kind === "organization" ? organizationName(saved.id, groups)
      : { people: "the people you added", "my-team": "your team", everyone: "everyone" }[saved.kind]
    : undefined

  const confirm = (label: string, onConfirm: () => void) => <div className="management-actions">
    <Button size="sm" disabled={busy} onClick={onConfirm}>{label}</Button>
    <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setPending(undefined); setDraft(undefined) }}>Cancel</Button>
  </div>
  return <>
    {!bot.incognito && <BotAccess value={access} onChange={select} disabled={busy}
      onTeamsClosed={() => { if (draft?.kind === "teams" && draft.teamIds.length) commit(draft) }}
      people={guests.map(guest => ({ name: guest.email, email: guest.email }))}
      onAdd={person => void update({ chatAccess: { addEmail: person.email } })}
      onRemove={person => {
        const guest = guests.find(item => item.email === person.email)
        if (guest) void update({ chatAccess: { removeUserId: guest.userId } })
      }}>
      {slackStatus.isError && <p className="bot-access-note"><span>Couldn’t check who can use it in Slack.</span>
        <button type="button" onClick={() => void slackStatus.refetch()}>Retry</button></p>}
      {access.kind === "people" && slackOnly > 0 && <p className="bot-access-note"><span>{people(slackOnly)} added in Slack can also use it there.</span>
        <button type="button" disabled={busy} onClick={() => void saveSlack({ members: [] })}>Remove</button></p>}
      {slack?.audience === "owner" && access.kind !== "me" && <p className="bot-access-note"><span>In Slack, only you can use it right now.</span>
        <button type="button" disabled={busy} onClick={() => void saveSlack({ audience: "shared" })}>Use this setting in Slack</button></p>}
      {unsaved && <p className="bot-access-note" role="status"><span>No team is chosen, so nothing has changed. It is still shared with {unsaved}.</span>
        <button type="button" disabled={busy} onClick={() => { setDraft(undefined); commit({ kind: "me" }) }}>Stop sharing</button></p>}
      {!draft && who && <label className="management-check">
        <input type="checkbox" disabled={busy} checked={editable}
          onChange={event => event.target.checked ? setPending("edit") : setPending({ to: saved, edit: false })} />{who} can edit it too</label>}
      {pending === "edit" && <div role="status"><p>{who} will be able to see and edit this bot’s name, avatar and instructions, and pause its scheduled runs. You choose when to use their edits for your own runs.</p>
        {confirm("Let them edit", () => void update(audienceSettings(saved, true)).then(ok => { if (ok) setPending(undefined) }))}</div>}
      {typeof pending === "object" && <div role="status">
        <p>{warning(pending.to, pending.edit)}</p>
        {confirm("Change access", () => void apply(pending.to, pending.edit))}</div>}
    </BotAccess>}
    <BotPrivacy incognito={bot.incognito === true || pending === "incognito"} disabled={busy}
      onChange={next => { if (next) setPending("incognito"); else if (bot.incognito) void update({ incognito: false }); else setPending(undefined) }} />
    {pending === "incognito" && !bot.incognito && <div role="status">
      <p>{losing > 0 && `${people(losing)} will lose access. `}The bot stops working in Slack, and its past sessions are hidden from your other sessions and bots.</p>
      {confirm("Turn on incognito", () => void update({ incognito: true }).then(ok => { if (ok) setPending(undefined) }))}</div>}
    {error && <p role="alert">{error}</p>}
  </>
}
