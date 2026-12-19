import { createHmac, timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import { botAvatarPreset, type Bot } from "@moyai/shared"
import sharp from "sharp"

export type SlackAuthorship = { username: string; icon_url: string }

const tints = {
  original: undefined, violet: "#b7a4eb", blue: "#91bdf0", teal: "#76c9b1",
  amber: "#f4b366", rose: "#f3a2b9", slate: "#a5b0c2",
}

export function avatarSignature(secret: string, installation: string, bot: Bot) {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["slack-bot-avatar:v1", installation, bot.id, bot.avatarIcon, bot.avatarColor]))
    .digest("hex")
}

export function validAvatarSignature(signature: string, expected: string) {
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))
}

export async function avatarPng(bot: Bot) {
  const file = `bot-avatars/${botAvatarPreset(bot.avatarIcon)}.webp`
  const bytes = await readFile(new URL(`../../../web/dist/${file}`, import.meta.url)).catch(error => {
    if (error.code !== "ENOENT") throw error
    return readFile(new URL(`../../../web/src/public/${file}`, import.meta.url))
  })
  const tint = tints[bot.avatarColor]
  const size = 512
  const inset = tint ? 48 : 0
  const background = tint ?? "#00000000"
  const image = sharp(bytes).resize(size - 2 * inset, size - 2 * inset, { fit: "contain", background })
  const composed = tint
    ? image.extend({ top: inset, bottom: inset, left: inset, right: inset, background: tint }).flatten({ background: tint })
    : image
  return composed.png().toBuffer()
}
