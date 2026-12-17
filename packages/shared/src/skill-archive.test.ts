import assert from "node:assert/strict"
import { it } from "node:test"
import { zipSync, strToU8, type Zippable } from "fflate"
import { packSkillArchive, readSkillArchive, readSkillZip } from "./skill-archive.js"

const manifest = "# Release notes\n\nRead references/format.txt."
const archive = (extra: Zippable = {}) => Buffer.from(zipSync({ "SKILL.md": strToU8(manifest), ...extra }, { level: 0 }))

it("previews the root instructions and unpacks binary and executable support files", async () => {
  const bytes = archive({
    "references/format.txt": strToU8("Example"),
    "files/example.bin": new Uint8Array([0, 128, 255]),
    "scripts/format": [strToU8("example"), { os: 3, attrs: 0o100755 << 16 }],
  })
  const preview = await readSkillArchive(bytes)
  assert.equal(preview.instructions, manifest)
  assert.deepEqual(preview.files, ["SKILL.md", "references/format.txt", "files/example.bin", "scripts/format"])
  const saved = new Map<string, { data: Buffer; executable: boolean }>()
  await readSkillArchive(bytes, async (path, data, executable) => { saved.set(path, { data, executable }) })
  assert.deepEqual(saved.get("files/example.bin"), { data: Buffer.from([0, 128, 255]), executable: false })
  assert.equal(saved.get("scripts/format")?.executable, true)
})

it("rejects unsafe paths, symlinks, duplicates and malformed archives", async () => {
  for (const path of ["/absolute", "../outside", "a/../../outside", "./other", "a//b", "a\\b", "C:/other", "a\0b"]) {
    await assert.rejects(readSkillArchive(archive({ [path]: strToU8("x") })), path)
  }
  await assert.rejects(readSkillArchive(archive({ link: [strToU8("target"), { os: 3, attrs: 0o120777 << 16 }] })))
  const duplicate = archive({ "OTHER.md": strToU8("second") })
  await assert.rejects(readSkillArchive(Buffer.from(duplicate.toString("latin1").replaceAll("OTHER.md", "SKILL.md"), "latin1")))
  await assert.rejects(readSkillArchive(Buffer.from(zipSync({ "missing.md": strToU8("missing") }))))
  await assert.rejects(readSkillArchive(archive({ "SKILL.md": new Uint8Array([255]) })))
  const corrupt = archive()
  corrupt[corrupt.indexOf(manifest)] ^= 1
  await assert.rejects(readSkillArchive(corrupt), /Corrupt/)
  await assert.rejects(readSkillZip(new Response("unavailable", { status: 503 })))
})

it("enforces LiteLLM's unpacked archive limits before saving the oversized entry", async () => {
  const MiB = 1024 * 1024
  await assert.rejects(readSkillArchive(archive({ "SKILL.md": new Uint8Array(MiB + 1) })))
  await assert.rejects(readSkillArchive(archive({ other: new Uint8Array(10 * MiB + 1) })))
  const tooMany = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [String(i), new Uint8Array()]))
  await assert.rejects(readSkillArchive(archive(tooMany)), /Too many/)
})

it("packs a valid skill ZIP archive that round-trips through readSkillArchive", async () => {
  const bytes = packSkillArchive([
    { path: "SKILL.md", content: manifest },
    { path: "references/guide.md", content: "Guide body\n" },
    { path: "scripts/run.sh", content: "#!/bin/sh\necho ok\n", executable: true },
  ])
  const preview = await readSkillArchive(bytes)
  assert.equal(preview.instructions, manifest)
  assert.deepEqual(preview.files, ["SKILL.md", "references/guide.md", "scripts/run.sh"])
  const saved = new Map<string, { data: Buffer; executable: boolean }>()
  await readSkillArchive(bytes, async (path, data, executable) => { saved.set(path, { data, executable }) })
  assert.equal(saved.get("scripts/run.sh")?.executable, true)
  assert.equal(saved.get("references/guide.md")?.executable, false)
  assert.throws(() => packSkillArchive([{ path: "../escape.md", content: "x" }, { path: "SKILL.md", content: "x" }]))
  assert.throws(() => packSkillArchive([{ path: "other.md", content: "x" }]), /Missing SKILL\.md/)
})
