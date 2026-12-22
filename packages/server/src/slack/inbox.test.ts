import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { MemoryStore } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { SlackInbox, type Admission, type SlackRequest } from "./inbox.js"

it("reclaims a legacy resumed mention after its processing lease expires", async t => {
  const store = new MemoryStore()
  const box = new SecretBox(randomUUID())
  const key = "slack:incoming:example:C1:100.1"
  const request: SlackRequest = {
    installation: "example", channel: "C1", ts: "100.1", threadTs: "100.1", userId: "U1",
    direct: false, isMention: true, isChannelReply: false,
    message: { id: "C1:100.1", text: "check", metadata: {} },
  }
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const until = now + 60_000
  await store.updateGatewayGrant(key, async () => box.seal(key, {
    request, linkId: "link", resumed: true, owner: "previous-worker", until,
  }))
  const dispatch = t.mock.fn(async (_request: SlackRequest, _admission: Admission) => {})
  const inbox = new SlackInbox(store, box, new AbortController().signal, dispatch)
  await inbox.recover(async () => false)
  assert.equal(dispatch.mock.callCount(), 0)

  now = until + 1
  await inbox.recover(async () => false)
  assert.equal(dispatch.mock.callCount(), 1)
  assert.deepEqual(dispatch.mock.calls[0].arguments[0], request)
  assert.equal(dispatch.mock.calls[0].arguments[1].resumed, true)
})

it("withdraws all pending mentions of a message and rejects late mentions across replicas", async () => {
  const store = new MemoryStore()
  const box = new SecretBox(randomUUID())
  const admissions: Admission[] = []
  let start!: () => void
  let finish!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const release = new Promise<void>(resolve => { finish = resolve })
  const replica = () => new SlackInbox(store, box, new AbortController().signal, async (_, admission) => {
    admissions.push(admission)
    if (admissions.length === 3) start()
    await release
  })
  const inbox = replica()
  const request = (managedBotId: string, ts = "100.1"): SlackRequest => ({
    managedBotId, installation: "example", channel: "C1", ts, threadTs: ts, userId: "U1",
    direct: false, isMention: true, isChannelReply: false,
    message: { id: managedBotId + ":C1:" + ts, text: "check", metadata: {} },
  })
  try {
    await inbox.receive(request("bot-1"), "link")
    await inbox.receive(request("bot-2"), "link")
    await inbox.receive(request("bot-3", "100.2"), "link")
    await started
    await replica().cancel("example", "C1", "100.1")
    assert.deepEqual(await Promise.all(admissions.map(a => a.current())), [false, false, true])
    await replica().receive(request("bot-4"), "link")
    await replica().receive(request("bot-1"), "link")
    assert.equal((await store.listGatewayGrants("slack:incoming:")).length, 1)
    assert.equal(admissions.length, 3)
  } finally { finish() }
})

it("reports acquisition and contention when two recovery workers see the same ticket", async t => {
  const store = new MemoryStore()
  const box = new SecretBox(randomUUID())
  const log = t.mock.method(console, "info", () => {})
  let calls = 0
  const replica = () => new SlackInbox(store, box, new AbortController().signal, async () => { calls++ })
  const inbox = replica()
  const request: SlackRequest = {
    installation: randomUUID(), channel: "C1", ts: "100.2", threadTs: "100.1", userId: "U1",
    direct: false, isMention: false, isChannelReply: true,
    message: { id: "C1:100.2", text: "check", metadata: {} },
  }
  await inbox.receive(request, "link", true)
  let checked = 0
  let resume!: () => void
  const bothRead = new Promise<void>(resolve => { resume = resolve })
  const ignores = async () => {
    if (++checked === 2) resume()
    await bothRead
    return false
  }
  await Promise.all([inbox.recover(ignores), replica().recover(ignores)])
  const decisions = log.mock.calls.map(call => JSON.parse(String(call.arguments[0])))
  assert.deepEqual(decisions.map(d => [d["slack.disposition"], d["slack.reason"]]), [
    ["stored", "waiting_for_mention"], ["lease_acquired", "recovered"], ["lease_contended", "lease_lost"],
  ])
  assert.equal(calls, 1)
})
