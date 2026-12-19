import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { harnessSettingsEntry, mergeSettings } from "./harness-settings.js"

describe("harness settings", () => {
  it("deep-merges objects and replaces arrays and scalars with the admin value", () => {
    const existing = {
      model: "claude-opus-5-5",
      permissions: { allow: ["Bash(npm:*)"], deny: ["WebFetch"] },
      extraKnownMarketplaces: { legacy: { source: { source: "git", url: "https://git.example.test/old.git" } } },
    }
    const overrides = {
      permissions: { allow: ["Bash(git:*)"] },
      extraKnownMarketplaces: { internal: { source: { source: "git", url: "https://git.example.test/plugins.git" } } },
    }
    assert.deepEqual(mergeSettings(existing, overrides), {
      model: "claude-opus-5-5",
      permissions: { allow: ["Bash(git:*)"], deny: ["WebFetch"] },
      extraKnownMarketplaces: {
        legacy: { source: { source: "git", url: "https://git.example.test/old.git" } },
        internal: { source: { source: "git", url: "https://git.example.test/plugins.git" } },
      },
    })
    assert.deepEqual(mergeSettings(undefined, overrides), overrides)
    assert.deepEqual(mergeSettings("not an object", { a: 1 }), { a: 1 })
  })

  it("builds the settings file write, merging over an existing workspace file", async t => {
    const workspace = await mkdtemp(join(tmpdir(), "moyai-harness-settings-"))
    t.after(() => rm(workspace, { recursive: true, force: true }))
    const settings = { extraKnownMarketplaces: { internal: { source: { source: "git", url: "https://git.example.test/plugins.git" } } } }

    assert.equal(await harnessSettingsEntry(workspace, workspace, undefined, settings), undefined)
    assert.equal(await harnessSettingsEntry(workspace, workspace, ".claude/settings.json", undefined), undefined)
    assert.equal(await harnessSettingsEntry(workspace, workspace, ".claude/settings.json", {}), undefined)

    const fresh = await harnessSettingsEntry(workspace, workspace, ".claude/settings.json", settings)
    assert.equal(fresh?.[0], ".claude/settings.json")
    assert.deepEqual(JSON.parse(fresh![1]), settings)

    await mkdir(join(workspace, ".claude"), { recursive: true })
    await writeFile(join(workspace, ".claude/settings.json"), JSON.stringify({ model: "claude-opus-5-5" }), "utf8")
    const merged = await harnessSettingsEntry(workspace, workspace, ".claude/settings.json", settings)
    assert.deepEqual(JSON.parse(merged![1]), { model: "claude-opus-5-5", ...settings })

    // An unparseable existing file is left alone rather than clobbered.
    await writeFile(join(workspace, ".claude/settings.json"), "{ not json", "utf8")
    assert.equal(await harnessSettingsEntry(workspace, workspace, ".claude/settings.json", settings), undefined)
  })

  it("targets the harness working directory and never escapes the workspace", async t => {
    const workspace = await mkdtemp(join(tmpdir(), "moyai-harness-settings-"))
    t.after(() => rm(workspace, { recursive: true, force: true }))
    const settings = { permissions: { allow: ["Bash(npm:*)"] } }
    const checkout = join(workspace, "repositories/acme/app")
    await mkdir(checkout, { recursive: true })

    // Single repository checkout: the settings file lands inside it, as a
    // workspace-root-relative path for the writer.
    const scoped = await harnessSettingsEntry(workspace, checkout, ".claude/settings.json", settings)
    assert.equal(scoped?.[0], join("repositories/acme/app", ".claude/settings.json"))
    assert.deepEqual(JSON.parse(scoped![1]), settings)

    // Escapes are dropped: absolute targets and traversal out of the workspace.
    assert.equal(await harnessSettingsEntry(workspace, workspace, "/etc/passwd", settings), undefined)
    assert.equal(await harnessSettingsEntry(workspace, workspace, "../outside.json", settings), undefined)
    assert.equal(await harnessSettingsEntry(workspace, checkout, "../../../../outside.json", settings), undefined)
  })
})
