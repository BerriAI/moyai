import { canEditBot, type Bot, type BotChatAccessChange } from "@moyai/shared"
import { findDirectoryUser } from "../auth/accounts.js"
import type { DirectoryUser, Store } from "../db/store.js"

export function forOwnerRun(bot: Bot): Bot {
  return bot.ownerSettings ? { ...bot, ...bot.ownerSettings } : bot
}

// A workspace editor can publish new instructions to shared chats. Only an
// owner save can introduce text into a run that holds the owner's credentials.
export function ownerSettingsAfterEdit(bot: Bot, patch: Partial<Bot>, userId: string) {
  const trusted = bot.ownerSettings ?? bot
  const { name, description, systemPrompt } = userId === bot.ownerId ? { ...trusted, ...patch } : trusted
  const next = { ...bot, ...patch }
  if (name === next.name && description === next.description && systemPrompt === next.systemPrompt) return null
  return { name, description, systemPrompt }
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
  if (canEditBot(bot, userId)) return true
  if (!bot.enabled) return false
  if (bot.visibility === "organization") return true
  if (bot.visibility === "private" && bot.chatGuests?.length) {
    // The directory ID follows team-scoped SSO sign-ins. A reused email alone cannot inherit access.
    const account = await viewer()
    return !!account && bot.chatGuests.some(guest => guest.userId === account.id && guest.email === verifiedEmail(account))
  }
  if (bot.visibility !== "team" || !teamId) return false
  const owner = await findDirectoryUser(store, bot.ownerId)
  return owner?.disabled === false && owner.teamId === teamId
}
