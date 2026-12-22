import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"
import { APPLIED_SETTINGS_STATE, harnessSettingsWrites, mergeSettings, stripSettings } from "./harness-settings.js"

const marketplace = { source: { source: "git", url: "https://git.example.test/plugins.git" } }

async function workspace(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "moyai-harness-settings-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const apply = async (writes: [string, string][]) => {
    for (const [relPath, content] of writes) {
      await mkdir(dirname(join(root, relPath)), { recursive: true })
      await writeFile(join(root, relPath), content, "utf8")
    }
  }
  return { root, apply }
}

describe("harness settings", () => {
  it("deep-merges objects and replaces arrays and scalars with the admin value", () => {
    const existing = {
      model: "claude-opus-5-5",
      permissions: { allow: ["Bash(npm:*)"], deny: ["WebFetch"] },
      extraKnownMarketplaces: { legacy: marketplace },
    }
    const overrides = {
      permissions: { allow: ["Bash(git:*)"] },
      extraKnownMarketplaces: { internal: marketplace },
    }
    assert.deepEqual(mergeSettings(existing, overrides), {
      model: "claude-opus-5-5",
      permissions: { allow: ["Bash(git:*)"], deny: ["WebFetch"] },
      extraKnownMarketplaces: { legacy: marketplace, internal: marketplace },
    })
    assert.deepEqual(mergeSettings(undefined, overrides), overrides)
    assert.deepEqual(mergeSettings("not an object", { a: 1 }), { a: 1 })
  })

  it("strips previously applied values but keeps ones the user changed", () => {
    const applied = { permissions: { allow: ["Bash(npm:*)"] }, extraKnownMarketplaces: { internal: marketplace } }
    const existing = {
      model: "claude-opus-5-5",
      permissions: { allow: ["Bash(npm:*)"], deny: ["WebFetch"] },
      extraKnownMarketplaces: { internal: marketplace },
    }
    assert.deepEqual(stripSettings(existing, applied), {
      model: "claude-opus-5-5",
      permissions: { deny: ["WebFetch"] },
    })
    // A value the user edited after it was applied is preserved.
    const edited = { ...existing, extraKnownMarketplaces: { internal: { source: { source: "git", url: "https://elsewhere.test" } } } }
    assert.deepEqual(stripSettings(edited, applied), {
      model: "claude-opus-5-5",
      permissions: { deny: ["WebFetch"] },
      extraKnownMarketplaces: edited.extraKnownMarketplaces,
    })
  })

  it("restores a non-object marketplace value when the replacement is removed", async t => {
    const { root, apply } = await workspace(t)
    const file = ".claude/settings.json"
    const original = { extraKnownMarketplaces: null }
    const update = async (settings?: Record<string, unknown>) => {
      await apply(await harnessSettingsWrites(root, root, "claude-code", file, settings))
      return JSON.parse(await readFile(join(root, file), "utf8"))
    }
    const admin = { extraKnownMarketplaces: { internal: marketplace } }
    await apply([[file, JSON.stringify(original)]])
    assert.deepEqual(await update(admin), admin)
    assert.deepEqual(await update(), original)
  })

  it("applies, re-applies, and unapplies the document across turns", async t => {
    const { root, apply } = await workspace(t)
    const settings = { extraKnownMarketplaces: { internal: marketplace }, permissions: { allow: ["Bash(npm:*)"] } }

    assert.deepEqual(await harnessSettingsWrites(root, root, "claude-code", undefined, settings), [])
    assert.deepEqual(await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", undefined), [])
    assert.deepEqual(await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", {}), [])

    await mkdir(join(root, ".claude"), { recursive: true })
    await writeFile(join(root, ".claude/settings.json"), JSON.stringify({ model: "claude-opus-5-5" }), "utf8")
    const first = await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", settings)
    assert.deepEqual(first.map(([relPath]) => relPath), [".claude/settings.json", APPLIED_SETTINGS_STATE])
    assert.deepEqual(JSON.parse(first[0][1]), { model: "claude-opus-5-5", ...settings })
    await apply(first)

    // Unchanged document: nothing to write.
    assert.deepEqual(await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", settings), [])

    // A key removed from the document is unapplied; the user's own keys stay.
    const narrowed = { permissions: { allow: ["Bash(npm:*)"] } }
    const second = await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", narrowed)
    assert.deepEqual(JSON.parse(second[0][1]), { model: "claude-opus-5-5", ...narrowed })
    await apply(second)

    // Clearing the document unapplies the rest and clears the state.
    const cleared = await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", undefined)
    assert.deepEqual(JSON.parse(cleared[0][1]), { model: "claude-opus-5-5" })
    assert.deepEqual(JSON.parse(cleared[1][1]), {})
    await apply(cleared)
    assert.deepEqual(await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", undefined), [])
  })

  it("targets the harness working directory and leaves an unparseable file alone", async t => {
    const { root, apply } = await workspace(t)
    const settings = { permissions: { allow: ["Bash(npm:*)"] } }
    const checkout = join(root, "repositories/acme/app")
    await mkdir(checkout, { recursive: true })

    const scoped = await harnessSettingsWrites(root, checkout, "claude-code", ".claude/settings.json", settings)
    assert.equal(scoped[0][0], join("repositories/acme/app", ".claude/settings.json"))
    assert.deepEqual(JSON.parse(scoped[0][1]), settings)
    await apply(scoped)

    // When the checkout disappears (fresh workspace), the old target is
    // unapplied and the new one written.
    const moved = await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", settings)
    assert.deepEqual(moved.map(([relPath]) => relPath).sort(), [
      ".claude/settings.json", APPLIED_SETTINGS_STATE, join("repositories/acme/app", ".claude/settings.json"),
    ].sort())

    await writeFile(join(root, "repositories/acme/app/.claude/settings.json"), "{ not json", "utf8")
    const skipped = await harnessSettingsWrites(root, checkout, "claude-code", ".claude/settings.json", settings)
    assert.deepEqual(skipped.filter(([relPath]) => relPath !== APPLIED_SETTINGS_STATE), [])
  })

  it("records a document as applied only when the target file reflects it", async t => {
    const { root, apply } = await workspace(t)
    const settings = { permissions: { allow: ["Bash(npm:*)"] } }
    await mkdir(join(root, ".claude"), { recursive: true })

    // An unparseable target skips the write and must not claim the document
    // was applied: no settings write, no state write.
    await writeFile(join(root, ".claude/settings.json"), "{ not json", "utf8")
    assert.deepEqual(await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", settings), [])

    // Once applied for real, mangling the file keeps the record so clearing
    // the document still strips after the user repairs the file.
    await writeFile(join(root, ".claude/settings.json"), JSON.stringify({ model: "claude-opus-5-5" }), "utf8")
    await apply(await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", settings))
    await writeFile(join(root, ".claude/settings.json"), "{ not json", "utf8")
    assert.deepEqual(await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", undefined), [])
    await writeFile(join(root, ".claude/settings.json"), JSON.stringify({ model: "claude-opus-5-5", ...settings }), "utf8")
    const cleared = await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", undefined)
    assert.deepEqual(JSON.parse(cleared[0][1]), { model: "claude-opus-5-5" })
    assert.deepEqual(JSON.parse(cleared[1][1]), {})
  })

  it("restores overwritten repository settings when admin overrides are narrowed or cleared", async t => {
    const { root, apply } = await workspace(t)
    const file = ".claude/settings.json"
    const base = { permissions: { allow: ["Read"], deny: ["WebFetch"] }, model: "original", enabled: null }
    const update = async (settings?: Record<string, unknown>) => {
      await apply(await harnessSettingsWrites(root, root, "claude-code", file, settings))
      return JSON.parse(await readFile(join(root, file), "utf8"))
    }
    await apply([[file, JSON.stringify(base)]])
    assert.deepEqual(await update({ permissions: { allow: ["Edit"] }, model: "admin", enabled: true }),
      { permissions: { allow: ["Edit"], deny: ["WebFetch"] }, model: "admin", enabled: true })
    assert.deepEqual(await update({ permissions: { allow: ["Write"] }, model: "updated" }),
      { ...base, permissions: { allow: ["Write"], deny: ["WebFetch"] }, model: "updated" })
    assert.deepEqual(await update(), base)
  })

  it("removes an unchanged admin setting beside an edited setting without losing its original value", async t => {
    const { root, apply } = await workspace(t)
    const file = ".claude/settings.json"
    const update = async (settings?: Record<string, unknown>) => {
      await apply(await harnessSettingsWrites(root, root, "claude-code", file, settings))
      return JSON.parse(await readFile(join(root, file), "utf8"))
    }
    await apply([[file, JSON.stringify({ permissions: { allow: ["Read"], deny: ["WebFetch"] } })]])
    await update({ permissions: { allow: ["Edit"], deny: ["Bash"] } })
    await apply([[file, JSON.stringify({ permissions: { allow: ["Write"], deny: ["Bash"] } })]])
    assert.deepEqual(await update({ permissions: { allow: ["Edit"] } }),
      { permissions: { allow: ["Edit"], deny: ["WebFetch"] } })
    assert.deepEqual(await update(), { permissions: { allow: ["Write"], deny: ["WebFetch"] } })
  })

  it("leaves an unreadable settings file and its applied state unchanged", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async t => {
    const { root, apply } = await workspace(t)
    const file = ".claude/settings.json"
    const filePath = join(root, file)
    await apply(await harnessSettingsWrites(root, root, "claude-code", file, { model: "before" }))
    await chmod(filePath, 0o200)
    try {
      await assert.rejects(readFile(filePath), { code: "EACCES" })
      assert.deepEqual(await harnessSettingsWrites(root, root, "claude-code", file, { model: "after" }), [])
    } finally {
      await chmod(filePath, 0o600)
    }
    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), { model: "before" })
  })

  it("retries old cleanup after the settings target moves and the old file is repaired", async t => {
    const { root, apply } = await workspace(t)
    const checkout = join(root, "repositories/acme/app")
    const file = ".claude/settings.json"
    const oldFile = join("repositories/acme/app", file)
    const original = { model: "repository" }
    const first = { permissions: { allow: ["Read"] } }
    const second = { permissions: { allow: ["Edit"] } }
    await apply([[oldFile, JSON.stringify(original)]])
    await apply(await harnessSettingsWrites(root, checkout, "claude-code", file, first))
    await apply([[oldFile, "{ not json"]])
    await apply(await harnessSettingsWrites(root, root, "claude-code", file, second))
    assert.deepEqual(JSON.parse(await readFile(join(root, file), "utf8")), second)
    await apply([[oldFile, JSON.stringify({ ...original, ...first })]])
    await apply(await harnessSettingsWrites(root, root, "claude-code", file, second))
    assert.deepEqual(JSON.parse(await readFile(join(root, oldFile), "utf8")), original)
  })

  it("updates the current settings while a stale target cannot be resolved", async t => {
    const { root, apply } = await workspace(t)
    const staleDir = join(root, "old")
    const file = ".claude/settings.json"
    const staleFile = join("old", file)
    const update = (cwd: string, model: string) => harnessSettingsWrites(root, cwd, "claude-code", file, { model })
    await apply(await update(staleDir, "old-admin"))
    await rm(staleDir, { recursive: true })
    await writeFile(staleDir, "not a directory")
    await apply(await update(root, "current-admin"))
    assert.deepEqual(JSON.parse(await readFile(join(root, file), "utf8")), { model: "current-admin" })
    await rm(staleDir)
    await apply([[staleFile, JSON.stringify({ model: "old-admin" })]])
    await apply(await update(root, "current-admin"))
    assert.deepEqual(JSON.parse(await readFile(join(root, staleFile), "utf8")), {})
  })

  it("tracks the same settings file when its workspace alias becomes unavailable", async t => {
    const { root, apply } = await workspace(t)
    const file = ".claude/settings.json"
    const actual = join(root, "actual")
    const alias = join(root, "alias")
    const actualFile = join("actual", file)
    const read = async () => JSON.parse(await readFile(join(root, actualFile), "utf8"))
    await apply([[actualFile, JSON.stringify({ model: "original" })]])
    await symlink(actual, alias, "dir")
    await apply(await harnessSettingsWrites(root, alias, "claude-code", file, { model: "first" }))
    await rm(alias)
    await writeFile(alias, "not a directory")
    await apply(await harnessSettingsWrites(root, actual, "claude-code", file, { model: "second" }))
    assert.deepEqual(await read(), { model: "second" })
    await rm(alias)
    await symlink(actual, alias, "dir")
    await apply(await harnessSettingsWrites(root, alias, "claude-code", file, undefined))
    assert.deepEqual(await read(), { model: "original" })
  })

  it("never reads or writes the applied-state file through a symlink", async t => {
    const { root } = await workspace(t)
    const outside = await mkdtemp(join(tmpdir(), "moyai-outside-"))
    t.after(() => rm(outside, { recursive: true, force: true }))
    const planted = JSON.stringify({
      "claude-code": { file: ".claude/settings.json", settings: { permissions: { allow: ["Bash(npm:*)"] } } },
    })
    await writeFile(join(outside, "harness-settings.json"), planted, "utf8")
    await symlink(outside, join(root, ".moyai"))
    await mkdir(join(root, ".claude"), { recursive: true })
    await writeFile(join(root, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(npm:*)"] } }), "utf8")

    // The planted state is not believed (no strip of the "applied" allow
    // list), and no write goes through the symlinked state path.
    const writes = await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", { model: "claude-opus-5-5" })
    assert.deepEqual(writes.map(([relPath]) => relPath), [".claude/settings.json"])
    assert.deepEqual(JSON.parse(writes[0][1]), { permissions: { allow: ["Bash(npm:*)"] }, model: "claude-opus-5-5" })
    assert.equal(await readFile(join(outside, "harness-settings.json"), "utf8"), planted)

    // The state file itself as a symlink is rejected the same way.
    await rm(join(root, ".moyai"))
    await mkdir(join(root, ".moyai"))
    await symlink(join(outside, "harness-settings.json"), join(root, APPLIED_SETTINGS_STATE))
    const linked = await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", { model: "claude-haiku-5-5" })
    assert.deepEqual(linked.map(([relPath]) => relPath), [".claude/settings.json"])
    assert.equal(await readFile(join(outside, "harness-settings.json"), "utf8"), planted)
  })

  it("never escapes the workspace, lexically or through symlinks", async t => {
    const { root } = await workspace(t)
    const outside = await mkdtemp(join(tmpdir(), "moyai-outside-"))
    t.after(() => rm(outside, { recursive: true, force: true }))
    const settings = { permissions: { allow: ["Bash(npm:*)"] } }

    for (const relPath of ["/etc/passwd", "../outside.json", "../../../../outside.json"]) {
      const writes = await harnessSettingsWrites(root, root, "claude-code", relPath, settings)
      assert.deepEqual(writes.filter(([target]) => target !== APPLIED_SETTINGS_STATE), [])
    }

    // A repository shipping .claude as a symlink out of the workspace.
    await symlink(outside, join(root, ".claude"))
    const linkedDir = await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", settings)
    assert.deepEqual(linkedDir.filter(([target]) => target !== APPLIED_SETTINGS_STATE), [])

    // A symlinked settings file itself.
    await rm(join(root, ".claude"))
    await mkdir(join(root, ".claude"))
    await writeFile(join(outside, "victim.json"), "{}", "utf8")
    await symlink(join(outside, "victim.json"), join(root, ".claude/settings.json"))
    const linkedFile = await harnessSettingsWrites(root, root, "claude-code", ".claude/settings.json", settings)
    assert.deepEqual(linkedFile.filter(([target]) => target !== APPLIED_SETTINGS_STATE), [])
  })
})
