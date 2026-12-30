import { sharedBot, type Bot, type BotChatAccessChange, type WorkspacePerson } from "@moyai/shared"
import { findDirectoryUser } from "../auth/accounts.js"
import type { DirectoryUser, Store } from "../db/store.js"

const general = ({ name, description, avatarIcon, avatarColor, systemPrompt }: Bot) => ({ name, description, avatarIcon, avatarColor, systemPrompt })
const same = (a: Bot, b: Bot) => JSON.stringify(general(a)) === JSON.stringify(general(b))

// An owner's save writes the bot. A member's save writes only the workspace
// version that other members' chats read and leaves the bot and its version
// alone, so it can neither reach a run that holds the owner's credentials nor
// make the owner's next save or task start fail as stale. The workspace version
// lasts until the owner takes it, discards it or leaves Public.
export function applyEdit(bot: Bot, patch: Partial<Bot>, owner: boolean, updatedAt: string): Bot {
  let next = { ...bot, ...patch, updatedAt }
  if (!owner) {
    const shared = { ...sharedBot(bot), ...patch }
    next = same(shared, sharedBot(bot)) ? bot : { ...bot, workspaceEdit: { ...general(shared), updatedAt } }
  }
  const edit = next.visibility === "public" && next.workspaceEdit
  return edit && !same({ ...next, ...edit }, next) ? next : { ...next, workspaceEdit: null }
}

function verifiedEmail(account: DirectoryUser) {
  if (account.disabled || !(account.passwordHash || account.emailVerified)) return
  return account.email.trim().toLowerCase()
}

export async function changeChatAccess(store: Store, bot: Bot, change: BotChatAccessChange) {
  const guests = bot.chatGuests ?? []
  if ("removeEveryone" in change) return []
  if ("removeUserId" in change) return guests.filter(guest => guest.userId !== change.removeUserId)

  const matches = (await store.listUsers()).filter(account => verifiedEmail(account) === change.addEmail)
  const [recipient] = matches
  if (matches.length !== 1 || recipient.id === bot.ownerId || recipient.grantIds.includes(bot.ownerId)) return null
  return [
    ...guests.filter(guest => guest.userId !== recipient.id && guest.email !== change.addEmail),
    { userId: recipient.id, email: change.addEmail },
  ]
}

/** People an owner can share a bot with, by name or email. The same accounts changeChatAccess accepts. */
export async function searchPeople(store: Store, ownerId: string, query: string): Promise<WorkspacePerson[]> {
  const needle = query.trim().toLowerCase()
  if (needle.length < 2) return []
  const people = (await store.listUsers()).flatMap(account => {
    const email = verifiedEmail(account)
    return email && account.id !== ownerId && !account.grantIds.includes(ownerId) ? [{ name: account.name || email, email }] : []
  })
  return people.filter(person => person.name.toLowerCase().includes(needle) || person.email.includes(needle))
    .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 8)
}

export async function canUseBot(store: Store, bot: Bot, userId: string, teamId: string | null,
  viewer = () => findDirectoryUser(store, userId)) {
  if (bot.ownerId === userId) return true
  if (!bot.enabled) return false
  if (bot.visibility === "organization" || bot.visibility === "public") return true
  if (bot.visibility === "private" && bot.chatGuests?.length) {
    // The directory ID follows team-scoped SSO sign-ins. A reused email alone cannot inherit access.
    const account = await viewer()
    return !!account && bot.chatGuests.some(guest => guest.userId === account.id && guest.email === verifiedEmail(account))
  }
  if (bot.visibility !== "team" || !teamId) return false
  // A session keeps the team it was started in, so the person must still be on that team in the directory.
  const person = await viewer()
  if (person && person.teamId !== teamId) return false
  const owner = await findDirectoryUser(store, bot.ownerId)
  return owner?.disabled === false && owner.teamId === teamId
}
