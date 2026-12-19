import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { DEFAULT_HARNESSES } from "@moyai/shared"
import { applyClaudeSettings, claudeSettingsFile } from "./claude-settings.js"

const claudeCode = DEFAULT_HARNESSES.find(harness => harness.id === "claude-code")!
const otherHarness = DEFAULT_HARNESSES.find(harness => harness.id !== "claude-code")!

async function workspace(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "moyai-claude-settings-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

it("writes configured Claude settings into a fresh workspace", async t => {
  const root = await workspace(t)
  const settings = { extraKnownMarketplaces: { internal: { source: { source: "github", repo: "org/plugins" } } } }
  await applyClaudeSettings({ claudeSettings: settings, harness: claudeCode }, root, new AbortController().signal)
  assert.deepEqual(JSON.parse(await readFile(join(root, claudeSettingsFile), "utf8")), settings)
})

it("merges over existing workspace settings, keeping unrelated keys and replacing conflicts", async t => {
  const root = await workspace(t)
  await mkdir(join(root, ".claude"), { recursive: true })
  await writeFile(join(root, claudeSettingsFile), JSON.stringify({
    permissions: { allow: ["Bash"] },
    extraKnownMarketplaces: { stale: { source: { source: "github", repo: "org/old" } }, kept: { source: { source: "github", repo: "org/kept" } } },
    env: { KEEP: "1" },
  }))
  await applyClaudeSettings({
    claudeSettings: { extraKnownMarketplaces: { stale: { source: { source: "github", repo: "org/new" } } }, env: { ADDED: "2" } },
    harness: claudeCode,
  }, root, new AbortController().signal)
  assert.deepEqual(JSON.parse(await readFile(join(root, claudeSettingsFile), "utf8")), {
    permissions: { allow: ["Bash"] },
    extraKnownMarketplaces: { stale: { source: { source: "github", repo: "org/new" } }, kept: { source: { source: "github", repo: "org/kept" } } },
    env: { KEEP: "1", ADDED: "2" },
  })
})

it("replaces an unreadable settings file and skips other harnesses and empty settings", async t => {
  const root = await workspace(t)
  await mkdir(join(root, ".claude"), { recursive: true })
  await writeFile(join(root, claudeSettingsFile), "{ not json")
  const signal = new AbortController().signal
  await applyClaudeSettings({ claudeSettings: { model: "opus" }, harness: claudeCode }, root, signal)
  assert.deepEqual(JSON.parse(await readFile(join(root, claudeSettingsFile), "utf8")), { model: "opus" })

  const untouched = await workspace(t)
  await applyClaudeSettings({ claudeSettings: { model: "opus" }, harness: otherHarness }, untouched, signal)
  await applyClaudeSettings({ claudeSettings: {}, harness: claudeCode }, untouched, signal)
  await applyClaudeSettings({ harness: claudeCode }, untouched, signal)
  await assert.rejects(readFile(join(untouched, claudeSettingsFile)), { code: "ENOENT" })
})
