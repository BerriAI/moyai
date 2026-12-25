import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { DEFAULT_SANDBOX_PLUGINS, sandboxPluginToBlueprint, type Blueprint, type RunnerActivity } from "@moyai/shared"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { buildPluginNetworkPolicy, type SandboxProvider } from "./opensandbox.js"
import { GitPluginLoader } from "./git-plugin-loader.js"
import { emptySandboxPoolsConfig, resolveSandboxBlueprint } from "./sandbox-pools.js"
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
  it("uses the configured default image for built-in plugins unless a blueprint override is set", () => {
    const config = loadConfig({ MOYAI_SANDBOX_IMAGE: "registry.example.test/runner:release" })
    const noImageConfig = loadConfig({})
    for (const plugin of DEFAULT_SANDBOX_PLUGINS) {
      const blueprint = sandboxPluginToBlueprint(plugin)
      const configured = resolveSandboxBlueprint(config, blueprint, emptySandboxPoolsConfig)
      assert.ok(configured.defaultImageRef === config.sandboxImage, `${blueprint.id} should default to the configured sandbox image`)
      assert.equal(configured.imageRef, configured.defaultImageRef)

      const unconfigured = resolveSandboxBlueprint(noImageConfig, blueprint, emptySandboxPoolsConfig)
      assert.equal(unconfigured.defaultImageRef, blueprint.imageRef)
      assert.equal(unconfigured.imageRef, blueprint.imageRef)

      const imageRef = "registry.example.test/runner:override"
      const overridden = resolveSandboxBlueprint(config, blueprint, {
        pools: [], blueprintOverrides: { [blueprint.id]: { imageRef } },
      })
      assert.equal(overridden.defaultImageRef, configured.defaultImageRef)
      assert.equal(overridden.imageRef, imageRef)
    }
  })

  it("uses the configured image for custom plugins inheriting a built-in image, including stored plugins", async () => {
    const config = loadConfig({ MOYAI_SANDBOX_IMAGE: "registry.example.test/runner:release" })
    const store = new MemoryStore()
    const registry = new SandboxRegistry(store)
    const template = registry.get("ubuntu-dev")!
    const input = {
      id: "custom-ubuntu",
      name: "Custom Ubuntu",
      description: "",
      version: "1.0.0",
      enabled: true,
      extendsTemplateId: template.id,
    }
    const inherited = await registry.create(input, "admin-1")
    await registry.create({ ...input, id: "nested-ubuntu", extendsTemplateId: inherited.id }, "admin-1")
    await store.upsertSandboxPlugin({ ...inherited, id: "stored-ubuntu", inheritsDefaultImage: undefined })
    await registry.create({ ...input, id: "pinned-ubuntu", imageRef: template.imageRef }, "admin-1")
    await registry.load()

    for (const id of [inherited.id, "nested-ubuntu", "stored-ubuntu"]) {
      const blueprint = registry.getBlueprint(id)!
      const configured = resolveSandboxBlueprint(config, blueprint, emptySandboxPoolsConfig)
      assert.ok(configured.defaultImageRef === config.sandboxImage, `${id} should inherit the configured sandbox image`)
      assert.equal(configured.imageRef, configured.defaultImageRef)
      assert.equal(resolveSandboxBlueprint({}, blueprint, emptySandboxPoolsConfig).imageRef, template.imageRef)
      const override = "registry.example.test/runner:override"
      assert.equal(resolveSandboxBlueprint(config, blueprint, {
        pools: [], blueprintOverrides: { [id]: { imageRef: override } },
      }).imageRef, override)
    }
    const pinned = registry.getBlueprint("pinned-ubuntu")!
    assert.equal(resolveSandboxBlueprint(config, pinned, emptySandboxPoolsConfig).imageRef, template.imageRef)
    await registry.update(inherited.id, { imageRef: template.imageRef })
    const updated = registry.getBlueprint(inherited.id)!
    assert.equal(resolveSandboxBlueprint(config, updated, emptySandboxPoolsConfig).imageRef, template.imageRef)
  })

  it("persists validated pool assignments and returns effective blueprint images only to admins", async t => {
    const store = new MemoryStore()
    const config = loadConfig({
      MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SANDBOX_IMAGE: "registry.example.test/runner:default",
    })
    const server = await createServer({ config, store, sandboxes: makeFakeSandboxes().provider, storage: noopStorage })
    t.after(() => server.close())
    const url = "/api/admin/sandboxes/pools"
    const empty = await server.app.inject({ url })
    assert.equal(empty.statusCode, 200)
    assert.match(String(empty.headers["content-type"]), /^application\/json\b/)
    assert.equal(empty.headers["x-content-type-options"], "nosniff")
    assert.equal(empty.json().revision, null)
    assert.deepEqual(empty.json().pools, [])
    assert.deepEqual(empty.json().blueprintOverrides, {})
    assert.equal(empty.json().blueprints.find(({ id }: { id: string }) => id === "portable-default").imageRef, config.sandboxImage)

    const pools = [{ id: "gpu", name: "GPU nodes", nodePool: "gpu-workers", runtimeClassName: "gvisor" }]
    const blueprintOverrides = {
      "fast-sandbox-kvm": { poolId: "gpu", imageRef: "registry.example.test/runner:kvm" },
      "ubuntu-dev": { poolId: "gpu" },
    }
    const payload = { pools, blueprintOverrides, revision: null }
    const token = signSessionToken({
      id: "member", email: "member@example.test", name: "Member", role: "member", teamId: null,
    }, config.sessionSecret)
    const headers = { authorization: `Bearer ${token}` }
    assert.equal((await server.app.inject({ url, headers })).statusCode, 403)
    assert.equal((await server.app.inject({ method: "PUT", url, headers, payload })).statusCode, 403)

    const saved = await server.app.inject({ method: "PUT", url, payload })
    assert.equal(saved.statusCode, 200, saved.body)
    assert.match(String(saved.headers["content-type"]), /^application\/json\b/)
    assert.equal(saved.headers["x-content-type-options"], "nosniff")
    assert.deepEqual(saved.json().pools, pools)
    const revision = saved.json().revision
    assert.equal(typeof revision, "string")
    assert.deepEqual((await store.getSetting("sandbox_pools_config"))?.value, { ...payload, revision })
    assert.deepEqual((await server.app.inject({ url })).json(), saved.json())
    const find = (id: string) => saved.json().blueprints.find((blueprint: { id: string }) => blueprint.id === id)
    assert.equal(find("fast-sandbox-kvm").imageRef, blueprintOverrides["fast-sandbox-kvm"].imageRef)
    assert.equal(find("fast-sandbox-kvm").nodePool, "gpu-workers")
    assert.equal(find("ubuntu-dev").imageRef, find("ubuntu-dev").defaultImageRef)
    assert.equal(find("ubuntu-dev").nodePool, "gpu-workers")

    assert.equal((await server.app.inject({ method: "PUT", url, payload: { pools, blueprintOverrides } })).statusCode, 400)
    assert.equal((await server.app.inject({ method: "PUT", url, payload })).statusCode, 409)
    for (const invalid of [
      { ...payload, pools: [] },
      { ...payload, pools: [...pools, ...pools] },
      ...[{ id: "Bad-" }, { name: " " }, { nodePool: " " }].map(fields => ({ pools: [{ ...pools[0], ...fields }], blueprintOverrides: {} })),
      { ...payload, blueprintOverrides: { "portable-default": { imageRef: " " } } },
    ]) {
      assert.equal((await server.app.inject({ method: "PUT", url, payload: { ...invalid, revision } })).statusCode, 400)
    }
    assert.deepEqual((await store.getSetting("sandbox_pools_config"))?.value, { ...payload, revision })

    const writes = await Promise.all(["First edit", "Second edit"].map(name => server.app.inject({
      method: "PUT", url, payload: { ...payload, revision, pools: [{ ...pools[0], name }] },
    })))
    assert.deepEqual(writes.map(write => write.statusCode).sort(), [200, 409])
    const winner = writes.find(write => write.statusCode === 200)!
    assert.notEqual(winner.json().revision, revision)
    assert.deepEqual((await server.app.inject({ url })).json(), winner.json())
  })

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
    const config = loadConfig({ MOYAI_SANDBOX_IMAGE: "registry.example.test/runner:release" })
    const blueprint = registry.getBlueprint(installed.id)!
    assert.ok(resolveSandboxBlueprint(config, blueprint, emptySandboxPoolsConfig).imageRef === config.sandboxImage,
      "the Git plugin should inherit the configured sandbox image")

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

  it("syncs only the plugins that set autoSync, and keeps the last good version when a sync fails", async () => {
    const manifest = (id: string, image: string, autoSync: boolean) =>
      `apiVersion: moyai.ai/v1\nkind: SandboxPlugin\nid: ${id}\nname: ${id}\nimage: ghcr.io/x/${id}:${image}\nautoSync: ${autoSync}\n`
    const hourly = makeTempGitPluginRepo(manifest("hourly", "1", true))
    const pinned = makeTempGitPluginRepo(manifest("pinned", "1", false))
    const registry = new SandboxRegistry(new MemoryStore(), new GitPluginLoader(), undefined, 0)
    for (const { dir } of [hourly, pinned]) await registry.installFromGit({ repoUrl: dir, gitRef: "main" }, "admin-1")
    const push = (dir: string, text: string) => {
      writeFileSync(join(dir, "sandbox.yaml"), text, "utf8")
      execFileSync("git", ["commit", "-qam", "next"], { cwd: dir })
    }
    const image = (id: string) => registry.getBlueprint(id, { teamId: "team-a" })?.imageRef

    push(hourly.dir, manifest("hourly", "2", true))
    push(pinned.dir, manifest("pinned", "2", false))
    assert.deepEqual(await registry.syncAllFromGit(), [])
    assert.equal(image("hourly"), "ghcr.io/x/hourly:2")
    assert.equal(image("pinned"), "ghcr.io/x/pinned:1")

    push(hourly.dir, "not a plugin")
    assert.deepEqual(await registry.syncAllFromGit(), ["hourly"])
    assert.equal(image("hourly"), "ghcr.io/x/hourly:2")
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
image: registry.example.test/runner:finance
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
      config: loadConfig({
        MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", PORT: "0",
        MOYAI_SANDBOX_IMAGE: "registry.example.test/runner:release",
      }),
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
      const testBody = testRes.json() as { ok: boolean; sandboxId: string; imageRef: string }
      assert.equal(testBody.ok, true)
      assert.equal(fake.allocated.length, 1)
      assert.equal(fake.allocated[0].blueprint.id, "finance-gvisor")
      assert.equal(testBody.imageRef, fake.allocated[0].blueprint.imageRef)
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
      const poolsUrl = "/api/admin/sandboxes/pools"
      const poolSettings = {
        revision: null, pools: [],
        blueprintOverrides: {
          "finance-gvisor": { imageRef: "registry.example.test/runner:old" },
          "portable-default": { imageRef: "registry.example.test/runner:keep" },
        },
      }
      const saved = await server.app.inject({ method: "PUT", url: poolsUrl, payload: poolSettings })
      assert.equal(saved.statusCode, 200)
      const revision = saved.json().revision
      const blockedDelete = await server.app.inject({
        method: "DELETE",
        url: "/api/admin/sandboxes/finance-gvisor",
      })
      assert.notEqual(blockedDelete.statusCode, 200)
      assert.equal((await server.app.inject({ url: poolsUrl })).json().revision, revision)

      const forcedDelete = await server.app.inject({
        method: "DELETE",
        url: "/api/admin/sandboxes/finance-gvisor?force=true",
      })
      assert.equal(forcedDelete.statusCode, 200)
      const afterDelete = (await server.app.inject({ url: poolsUrl })).json()
      assert.notEqual(afterDelete.revision, revision)
      assert.deepEqual(afterDelete.blueprintOverrides, { "portable-default": poolSettings.blueprintOverrides["portable-default"] })
      assert.equal((await server.app.inject({
        method: "PUT", url: poolsUrl, payload: { ...poolSettings, revision },
      })).statusCode, 409)
      const reinstalled = await server.app.inject({
        method: "POST", url: "/api/admin/sandboxes/install", payload: { repoUrl: dir, gitRef: "main" },
      })
      assert.equal(reinstalled.statusCode, 201)
      const blueprint = (await server.app.inject({ url: poolsUrl })).json().blueprints
        .find(({ id }: { id: string }) => id === installed.id)
      assert.equal(blueprint.imageRef, blueprint.defaultImageRef)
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

  it("allows required server, gateway, and checkpoint hosts in restricted network policy", () => {
    const store = new MemoryStore()
    const registry = new SandboxRegistry(store)
    const restricted = registry.getBlueprint("ubuntu-restricted")!
    const policy = buildPluginNetworkPolicy(
      restricted,
      {
        internalUrl: "http://moyai-server.internal:8787",
        publicUrl: "https://moyai.example.com",
        litellmApiUrl: "https://gateway.example.com",
      },
      ["https://checkpoints.s3.amazonaws.com", "http://moyai-server.internal:8787"],
    )
    assert.equal(policy?.defaultAction, "deny")
    const targets = (policy?.egress ?? []).map(rule => rule.target)
    assert.deepEqual(targets, [
      "moyai-server.internal",
      "moyai.example.com",
      "gateway.example.com",
      "checkpoints.s3.amazonaws.com",
    ])

    const airgapped = buildPluginNetworkPolicy(
      { ...restricted, network: { mode: "airgapped", egressAllowlist: ["ignored.example.com"] } },
      { internalUrl: "http://moyai-server.internal:8787", publicUrl: "https://moyai.example.com" },
      ["https://checkpoints.s3.amazonaws.com"],
    )
    assert.deepEqual(airgapped, { defaultAction: "deny", egress: [] })
  })

  it("enforces plugin team access when switching harnesses on a bot chat", async () => {
    const server = await createServer({
      config: loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", PORT: "0" }),
      store: new MemoryStore(),
      sandboxes: makeFakeSandboxes().provider,
      storage: noopStorage,
    })
    try {
      await server.orchestrator.sandboxRegistry.create({
        id: "team-only-sandbox",
        name: "Team Only",
        description: "Team-scoped sandbox",
        version: "1.0.0",
        enabled: true,
        extendsTemplateId: "ubuntu-dev",
        allowedTeamIds: ["team-secret"],
      }, "admin-1")

      const botRes = await server.app.inject({
        method: "POST",
        url: "/api/bots",
        payload: { name: "Helper Bot", blueprintId: "ubuntu-dev" },
      })
      assert.equal(botRes.statusCode, 201)
      const bot = (botRes.json() as { bot: { id: string } }).bot

      const session = await server.orchestrator.createSession({
        userId: "dev-user",
        teamId: "team-other",
        botId: bot.id,
        harnessId: "claude-code",
        modelId: "claude-sonnet-4-6",
        blueprintId: "ubuntu-dev",
      })

      await assert.rejects(
        () => server.orchestrator.switchHarness({
          sessionId: session.id,
          userId: "dev-user",
          isAdmin: false,
          harnessId: "codex",
          blueprintId: "team-only-sandbox",
          preserveBotChat: true,
        }),
        /Unknown blueprint 'team-only-sandbox'/,
      )
    } finally {
      await server.close()
    }
  })
})
