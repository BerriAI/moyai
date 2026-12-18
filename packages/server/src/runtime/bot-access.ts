import type { Bot } from "@moyai/shared"
import { findDirectoryUser } from "../auth/accounts.js"
import type { Store } from "../db/store.js"

export async function canUseBot(store: Store, bot: Bot, userId: string, teamId: string | null) {
  if (bot.ownerId === userId) return true
  if (!bot.enabled) return false
  if (bot.visibility === "organization") return true
  if (bot.visibility !== "team" || !teamId) return false
  const owner = await findDirectoryUser(store, bot.ownerId)
  return owner?.disabled === false && owner.teamId === teamId
}
