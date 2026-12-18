import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { RunSchema } from "@moyai/shared"
import type { Activity } from "@microsoft/teams.api"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { SecretBox, workspaceInputs } from "../workspace/messages.js"
import { teamsRequest } from "./bot.js"
import { TeamsWorkspace } from "./workspace.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: "https://moyai.example.test",
})
const settings = { clientId: "client", tenantId: "tenant", clientSecret: "test", installation: "one", revision: "v1" }
const box = new SecretBox(config.sessionSecret)
const user = { id: "owner", name: "Ada", email: "ada@example.test", role: "member" as const, teamId: null }
const from = { id: "29:user.example", role: "user", aadObjectId: "person" }
const recipient = { id: "28:client", role: "bot" }
const mention = { type: "mention", mentioned: recipient, text: "<at>Moyai</at>" }
const serviceUrl = "https://smba.trafficmanager.net/amer"
const message = {
  type: "message", channelId: "msteams", serviceUrl, recipient, from, id: "1000",
  conversation: { id: "19:channel;messageid=1000", conversationType: "channel", tenantId: "tenant" },
  text: "<at>Moyai</at> review", entities: [mention],
}
const direct = { ...message, conversation: { ...message.conversation, id: "a:chat", conversationType: "personal" }, entities: [] }

test("only accepts this installation, authentic mentions and replies in a thread", () => {
  const read = (fields: object) => teamsRequest(settings, { ...message, ...fields } as Activity, box)
  assert.equal(read({})?.message.text, "review")
  assert.equal(read({ from: recipient }), undefined)
  assert.equal(read({ recipient: { id: "28:other" } }), undefined)
  assert.equal(read({ channelData: { tenant: { id: "other" } } }), undefined)
  assert.equal(read({ entities: [] }), undefined)
  assert.equal(read({ entities: [], id: "1001", text: "!aside private" }), undefined)
  assert.equal(read({ entities: [], id: "1002", text: "continue" })?.isChannelReply, true)
  assert.equal(read({ conversation: { ...message.conversation, id: "19:channel" }, channelData: { replyChain: { id: "900" } } })?.threadTs, "900")
  assert.equal(read({ text: "<at>Moyai</at> /allow <@U1>" })?.command?.action, "help")
  const teammate = { type: "mention", mentioned: { id: "29:alex" }, text: "<at>Alex Doe</at>" }
  assert.deepEqual(read({ entities: [mention, teammate], text: `<at>Moyai</at> allow ${teammate.text}` })?.command,
    { action: "allow", target: "29:alex" })
})

async function setup(t: TestContext) {
  const store = new MemoryStore()
  await store.updateGatewayGrant("teams:workspace", async () => box.seal("teams:workspace", settings))
  const sessions = new SessionOrchestrator(config, store, createSandboxProvider(config), createCheckpointStorage(config), new LiteLLMGateway(config))
  const starts = t.mock.method(sessions, "startTurn", async (input: Parameters<typeof sessions.startTurn>[0]) => {
    const run = RunSchema.parse({ ...input, id: "run", status: "completed", modelId: config.defaultModel,
      harnessId: "codex", writerEpoch: 1, startedAt: new Date().toISOString() })
    await store.createRun(run)
    await input.onQueued?.(store, run.id, 0)
    return { run, deduplicated: true }
  })
  const workspace = new TeamsWorkspace(store, config, sessions)
  t.after(() => workspace.close())
  const app = await workspace["client"](settings)
  // Exercise the SDK router and sender, recording the selected outbound SDK operation before network I/O.
  const api = app.api.clone()
  t.mock.method(app.api, "clone", () => api)
  const dm = t.mock.method(app.api.conversations, "create", async () => ({ id: "a:private" }))
  const targeted = t.mock.method(api.conversations, "createTargetedReplyChainActivity", async () => ({ id: "sent" }))
  const personal = t.mock.method(api.conversations, "createActivity", async () => ({ id: "sent" }))
  const member = t.mock.method(app.api.conversations, "members", () => ({
    getById: async () => ({ ...from, tenantId: settings.tenantId, userRole: "user" }),
  }))
  async function receive(body: typeof message | typeof direct, extra: object = {}) {
    const result = await app.onActivity({ body: { ...body, ...extra }, token: {
      appId: settings.clientId, from: "azure", serviceUrl, fromId: from.id, isExpired: () => false,
    } })
    assert.equal(result.status, 200)
    await new Promise(resolve => setImmediate(resolve))
  }
  return { workspace, store, targeted, personal, dm, receive, member, starts }
}

