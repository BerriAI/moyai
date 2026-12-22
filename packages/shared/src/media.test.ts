import assert from "node:assert/strict"
import { test } from "node:test"
import { sharedMediaInfo, sharedMediaType } from "./media.js"

const bytes = (...parts: (string | number[])[]) =>
  Uint8Array.from(parts.flatMap(part => typeof part === "string" ? [...part].map(char => char.charCodeAt(0)) : part))

test("shared media types come from bytes, and only formats browsers show inline pass", () => {
  assert.equal(sharedMediaType(bytes([0x89], "PNG\r\n", [0x1a, 0x0a])), "image/png")
  assert.equal(sharedMediaType(bytes([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg")
  assert.equal(sharedMediaType(bytes("GIF89a")), "image/gif")
  assert.equal(sharedMediaType(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8 ")), "image/webp")
  assert.equal(sharedMediaType(bytes([0, 0, 0, 0x20], "ftypisom")), "video/mp4")
  assert.equal(sharedMediaType(bytes([0, 0, 0, 0x20], "ftypmp42")), "video/mp4")
  // QuickTime, audio-only and still-image brands share the container but are not inline video.
  for (const brand of ["qt  ", "M4A ", "heic", "avif"]) assert.equal(sharedMediaType(bytes([0, 0, 0, 0x20], "ftyp" + brand)), undefined)
  const ebml = [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82]
  assert.equal(sharedMediaType(bytes(ebml, [0x84], "webm")), "video/webm")
  assert.equal(sharedMediaType(bytes(ebml, [0x88], "matroska")), undefined)
  assert.equal(sharedMediaType(bytes("<svg onload=alert(1)>")), undefined)
  assert.equal(sharedMediaType(bytes("<!doctype html>")), undefined)
  assert.equal(sharedMediaType(new Uint8Array()), undefined)
  assert.deepEqual(sharedMediaInfo("video/webm"), { kind: "video", extension: "webm", maxBytes: 50 * 1024 * 1024 })
  assert.deepEqual(sharedMediaInfo("image/jpeg"), { kind: "image", extension: "jpg", maxBytes: 10 * 1024 * 1024 })
})
