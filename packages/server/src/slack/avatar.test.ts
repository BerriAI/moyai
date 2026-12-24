import assert from "node:assert/strict"
import { test } from "node:test"
import { botAvatarColors, botAvatarPresets, type Bot } from "@moyai/shared"
import sharp from "sharp"
import { avatarPng } from "./avatar.js"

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
