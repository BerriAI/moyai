import assert from "node:assert/strict"
import { test } from "node:test"
import { botAvatarColors, botAvatarPresets, type Bot } from "@moyai/shared"
import sharp from "sharp"
import { avatarPng, avatarSignature, validAvatarSignature } from "./avatar.js"

test("every bot avatar renders as an opaque 512px square", async () => {
  for (const avatarIcon of botAvatarPresets) {
    for (const avatarColor of botAvatarColors) {
      const png = await avatarPng({ avatarIcon, avatarColor } as Bot)
      const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
      assert.deepEqual([info.width, info.height], [512, 512], `${avatarIcon}/${avatarColor}`)
      let transparent = 0
      for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) transparent++
      assert.equal(transparent, 0, `${avatarIcon}/${avatarColor}`)
    }
  }
})

test("untinted bot avatars fill their gaps with black, never white", async () => {
  const { data } = await sharp(await avatarPng({ avatarIcon: "moyai", avatarColor: "original" } as Bot))
    .raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual(Array.from(data.subarray(0, 3)), [0, 0, 0])
})

test("avatar links signed before a render change still verify", () => {
  const bot = { id: "bot-1", avatarIcon: "fox", avatarColor: "violet" } as Bot
  const current = avatarSignature("secret", "install", bot)
  const previous = avatarSignature("secret", "install", bot, "v1")
  assert.notEqual(current, previous)
  assert.ok(validAvatarSignature(current, "secret", "install", bot))
  assert.ok(validAvatarSignature(previous, "secret", "install", bot))
  assert.ok(!validAvatarSignature(avatarSignature("other", "install", bot), "secret", "install", bot))
  assert.ok(!validAvatarSignature(avatarSignature("secret", "install", bot, "v0"), "secret", "install", bot))
})
