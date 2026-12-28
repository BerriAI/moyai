import assert from "node:assert/strict"
import { it } from "node:test"
import { zipSync, strToU8, type Zippable } from "fflate"
import { buildSkillArchive, pluginSkillArchive, readSkillArchive, readSkillZip } from "./skill-archive.js"

const manifest = "# Release notes\n\nRead references/format.txt."
const archive = (extra: Zippable = {}) => Buffer.from(zipSync({ "SKILL.md": strToU8(manifest), ...extra }, { level: 0 }))

it("isolates the matching plugin skill and rejects ambiguous or unsafe bundles", async () => {
  const plugin = buildSkillArchive({
    "wrapper/skills/other/SKILL.md": "Other",
    "wrapper/skills/review/SKILL.md": manifest,
    "wrapper/skills/review/scripts/check": "run",
    "wrapper/skills/review/agents/editor.md": "Editor",
    "wrapper/agents/unrelated.md": "Unrelated",
    "wrapper/.claude-plugin/plugin.json": "{}",
  }, new Set(["wrapper/skills/review/scripts/check"]))
  const zip = await pluginSkillArchive(plugin, "review")
  const preview = await readSkillArchive(zip, async (path, _content, executable) => {
    assert.equal(executable, path === "scripts/check")
  })
  assert.deepEqual(preview, { instructions: manifest, files: ["SKILL.md", "scripts/check", "agents/editor.md"] })
  await assert.rejects(pluginSkillArchive(plugin, "unknown"))
  await assert.rejects(pluginSkillArchive(buildSkillArchive({ "skills/review/SKILL.md": manifest, "../unsafe": "" }), "review"))
  for (const path of ["SKILL.md", "skills/only/SKILL.md"]) {
    const single = buildSkillArchive({ [path]: manifest, "hooks/hooks.json": "{}" })
    assert.deepEqual((await readSkillArchive(await pluginSkillArchive(single, "review"))).files, ["SKILL.md"])
  }
})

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

it("accepts folder entries, a single wrapping folder and OS metadata files", async () => {
  const folder = [new Uint8Array(), { os: 3, attrs: 0o040755 << 16 }] as const
  const layouts: Zippable[] = [
    // `zip -r skill.zip .` records every folder as its own entry.
    { "references/": [...folder], "references/format.txt": strToU8("Example"), "scripts/": new Uint8Array(), "scripts/format": [strToU8("example"), { os: 3, attrs: 0o100755 << 16 }] },
    // Finder's Compress on the skill folder: wrapped, with resource forks.
    {
      "release-notes/": [...folder], "release-notes/SKILL.md": strToU8(manifest), "release-notes/.DS_Store": strToU8("x"),
      "release-notes/references/format.txt": strToU8("Example"), "release-notes/scripts/format": [strToU8("example"), { os: 3, attrs: 0o100755 << 16 }],
      "__MACOSX/": [...folder], "__MACOSX/release-notes/._SKILL.md": strToU8("fork"),
    },
  ]
  for (const [index, layout] of layouts.entries()) {
    const bytes = index ? Buffer.from(zipSync(layout, { level: 0 })) : archive(layout)
    assert.deepEqual((await readSkillArchive(bytes)).files, ["SKILL.md", "references/format.txt", "scripts/format"])
    const saved = new Map<string, boolean>()
    const unpacked = await readSkillArchive(bytes, async (path, _data, executable) => { saved.set(path, executable) })
    assert.equal(unpacked.instructions, manifest)
    assert.deepEqual([...saved], [["SKILL.md", false], ["references/format.txt", false], ["scripts/format", true]])
  }
})

it("keeps the safety checks on folder entries, wrapped archives and skipped files", async () => {
  const zipped = (files: Zippable) => Buffer.from(zipSync(files, { level: 0 }))
  for (const path of ["../", "a/../../", "/", "a//", "a\\b/", "C:/"]) {
    await assert.rejects(readSkillArchive(archive({ [path]: new Uint8Array() })), path)
  }
  for (const path of ["__MACOSX/../outside", "__MACOSX//x", "a/../.DS_Store"]) {
    await assert.rejects(readSkillArchive(archive({ [path]: strToU8("x") })), path)
  }
  // A folder entry holds no data, and a symlink is not a folder.
  await assert.rejects(readSkillArchive(archive({ "data/": strToU8("x") })))
  await assert.rejects(readSkillArchive(archive({ "link/": [new Uint8Array(), { os: 3, attrs: 0o120777 << 16 }] })))
  // Only one folder holding everything counts as the root.
  await assert.rejects(readSkillArchive(zipped({ "one/SKILL.md": strToU8(manifest), "two/notes.txt": strToU8("x") })), /Missing/)
  await assert.rejects(readSkillArchive(zipped({ "one/SKILL.md": strToU8(manifest), "notes.txt": strToU8("x") })), /Missing/)
  await assert.rejects(readSkillArchive(zipped({ "one/two/SKILL.md": strToU8(manifest) })), /Missing/)
  await assert.rejects(readSkillArchive(zipped({ "one/SKILL.md": strToU8(manifest), "one/../../outside": strToU8("x") })))
  const saved: string[] = []
  await readSkillArchive(zipped({ "one/SKILL.md": strToU8(manifest), "one/a/b.txt": strToU8("x") }), async path => { saved.push(path) })
  assert.deepEqual(saved, ["SKILL.md", "a/b.txt"])
  // Size limits still apply to the wrapped manifest and to skipped metadata.
  const MiB = 1024 * 1024
  await assert.rejects(readSkillArchive(zipped({ "one/SKILL.md": new Uint8Array(MiB + 1).fill(32) })))
  const filler = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`__MACOSX/${i}`, new Uint8Array(9 * MiB)]))
  await assert.rejects(readSkillArchive(archive(filler)))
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
