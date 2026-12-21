import { sharedBot, type Bot, type BotChatAccessChange } from "@moyai/shared"
import { findDirectoryUser } from "../auth/accounts.js"
import type { DirectoryUser, Store } from "../db/store.js"

const text = ({ name, description, systemPrompt }: Bot) => ({ name, description, systemPrompt })

// A member's save changes only what shared chats read. The bot's own text is
// what the owner's chats, tasks, Slack replies and automations run, so only an
// owner save writes it. A bot that is not public has the owner's text alone.
export function applyEdit(bot: Bot, patch: Partial<Bot>, owner: boolean): Bot {
  const { avatarIcon = bot.avatarIcon, avatarColor = bot.avatarColor } = patch
  const next = owner ? { ...bot, ...patch } : { ...bot, avatarIcon, avatarColor }
  const shared = text({ ...sharedBot(bot), ...patch })
  const same = JSON.stringify(shared) === JSON.stringify(text(next))
  return { ...next, workspaceEdit: next.visibility !== "public" || same ? null : shared }
}

function verifiedEmail(account: DirectoryUser) {
  if (account.disabled || !(account.passwordHash || account.emailVerified)) return
  return account.email.trim().toLowerCase()
}

export async function changeChatAccess(store: Store, bot: Bot, change: BotChatAccessChange) {
  const guests = bot.chatGuests ?? []
  if ("removeUserId" in change) return guests.filter(guest => guest.userId !== change.removeUserId)

  const matches = (await store.listUsers()).filter(account => verifiedEmail(account) === change.addEmail)
  const [recipient] = matches
  if (matches.length !== 1 || recipient.id === bot.ownerId || recipient.grantIds.includes(bot.ownerId)) return null
  return [
    ...guests.filter(guest => guest.userId !== recipient.id && guest.email !== change.addEmail),
    { userId: recipient.id, email: change.addEmail },
  ]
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
  const owner = await findDirectoryUser(store, bot.ownerId)
  return owner?.disabled === false && owner.teamId === teamId
}
