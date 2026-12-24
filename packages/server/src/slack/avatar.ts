import { createHmac, timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import { botAvatarPreset, slackCustomizeScope, type Bot } from "@moyai/shared"
import { WebAPIPlatformError, type WebClient } from "@slack/web-api"
import sharp from "sharp"

export type SlackAuthorship = { username: string; icon_url?: string }

export function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

export function safeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined
  try {
    const url = new URL(value)
    return url.protocol === "https:" ? url.toString() : undefined
  } catch {
    return undefined
  }
}

export async function withSlackAuthorship<T>(
  author: SlackAuthorship | undefined,
  send: (author?: SlackAuthorship) => Promise<T>,
) {
  try {
    return await send(author)
  } catch (error) {
    if (!author || !(error instanceof WebAPIPlatformError)
      || error.data.error !== "missing_scope" || !("needed" in error.data) || error.data.needed !== slackCustomizeScope) throw error
    return send()
  }
}

export async function slackUserAuthorship(bot: WebClient, slackUserId: string): Promise<SlackAuthorship | undefined> {
  const response = await bot.users.info({ user: slackUserId }).catch(() => null)
  const user = response?.ok ? response.user : undefined
  if (!user) return undefined
  const profile = user.profile
  const username = firstNonEmpty(
    profile?.display_name_normalized,
    profile?.display_name,
    profile?.real_name_normalized,
    profile?.real_name,
    user.real_name,
    user.name,
  )
  if (!username) return undefined
  const icon_url = safeHttpsUrl(profile?.image_192 ?? profile?.image_72 ?? profile?.image_512 ?? profile?.image_48)
  return icon_url ? { username, icon_url } : { username }
}

const tints = {
  original: undefined, violet: "#b7a4eb", blue: "#91bdf0", teal: "#76c9b1",
  amber: "#f4b366", rose: "#f3a2b9", slate: "#a5b0c2",
}

// Slack caches icon_url by URL, so add a version in front whenever avatarPng renders
// differently. Older versions still verify so links in posted messages keep working.
const signatureVersions = ["v2", "v1"]

export function avatarSignature(secret: string, installation: string, bot: Bot, version = signatureVersions[0]) {
  return createHmac("sha256", secret)
    .update(JSON.stringify([`slack-bot-avatar:${version}`, installation, bot.id, bot.avatarIcon, bot.avatarColor]))
    .digest("hex")
}

export function validAvatarSignature(signature: string, secret: string, installation: string, bot: Bot) {
  const given = Buffer.from(signature, "hex")
  return signatureVersions.some(version =>
    timingSafeEqual(given, Buffer.from(avatarSignature(secret, installation, bot, version), "hex")))
}

export async function avatarPng(bot: Bot) {
  const file = `bot-avatars/${botAvatarPreset(bot.avatarIcon)}.webp`
  const bytes = await readFile(new URL(`../../../web/dist/${file}`, import.meta.url)).catch(error => {
    if (error.code !== "ENOENT") throw error
    return readFile(new URL(`../../../web/src/public/${file}`, import.meta.url))
  })
  // Slack flattens any transparency onto white, so the avatar must be a fully
  // opaque square: trim the art's built-in padding, crop it to cover the whole
  // frame, and fill the silhouette gaps with the tint (black when untinted).
  const art = await sharp(bytes).trim().toBuffer()
  const background = tints[bot.avatarColor] ?? "#000000"
  const image = sharp(art).resize(512, 512, { fit: "cover" })
  return image.flatten({ background }).png().toBuffer()
}
