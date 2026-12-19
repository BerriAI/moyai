import assert from "node:assert/strict"
import { it } from "node:test"
import { zipSync, strToU8, type Zippable } from "fflate"
import { buildSkillArchive, readSkillArchive, readSkillZip } from "./skill-archive.js"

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

it("builds archives that round-trip through the reader with UTF-8 content intact", async () => {
  const instructions = "---\nname: new-skill\ndescription: Épreuve ✓\n---\n\n# Steps\n"
  const built = buildSkillArchive({ "SKILL.md": instructions, "references/notes.txt": "extra" })
  const preview = await readSkillArchive(built)
  assert.equal(preview.instructions, instructions)
  assert.deepEqual(preview.files, ["SKILL.md", "references/notes.txt"])
  const saved = new Map<string, boolean>()
  await readSkillArchive(built, async (path, _data, executable) => { saved.set(path, executable) })
  assert.deepEqual([...saved], [["SKILL.md", false], ["references/notes.txt", false]])
})