test("private DM codes preserve Teams IDs, deduplicate deliveries and revoke on unlink", async t => {
  const { workspace, receive, personal } = await setup(t)
  await receive(direct, { text: "link" })
  await receive(direct, { text: "link" })
  assert.equal(personal.mock.callCount(), 1)
  const text = personal.mock.calls[0].arguments[1]?.text
  assert.ok(text)
  const code = /`(29:[^`]+)`/.exec(text)![1]
  const link = await workspace.messages.link("one", code, user, false)
  assert.equal(link.sender, from.id)
  await assert.rejects(workspace.messages.link("one", code, user, false))
  await receive(direct, { id: "1001", text: "unlink" })
  assert.equal(await workspace.messages.profileId("one", from.id), null)
})

test("the link goes only to the requester and a withdrawal prevents resuming the held prompt", async t => {
  const { workspace, receive, targeted } = await setup(t)
  await receive(message)
  assert.equal(targeted.mock.callCount(), 1)
  const [channel, root, activity] = targeted.mock.calls[0].arguments
  assert.equal(channel, "19:channel")
  assert.equal(root, "1000")
  assert.ok(activity?.text)
  assert.equal(activity.recipient?.id, from.id)
  assert.equal(activity.recipient?.isTargeted, true)
  const token = /teams_profile_link=([\w-]+)/.exec(activity.text)![1]
  assert.equal((await workspace.confirmProfileLink(token)).userId, from.id)
  await receive(message, { type: "messageDelete", from: undefined })
  assert.equal((await workspace.confirmProfileLink(token, user)).resuming, false)
  await assert.rejects(workspace.confirmProfileLink(token, user))
})

test("an Adaptive Card selection applies only to the linked owner and original session", async t => {
  const { workspace, receive, targeted, store } = await setup(t)
  const pending = await workspace.messages.issueProfileLink("one", from.id, Date.now() + 60_000)
  await workspace.messages.confirmProfileLink("one", from.id, pending!.nonce, user, false)
  await receive(message, { text: "<at>Moyai</at> /agent" })
  const [session] = await store.listSessions()
  assert.ok(session)
  const activity = targeted.mock.calls[0].arguments[2]
  assert.ok(activity && "attachments" in activity && activity.attachments?.length)
  const card = activity.attachments[0].content
  const value = { picker: card.actions[0].data.picker, choice: card.body[0].choices[0].value }
  const submit = { ...message, value, text: "", entities: [], id: "1001" }
  const read = (fields: object) => teamsRequest(settings, { ...submit, ...fields } as unknown as Activity, box)
  assert.equal(read({})?.selection?.sessionId, session.id)
  assert.equal(read({})?.command?.action, "agent")
  assert.equal(read({ from: { ...from, id: "29:other" } }), undefined)
  assert.equal(read({ conversation: { ...message.conversation, id: "19:channel;messageid=2000" } }), undefined)
  assert.equal(read({ value: { ...value, choice: "agent /revoke" } }), undefined)
})

test("linking resumes exactly one prompt, keeps attachment URLs sealed and rechecks membership for replies", async t => {
  const { workspace, store, receive, targeted, starts, member, dm, personal } = await setup(t)
  const url = `${serviceUrl}/v3/attachments/abc/views/original`
  await receive(message, { attachments: [{ contentType: "image/png", contentUrl: url }] })
  assert.equal(starts.mock.callCount(), 0)
  const token = /teams_profile_link=([\w-]+)/.exec(targeted.mock.calls[0].arguments[2]?.text ?? "")![1]
  assert.equal((await workspace.confirmProfileLink(token, user)).resuming, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(dm.mock.calls[0].arguments[0]?.members, [{ id: from.id, role: "user" }])
  assert.equal(personal.mock.calls[0].arguments[0], "a:private")
  assert.match(personal.mock.calls[0].arguments[1]?.text ?? "", /successfully connected/)
  await receive(message)
  assert.equal(starts.mock.callCount(), 1)
  const turn = starts.mock.calls[0].arguments[0]
  const source = turn.message!.source
  assert.equal(source.kind, "teams")
  assert.equal(source.threadTs, "1000")
  assert.equal(turn.prompt, "review")
  const inputs = workspaceInputs(source, box)
  assert.equal(inputs?.files.length, 1)
  assert.ok(!JSON.stringify([turn, inputs]).includes(url))
  const session = (await store.getSession(turn.sessionId))!
  const run = (await store.getRun("run"))!
  assert.equal(await workspace.authorizeTurn(session, run, source), true)
  assert.equal(await workspace.authorizeTurn(session, run, { ...source, threadTs: "wrong" }), false)
  assert.equal(await workspace.authorizeTurn(session, run, source, true), false)
  member.mock.mockImplementation(() => ({ getById: async () => ({ ...from, tenantId: "tenant", userRole: "Guest" }) }))
  assert.equal(await workspace.authorizeTurn(session, run, source), false)
  await workspace.save("v1", null)
  assert.deepEqual(await workspace.sessionIds(user), [])
  assert.equal(await workspace.authorizeTurn(session, run, source), false)
})
