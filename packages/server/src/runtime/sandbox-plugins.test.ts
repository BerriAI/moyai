import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import type { Blueprint, RunnerActivity } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import type { SandboxProvider } from "./opensandbox.js"
import { GitPluginLoader } from "./git-plugin-loader.js"
import { SandboxRegistry } from "./sandbox-registry.js"
import type { CheckpointStorage } from "./storage.js"

const tempDirs: string[] = []

function makeTempGitPluginRepo(yaml: string, subpath = ""): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), "moyai-plugin-repo-"))
  tempDirs.push(dir)
  execFileSync("git", ["init", "-b", "main"], { cwd: dir })
  execFileSync("git", ["config", "user.email", "test@moyai.local"], { cwd: dir })
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir })
  const targetDir = subpath ? join(dir, subpath) : dir
  mkdirSync(targetDir, { recursive: true })
  writeFileSync(join(targetDir, "sandbox.yaml"), yaml, "utf8")
  writeFileSync(join(targetDir, "README.md"), "# Test Sandbox Plugin\n", "utf8")
  execFileSync("git", ["add", "."], { cwd: dir })
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir })
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim()
  return { dir, sha }
}

function makeFakeSandboxes(): {
  provider: SandboxProvider
  allocated: Array<{ sessionId: string; blueprint: Blueprint }>
  released: string[]
} {
  const allocated: Array<{ sessionId: string; blueprint: Blueprint }> = []
  const released: string[] = []
  const provider: SandboxProvider = {
    async allocate(sessionId, blueprint) {
      allocated.push({ sessionId, blueprint })
      return {
        sandboxId: `sbx-${allocated.length}`,
        endpoint: "http://127.0.0.1:9999",
        profile: blueprint.runtimeProfile,
        fromWarmPool: false,
        headers: {},
      }
    },
    async release(sandboxId) {
      released.push(sandboxId)
    },
    async checkActivity(): Promise<RunnerActivity> {
      return { writerEpoch: 1, sessionId: null, activeTurns: 0, backgroundProcesses: 0, canRelease: true, canStartTurn: true }
    },
    async status() {
      return { provider: "opensandbox", profile: "portable", warmAvailable: 0, boundActive: 0, totalCapacity: 10 }
    },
    async close() {},
  }
  return { provider, allocated, released }
}

