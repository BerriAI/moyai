import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "./index.js"
import { loadConfig } from "./config.js"
import { issueSessionControlToken } from "./routes/session-control.js"
import { SlackPersonaStore, parseSlackThreadTarget } from "./slack/personas.js"
import type { SandboxProvider } from "./runtime/opensandbox.js"

const noopSandboxes: SandboxProvider = {
  async allocate() {
    return { sandboxId: "sb-1", endpoint: "http://127.0.0.1:1", headers: {}, fromWarmPool: true, profile: "portable" }
  },
  async release() {},
  async checkActivity() {
    return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 1, sessionId: null }
  },
  async status() {
    return { provider: "warm-endpoints", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 }
  },
  async close() {},
}

test("harness profiles CRUD and two-tier setup scripts persist and enforce org/personal scope", async () => {
  const server = await createServer({
    config: loadConfig({ MOYAI_TEMPORAL_ENABLED: "false", MOYAI_AUTH_MODE: "dev", MOYAI_CHECKPOINT_STORAGE: "local" }),
    sandboxes: noopSandboxes,
  })
  try {
    const created = await server.app.inject({
      method: "POST",
      url: "/api/harnesses",
      payload: {
        name: "My Custom Claude",
        flavor: "claude",
        command: "claude-code-acp",
        installScript: "echo hi",
        scope: "personal",
      },
    })
    assert.equal(created.statusCode, 201)
    const { harness } = created.json()
    assert.equal(harness.name, "My Custom Claude")
    assert.equal(harness.disableNativeSubagents, true)

    const list = await server.app.inject({ method: "GET", url: "/api/harnesses" })
    assert.equal(list.statusCode, 200)
    assert.ok(list.json().harnesses.some((h: { id: string }) => h.id === harness.id))

    const savedSetup = await server.app.inject({
      method: "PUT",
      url: "/api/setup-scripts",
      payload: { organization: "echo org-setup", personal: "echo personal-setup" },
    })
    assert.equal(savedSetup.statusCode, 200)
    assert.equal(savedSetup.json().setup.organization, "echo org-setup")
    assert.equal(savedSetup.json().setup.personal, "echo personal-setup")
    assert.match(savedSetup.json().setup.snippet, /litellm-factory-addons/)

    const deleted = await server.app.inject({ method: "DELETE", url: `/api/harnesses/${harness.id}` })
    assert.equal(deleted.statusCode, 200)
  } finally {
    await server.close()
  }
})

