// Characterization tests for the instructions a turn carries to the runner.
// They pin, byte for byte, what the server assembles today for a web session,
// a chat-surface session and a bot session, so a refactor that builds the same
// text from ordered fragments can prove it changed nothing.
//
// The expected text lives in ./prompt-snapshots. After an intended wording
// change, regenerate it with:
//   UPDATE_PROMPT_SNAPSHOTS=1 npm run test -w @moyai/server
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { after, before, describe, it, mock } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { BotSchema, type RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { botStore } from "../plugins/bots/store.js"

const snapshots = new URL("./prompt-snapshots/", import.meta.url)

/** Compares text with a checked-in file. The file ends with one extra newline. */
function assertSnapshot(name: string, actual: string | undefined) {
  assert.equal(typeof actual, "string", `${name}: the turn carried no text to compare`)
  const file = new URL(name, snapshots)
  if (process.env.UPDATE_PROMPT_SNAPSHOTS === "1") {
    mkdirSync(snapshots, { recursive: true })
    writeFileSync(file, actual + "\n")
  }
  assert.equal(actual + "\n", readFileSync(file, "utf8"), `${name} no longer matches the assembled text`)
}

const owner = "owner"
const question = "What changed?"
const thread = {
  delivery: "thread", botUserId: "U0BOT", senderId: "U1", ownerId: "U1",
  channel: "C1", threadTs: "1700000000.000100", ts: "1700000000.000200",
}

describe("instructions assembled for a turn", () => {
  const turns: RunnerTurnRequest[] = []
  const store = new MemoryStore()
  let sessions: SessionOrchestrator
  let closeSandboxes: () => unknown

  before(async () => {
    const config = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_SESSION_SECRET: randomUUID(),
    })
    const sandboxes = createSandboxProvider(config)
    closeSandboxes = () => sandboxes.close()
    mock.method(sandboxes, "allocate", async () => ({
      endpoint: "https://runner.example.test", sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
    }))
    mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (String(url).endsWith("/turns")) {
        turns.push(JSON.parse(String(init.body)) as RunnerTurnRequest)
        return new Response('{"type":"complete","text":"done"}\n')
      }
      return Response.json({ canRelease: true, ok: true })
    })
    sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))
    const now = "2026-01-01T00:00:00.000Z"
    await botStore(store).upsertBot(BotSchema.parse({
      id: "bot-triage", ownerId: owner, name: "Triage", systemPrompt: "Triage new issues.", createdAt: now, updatedAt: now,
    }))
  })

  after(async () => {
    mock.restoreAll()
    await closeSandboxes?.()
  })

  /** Runs the first turn of a new session and returns what the runner was sent. */
  async function firstTurn(options: { bot?: "private chat" | "thread"; source?: Record<string, string> } = {}) {
    const session = await sessions.createSession({
      userId: owner, ...(options.bot ? { botId: "bot-triage", isBotChat: options.bot === "private chat" } : {}),
    })
    const { run } = await sessions.startTurn({
      sessionId: session.id, userId: owner, prompt: question,
      ...(options.source ? { message: { text: question, source: options.source } } : {}),
      initiator: { source: options.source ? "slack" : "web", userId: owner },
    })
    for (let i = 0; i < 1000 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    assert.equal((await store.getRun(run.id))?.status, "completed")
    const turn = turns.find(turn => turn.runId === run.id)
    assert.ok(turn, "the runner received no turn")
    return turn
  }

  it("gives a web turn the shared working rules and leaves the user's message untouched", async () => {
    const turn = await firstTurn()
    assertSnapshot("workspace-instructions.txt", turn.workspaceInstructions)
    assert.equal(turn.prompt, question)
    assert.equal(turn.streamMessages, undefined)
    assert.equal(turn.replyServer, undefined)
  })

  it("puts the Slack thread rules ahead of a message that mentions the bot", async () => {
    const turn = await firstTurn({ source: { kind: "slack", intent: "mention", ...thread } })
    assertSnapshot("slack-thread-mention.prompt.txt", turn.prompt)
    assertSnapshot("workspace-instructions.txt", turn.workspaceInstructions)
    assert.equal(turn.streamMessages, true)
    assert.equal(turn.replyServer, undefined)
  })

  it("drops the thread-only rules from a Slack direct message", async () => {
    const turn = await firstTurn({ source: { kind: "slack", intent: "dm", ...thread, delivery: "dm" } })
    assertSnapshot("slack-dm.prompt.txt", turn.prompt)
    assert.equal(turn.streamMessages, true)
  })

  it("tells the bot to stay quiet unless a Slack reply without a mention is clearly for it", async () => {
    const turn = await firstTurn({ source: { kind: "slack", intent: "reply", ...thread } })
    assertSnapshot("slack-thread-reply.prompt.txt", turn.prompt)
  })

  it("adds that a teammate's unmentioned Slack reply never approves an action", async () => {
    const turn = await firstTurn({ source: { kind: "slack", intent: "reply", ...thread, senderId: "U2" } })
    assertSnapshot("slack-thread-reply-teammate.prompt.txt", turn.prompt)
  })

  it("names the sender as session owner when a Slack turn carries no owner", async () => {
    const { ownerId: _ownerId, ...source } = { kind: "slack", intent: "mention", ...thread, senderId: "U7" }
    const turn = await firstTurn({ source })
    assert.ok(turn.prompt.startsWith("You are U0BOT in a Slack shared thread. Session owner: U7. U7 addressed you directly. "))
  })

  it("keeps the explicit reply tool for an older queued Slack turn without a delivery", async () => {
    const turn = await firstTurn({ source: { kind: "slack", senderId: "U1" } })
    assert.equal(turn.prompt, `Use Slack send_message to reply. Plain text stays private in Moyai.\n\n${question}`)
    assert.equal(turn.replyServer, "slack")
    assert.equal(turn.streamMessages, undefined)
  })

  it("appends the Microsoft Teams rules after the shared chat rules in a Teams thread", async () => {
    const turn = await firstTurn({ source: { kind: "teams", intent: "mention", ...thread } })
    assertSnapshot("teams-thread-mention.prompt.txt", turn.prompt)
    assert.equal(turn.streamMessages, true)
  })

  it("tells a Teams direct message it is a private chat with the owner", async () => {
    const turn = await firstTurn({ source: { kind: "teams", intent: "dm", ...thread, delivery: "dm" } })
    assertSnapshot("teams-dm.prompt.txt", turn.prompt)
  })

  it("sends only the shared chat rules when no surface contributes a reply style", async () => {
    const turn = await firstTurn({ source: { kind: "matrix", intent: "mention", ...thread } })
    assertSnapshot("unregistered-surface-thread-mention.prompt.txt", turn.prompt)
    assert.equal(turn.streamMessages, true)
  })

  it("orders a bot owner's private chat as bot instructions, owner tools, outcome ask, then the message", async () => {
    const turn = await firstTurn({ bot: "private chat" })
    assertSnapshot("bot-owner-chat.prompt.txt", turn.prompt)
    assertSnapshot("workspace-instructions.txt", turn.workspaceInstructions)
    assert.equal(turn.streamMessages, undefined)
    assert.equal(turn.replyServer, undefined)
  })

  it("sends a bot's Slack thread its instructions then the Slack rules, without the private chat's owner asks", async () => {
    const turn = await firstTurn({ bot: "thread", source: { kind: "slack", intent: "mention", ...thread } })
    assertSnapshot("bot-slack-thread-mention.prompt.txt", turn.prompt)
    assert.equal(turn.streamMessages, true)
  })
})
