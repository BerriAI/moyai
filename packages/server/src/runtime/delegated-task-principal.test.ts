import assert from "node:assert/strict"
import { it } from "node:test"
import type { Blueprint } from "@moyai/shared"
import { BotSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { humanRunPrincipal } from "../credentials/grants.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import type { AllocatedSandbox, PoolStatus, SandboxProvider } from "./opensandbox.js"
import { botStore } from "../plugins/bots/store.js"

function blockedSandboxProvider() {
  let rejectAllocate!: (err: Error) => void
  const blocked = new Promise<AllocatedSandbox>((_, reject) => { rejectAllocate = reject })
  void blocked.catch(() => {})
  const provider: SandboxProvider = {
    allocate: (_sessionId: string, _blueprint: Blueprint) => blocked,
    release: async () => {},
    checkActivity: async () => ({
      activeTurns: 0, backgroundProcesses: 0, canRelease: true,
      writerEpoch: 0, sessionId: null, canStartTurn: true,
    }),
    status: (): PoolStatus => ({
      provider: "warm-endpoints", profile: "portable",
      warmAvailable: 0, boundActive: 0, totalCapacity: 0,
    }),
    close: async () => {},
  }
  return { provider, unblock: () => rejectAllocate(new Error("test cleanup")) }
}

// A bot task delegated without the owner's access (delegate_to_bot from a plain
// session) must record its creator as the delegation initiator so owner-checked
// grants — the Moyai GitHub App identity — can attach to the admitted task
// turn, while the run still acts with no human principal.
it("delegated bot task runs carry a delegation initiator that is not a human principal", async t => {
  const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
  const store = new MemoryStore()
  const { provider: sandboxes, unblock } = blockedSandboxProvider()
  const orchestrator = new SessionOrchestrator(
    config, store, sandboxes, {} as never, new LiteLLMGateway(config),
  )
  t.after(unblock)

  const timestamp = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-stamp", name: "Stampbot", ownerId: "user-owner", harnessId: "codex",
    modelId: "selected-model", blueprintId: "portable-default", githubIdentity: "app",
    createdAt: timestamp, updatedAt: timestamp,
  }))
  const parent = await orchestrator.createSession({ userId: "user-owner" })

  const started = await orchestrator.startTask({
    userId: "user-owner",
    bot,
    parentSessionId: parent.id,
    prompt: "Review and approve the pull request",
    operationKey: "orch-bot-test",
    ownerDelegated: true,
  })
  assert.ok(started)
  assert.equal(started.run.initiatorSource, "delegation")
  assert.equal(started.run.initiatorUserId, "user-owner")
  assert.equal(started.session.userId, "user-owner")
  assert.equal(started.session.taskKey, started.run.operationKey)
  // The creator is recorded for ownership checks only: the run must not act
  // as that person (no personal secrets, git relays, or user GitHub identity).
  assert.equal(humanRunPrincipal(started.run), null)
})

// GitHub issue and A2A tasks start bot tasks with no initiator either, but the
// owner never asked for them, so they must not gain the owner-checked principal.
it("bot tasks not explicitly delegated by the owner carry no initiator", async t => {
  const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
  const store = new MemoryStore()
  const { provider: sandboxes, unblock } = blockedSandboxProvider()
  const orchestrator = new SessionOrchestrator(
    config, store, sandboxes, {} as never, new LiteLLMGateway(config),
  )
  t.after(unblock)

  const timestamp = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot-issue", name: "Issue bot", ownerId: "user-owner", harnessId: "codex",
    modelId: "selected-model", blueprintId: "portable-default", githubIdentity: "app",
    createdAt: timestamp, updatedAt: timestamp,
  }))

  const started = await orchestrator.startTask({
    userId: "user-owner",
    bot,
    prompt: "Untrusted issue text",
    operationKey: "github-issue-test",
    background: true,
  })
  assert.ok(started)
  assert.notEqual(started.run.initiatorSource, "delegation")
  assert.equal(started.run.initiatorUserId ?? null, null)
})