const noopStorage: CheckpointStorage = {
  async getUploadUrl() {
    return "http://127.0.0.1/upload"
  },
  async getDownloadUrl() {
    return "http://127.0.0.1/download"
  },
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("GitPluginLoader & SandboxRegistry", () => {
  it("loads a sandbox.yaml from a Git repo (including subpath) and syncs new commits", async () => {
    const { dir, sha } = makeTempGitPluginRepo(
      `
apiVersion: moyai.ai/v1
kind: SandboxPlugin
id: nintendo-java
name: Nintendo Java Dev
description: Ubuntu 24.04 with JDK 21 and gVisor
version: 1.0.0
extends: ubuntu-dev
placement:
  runtimeClassName: gvisor
  nodePool: java-pool
lifecycle:
  cleanupMode: after_turn
`,
      "plugins/java",
    )

    const store = new MemoryStore()
    const registry = new SandboxRegistry(store, new GitPluginLoader())
    await registry.load()

    const installed = await registry.installFromGit(
      { repoUrl: dir, gitRef: "main", subpath: "plugins/java" },
      "admin-1",
    )
    assert.equal(installed.id, "nintendo-java")
    assert.equal(installed.commitSha, sha)
    assert.equal(installed.placement.runtimeClassName, "gvisor")
    assert.equal(installed.lifecycle.cleanupMode, "after_turn")

    // Push a second commit updating description & version, then sync
    writeFileSync(
      join(dir, "plugins/java/sandbox.yaml"),
      `
apiVersion: moyai.ai/v1
kind: SandboxPlugin
id: nintendo-java
name: Nintendo Java Dev v2
description: Updated JDK 21 image
version: 1.1.0
extends: ubuntu-dev
placement:
  runtimeClassName: gvisor
  nodePool: java-pool
lifecycle:
  cleanupMode: after_turn
`,
      "utf8",
    )
    execFileSync("git", ["add", "."], { cwd: dir })
    execFileSync("git", ["commit", "-m", "v1.1.0"], { cwd: dir })
    const sha2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim()

    const synced = await registry.syncFromGit("nintendo-java", "admin-1")
    assert.equal(synced.commitSha, sha2)
    assert.equal(synced.version, "1.1.0")
    assert.equal(synced.name, "Nintendo Java Dev v2")
  })

  it("rejects path traversal in subpath and prevents deleting built-in plugins", async () => {
    const { dir } = makeTempGitPluginRepo(`
apiVersion: moyai.ai/v1
kind: SandboxPlugin
id: safe-plugin
name: Safe
extends: minimal
`)
    const loader = new GitPluginLoader()
    await assert.rejects(() => loader.load({ repoUrl: dir, subpath: "../escape" }), /inside the repository/i)

    const registry = new SandboxRegistry(new MemoryStore(), loader)
    await registry.load()
    await assert.rejects(() => registry.delete("ubuntu-dev"), /built-in/i)
  })
})

describe("Sandbox Plugin REST API & bot binding", () => {
  it("installs a Git plugin, dry-run tests it, binds it to a bot, and guards deletion", async () => {
    const { dir, sha } = makeTempGitPluginRepo(`
apiVersion: moyai.ai/v1
kind: SandboxPlugin
id: finance-gvisor
name: Finance (gVisor Non-Root)
description: Locked-down finance sandbox
version: 1.0.0
extends: ubuntu-restricted
placement:
  runtimeClassName: gvisor
  nodePool: finance-nodes
network:
  mode: restricted
  egressAllowlist:
    - ledger.internal
lifecycle:
  cleanupMode: after_turn
`)

    const fake = makeFakeSandboxes()
    const server = await createServer({
      config: loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", PORT: "0" }),
      store: new MemoryStore(),
      sandboxes: fake.provider,
      storage: noopStorage,
    })

    try {
      // 1. Built-in maintained templates are listed
      const listRes = await server.app.inject({ method: "GET", url: "/api/sandboxes" })
      assert.equal(listRes.statusCode, 200)
      const listBody = listRes.json() as { sandboxes: Array<{ id: string }> }
      const ids = listBody.sandboxes.map(s => s.id)
      assert.ok(ids.includes("ubuntu-dev"))
      assert.ok(ids.includes("ubuntu-restricted"))
      assert.ok(ids.includes("desktop"))
      assert.ok(ids.includes("minimal"))

      // 2. Install custom plugin from Git repo
      const installRes = await server.app.inject({
        method: "POST",
        url: "/api/admin/sandboxes/install",
        payload: { repoUrl: dir, gitRef: "main" },
      })
      assert.equal(installRes.statusCode, 201)
      const installed = (installRes.json() as { sandbox: { id: string; commitSha: string; placement: { runtimeClassName: string } } }).sandbox
      assert.equal(installed.id, "finance-gvisor")
      assert.equal(installed.commitSha, sha)
      assert.equal(installed.placement.runtimeClassName, "gvisor")

      // 3. Dry-run test allocates & releases using the plugin's resolved blueprint
      const testRes = await server.app.inject({
        method: "POST",
        url: "/api/admin/sandboxes/finance-gvisor/test",
      })
      assert.equal(testRes.statusCode, 200)
      const testBody = testRes.json() as { ok: boolean; sandboxId: string }
      assert.equal(testBody.ok, true)
      assert.equal(fake.allocated.length, 1)
      assert.equal(fake.allocated[0].blueprint.id, "finance-gvisor")
      assert.equal(fake.allocated[0].blueprint.placement?.runtimeClassName, "gvisor")
      assert.equal(fake.allocated[0].blueprint.security?.allowSudo, false)
      assert.equal(fake.allocated[0].blueprint.cleanupMode, "after_turn")
      assert.deepEqual(fake.allocated[0].blueprint.network?.egressAllowlist, ["ledger.internal"])
      assert.deepEqual(fake.released, [testBody.sandboxId])

      // 4. Bind the plugin to a bot & reject unknown plugin IDs
      const badBotRes = await server.app.inject({
        method: "POST",
        url: "/api/bots",
        payload: { name: "Bad Bot", blueprintId: "does-not-exist" },
      })
      assert.equal(badBotRes.statusCode, 400)

      const botRes = await server.app.inject({
        method: "POST",
        url: "/api/bots",
        payload: { name: "Finance Bot", blueprintId: "finance-gvisor" },
      })
      assert.equal(botRes.statusCode, 201)
      const bot = (botRes.json() as { bot: { id: string; blueprintId: string } }).bot
      assert.equal(bot.blueprintId, "finance-gvisor")

      // 5. Deleting a plugin in use fails without ?force=true and succeeds with ?force=true
      const blockedDelete = await server.app.inject({
        method: "DELETE",
        url: "/api/admin/sandboxes/finance-gvisor",
      })
      assert.notEqual(blockedDelete.statusCode, 200)

      const forcedDelete = await server.app.inject({
        method: "DELETE",
        url: "/api/admin/sandboxes/finance-gvisor?force=true",
      })
      assert.equal(forcedDelete.statusCode, 200)
    } finally {
      await server.close()
    }
  })

  it("enforces symlink containment, access restrictions, sync enabled state, security normalization, imagePullSecret, and store refresh", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "moyai-outside-"))
    tempDirs.push(outsideDir)
    const outsideSecret = join(outsideDir, "host.txt")
    writeFileSync(outsideSecret, "host-file-content", "utf8")

    const { dir } = makeTempGitPluginRepo(`
apiVersion: moyai.ai/v1
kind: SandboxPlugin
id: secure-plugin
name: Secure Plugin
extends: ubuntu-dev
imagePullSecret: regcred-private
security:
  allowSudo: false
`)
    rmSync(join(dir, "README.md"))
    symlinkSync(outsideSecret, join(dir, "README.md"))
    execFileSync("git", ["add", "README.md"], { cwd: dir })
    execFileSync("git", ["commit", "-m", "symlink readme"], { cwd: dir })

    const loader = new GitPluginLoader()
    await assert.rejects(() => loader.load({ repoUrl: dir, gitRef: "main" }), /escapes the repository root/i)

    rmSync(join(dir, "README.md"))
    writeFileSync(join(dir, "README.md"), "# Safe README\n", "utf8")
    execFileSync("git", ["add", "README.md"], { cwd: dir })
    execFileSync("git", ["commit", "-m", "safe readme"], { cwd: dir })

    const store = new MemoryStore()
    const registryA = new SandboxRegistry(store, loader, undefined, 0)
    const registryB = new SandboxRegistry(store, loader, undefined, 0)

    const installed = await registryA.installFromGit(
      { repoUrl: dir, gitRef: "main", allowedTeamIds: ["team-a"] },
      "admin-1",
    )
    assert.equal(installed.security.allowSudo, false)
    assert.equal(installed.security.allowPrivilegeEscalation, false)
    assert.equal(installed.imagePullSecret, "regcred-private")

    // Multi-replica refresh picks up plugin written by registryA
    await registryB.refreshIfStale()
    const bpForTeamA = registryB.getBlueprint("secure-plugin", { teamId: "team-a" })
    assert.equal(bpForTeamA?.imagePullSecret, "regcred-private")
    assert.equal(registryB.getBlueprint("secure-plugin", { teamId: "team-b" }), undefined)

    // Disable and verify sync preserves disabled state and access checks block it
    await registryA.update("secure-plugin", { enabled: false })
    const synced = await registryA.syncFromGit("secure-plugin", "admin-1")
    assert.equal(synced.enabled, false)
    assert.equal(registryA.getBlueprint("secure-plugin", { teamId: "team-a" }), undefined)

    // Explicit contradictory security flags are rejected
    await assert.rejects(
      () => registryA.update("secure-plugin", { security: { allowSudo: false, allowPrivilegeEscalation: true } }),
      /allowPrivilegeEscalation: false/,
    )
  })
})