test("session-control API enforces descendant-only visibility, snapshot export, and one-shot parent-context", async () => {
  const server = await createServer({
    config: loadConfig({ MOYAI_TEMPORAL_ENABLED: "false", MOYAI_AUTH_MODE: "dev", MOYAI_CHECKPOINT_STORAGE: "local" }),
    sandboxes: noopSandboxes,
  })
  try {
    const root = await server.orchestrator.createSession({ userId: "dev-user", title: "Root" })
    await server.store.appendEvent(root.id, null, "user_message", { text: "root task" })
    await server.store.appendEvent(root.id, null, "assistant_message", { text: "root summary" })

    const sibling = await server.orchestrator.createSession({
      userId: "dev-user",
      title: "Human Child",
      parentSessionId: root.id,
      createdBy: "user",
    })
    const agentChild = await server.orchestrator.createSession({
      userId: "dev-user",
      title: "Agent Child",
      parentSessionId: root.id,
      createdBy: "agent",
    })
    await server.store.appendEvent(agentChild.id, null, "assistant_message", { text: "child result" })

    const rootToken = issueSessionControlToken(server.config.sessionSecret, root)
    const childToken = issueSessionControlToken(server.config.sessionSecret, agentChild)
    const humanChildToken = issueSessionControlToken(server.config.sessionSecret, sibling)

    // Root sees both children in /tree; child sees neither parent nor sibling.
    const rootTree = await server.app.inject({
      method: "GET",
      url: "/api/internal/session-control/tree",
      headers: { authorization: `Bearer ${rootToken}` },
    })
    assert.equal(rootTree.statusCode, 200)
    assert.equal(rootTree.json().sessions.length, 2)

    const childTree = await server.app.inject({
      method: "GET",
      url: "/api/internal/session-control/tree",
      headers: { authorization: `Bearer ${childToken}` },
    })
    assert.equal(childTree.statusCode, 200)
    assert.equal(childTree.json().sessions.length, 0)

    // Root can snapshot its descendant; child cannot snapshot root.
    const snap = await server.app.inject({
      method: "GET",
      url: `/api/internal/session-control/sessions/${agentChild.id}/snapshot`,
      headers: { authorization: `Bearer ${rootToken}` },
    })
    assert.equal(snap.statusCode, 200)
    assert.match(snap.json().transcript, /child result/)

    const forbiddenSnap = await server.app.inject({
      method: "GET",
      url: `/api/internal/session-control/sessions/${root.id}/snapshot`,
      headers: { authorization: `Bearer ${childToken}` },
    })
    assert.equal(forbiddenSnap.statusCode, 404)

    // Developer-created child can read parent-context once, then gets 409; agent child gets 400.
    const pc1 = await server.app.inject({
      method: "POST",
      url: "/api/internal/session-control/parent-context",
      headers: { authorization: `Bearer ${humanChildToken}` },
      payload: {},
    })
    assert.equal(pc1.statusCode, 200)
    assert.match(pc1.json().transcript, /root summary/)

    const pc2 = await server.app.inject({
      method: "POST",
      url: "/api/internal/session-control/parent-context",
      headers: { authorization: `Bearer ${humanChildToken}` },
      payload: {},
    })
    assert.equal(pc2.statusCode, 409)

    const pcAgent = await server.app.inject({
      method: "POST",
      url: "/api/internal/session-control/parent-context",
      headers: { authorization: `Bearer ${childToken}` },
      payload: {},
    })
    assert.equal(pcAgent.statusCode, 400)
  } finally {
    await server.close()
  }
})

test("SlackPersonaStore routes named mentions, thread ownership, sole listener, and multi-bot hints", async () => {
  const server = await createServer({
    config: loadConfig({ MOYAI_TEMPORAL_ENABLED: "false", MOYAI_AUTH_MODE: "dev", MOYAI_CHECKPOINT_STORAGE: "local" }),
    sandboxes: noopSandboxes,
  })
  try {
    const personas = new SlackPersonaStore(server.store)
    await personas.upsert({ name: "Alice", sessionId: "sess-a", userId: "u1", channels: ["eng"] })
    await new Promise((r) => setTimeout(r, 5))
    await personas.upsert({ name: "Bob", sessionId: "sess-b", userId: "u1", channels: ["eng"], threads: ["C1:123.45"] })

    // Named mention goes directly to Bob
    const named = await personas.route({ channel: "C1", channelName: "eng", text: "Bob, please check CI" })
    assert.equal(named.targets.length, 1)
    assert.equal(named.targets[0].persona.name, "Bob")
    assert.equal(named.targets[0].reason, "named")

    // Thread reply goes to thread owner (Bob)
    const thread = await personas.route({ channel: "C1", channelName: "eng", threadTs: "123.45", text: "looks good" })
    assert.equal(thread.targets[0].persona.name, "Bob")
    assert.equal(thread.targets[0].reason, "thread_owner")

    // Unaddressed channel message with two bots goes to longest-listening (Alice) with multi_bot_hint
    const hint = await personas.route({ channel: "C1", channelName: "eng", text: "can someone fix this bug?" })
    assert.equal(hint.targets[0].persona.name, "Alice")
    assert.equal(hint.targets[0].reason, "multi_bot_hint")
    assert.deepEqual(hint.targets[0].otherPersonas, ["Bob"])

    // Slack permalink parsing & DM routing + file scope checks
    assert.equal(
      parseSlackThreadTarget("https://berri.slack.com/archives/C0123456789/p1700000000000100"),
      "C0123456789:1700000000.000100",
    )
    assert.equal(
      parseSlackThreadTarget("https://berri.slack.com/archives/C0123456789/p1700000000000200?thread_ts=1700000000.000100&cid=C0123456789"),
      "C0123456789:1700000000.000100",
    )
    await personas.upsert({ name: "Alice", sessionId: "sess-a", userId: "u1", dms: true })
    const dmRoute = await personas.route({ channel: "D0123456789", isDm: true, text: "hello in dm" })
    assert.equal(dmRoute.targets.length, 1)
    assert.equal(dmRoute.targets[0].persona.name, "Alice")
    assert.equal(await personas.isFileAccessible(["eng"], false), true)
    assert.equal(await personas.isFileAccessible(["C_OTHER"], false), false)
    assert.equal(await personas.isFileAccessible(["D0123456789"], true), true)
  } finally {
    await server.close()
  }
})

