import assert from "node:assert/strict"
import { it } from "node:test"
import sharp from "sharp"
import { sessionThumbnail } from "./session-thumbnail.js"

it("makes a small square still of a picture, and nothing of bytes that are not one", async () => {
  const wide = await sharp({ create: { width: 1200, height: 400, channels: 3, background: "#3a4cff" } }).png().toBuffer()
  const thumbnail = await sessionThumbnail(wide)
  assert.ok(thumbnail)
  const { format, width, height } = await sharp(thumbnail).metadata()
  assert.deepEqual([format, width, height], ["webp", 64, 64])
  assert.ok(thumbnail.length < wide.length)
  assert.equal(await sessionThumbnail(Buffer.from("not an image")), undefined)
})