test("internal /api/internal/slack/* control plane manages personas via session control token", async () => {
  const server = await createServer({
    config: loadConfig({ MOYAI_TEMPORAL_ENABLED: "false", MOYAI_AUTH_MODE: "dev", MOYAI_CHECKPOINT_STORAGE: "local" }),
    sandboxes: noopSandboxes,
  })
  try {
    const sess = await server.orchestrator.createSession({ userId: "dev", teamId: "dev", title: "Alice Bot" })
    const token = issueSessionControlToken(server.config.sessionSecret, sess)
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" }

    // Unauthenticated call is rejected
    const unauth = await server.app.inject({ method: "GET", url: "/api/internal/slack/status" })
    assert.equal(unauth.statusCode, 401)

    // Start persona with channel + permalink thread + dms
    const started = await server.app.inject({
      method: "POST",
      url: "/api/internal/slack/start",
      headers,
      payload: {
        name: "Alice",
        channels: ["#eng-requests"],
        threads: ["https://berri.slack.com/archives/C0123456789/p1700000000000100"],
        dms: true,
      },
    })
    assert.equal(started.statusCode, 201)
    const p1 = (started.json() as { persona: { name: string; channels: string[]; threads: string[]; dms: boolean } }).persona
    assert.equal(p1.name, "Alice")
    assert.deepEqual(p1.channels, ["eng-requests"])
    assert.deepEqual(p1.threads, ["C0123456789:1700000000.000100"])
    assert.equal(p1.dms, true)

    // Listen + unlisten + who + stop
    const listened = await server.app.inject({
      method: "POST",
      url: "/api/internal/slack/listen",
      headers,
      payload: { channels: ["platform"] },
    })
    assert.equal(listened.statusCode, 200)
    assert.deepEqual((listened.json() as { persona: { channels: string[] } }).persona.channels, ["eng-requests", "platform"])

    const unlistened = await server.app.inject({
      method: "POST",
      url: "/api/internal/slack/unlisten",
      headers,
      payload: { channels: ["eng-requests"], dms: true },
    })
    assert.equal(unlistened.statusCode, 200)
    const pAfter = (unlistened.json() as { persona: { channels: string[]; dms: boolean } }).persona
    assert.deepEqual(pAfter.channels, ["platform"])
    assert.equal(pAfter.dms, false)

    const who = await server.app.inject({ method: "GET", url: "/api/internal/slack/who", headers })
    assert.equal(who.statusCode, 200)
    assert.equal((who.json() as { personas: unknown[] }).personas.length, 1)

    const stopped = await server.app.inject({ method: "POST", url: "/api/internal/slack/stop", headers, payload: {} })
    assert.equal(stopped.statusCode, 200)
    assert.equal((stopped.json() as { ok: boolean }).ok, true)
  } finally {
    await server.close()
  }
})
