import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryStore } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { parseProfileClick, profileLimit, profileListReply, SlackProfiles } from "./profiles.js"

const box = new SecretBox("test-only-session-secret-32-characters")

test("profiles persist per account and respect the limit", async () => {
  const store = new MemoryStore()
  const profiles = new SlackProfiles(store, box)
  assert.deepEqual(await profiles.all("inst", "user"), {})
  assert.equal(await profiles.save("inst", "user", "fast", { harnessId: "codex", modelId: "m1" }), undefined)
  assert.equal(await profiles.save("inst", "user", "fast", { harnessId: "codex", modelId: "m2" }), undefined)
  assert.deepEqual(await profiles.all("inst", "user"), { fast: { harnessId: "codex", modelId: "m2" } })
  assert.deepEqual(await profiles.all("inst", "other"), {})
  for (let index = 1; index < profileLimit; index++) {
    assert.equal(await profiles.save("inst", "user", `p${index}`, { harnessId: "codex", modelId: "m" }), undefined)
  }
  assert.match((await profiles.save("inst", "user", "over", { harnessId: "codex", modelId: "m" }))!, /Delete one first/)
  // Overwriting an existing name is allowed at the limit.
  assert.equal(await profiles.save("inst", "user", "fast", { harnessId: "hermes", modelId: "m3" }), undefined)
  assert.equal(await profiles.remove("inst", "user", "missing"), false)
  assert.equal(await profiles.remove("inst", "user", "fast"), true)
  assert.equal((await profiles.all("inst", "user")).fast, undefined)
})

test("the profile list renders one-tap buttons with the active profile highlighted", () => {
  const reply = profileListReply("1700.100", { harnessId: "codex", modelId: "m1" }, {
    fast: { harnessId: "codex", modelId: "m1" },
    deep: { harnessId: "claude-code", modelId: "m2" },
  }, id => id)
  assert.match(reply.text, /Now running 🌀 codex · `m1`/)
  assert.match(reply.text, /• 🧠 claude-code · `m2` \(`deep`\)/)
  const blocks = reply.blocks as Array<Record<string, unknown>>
  const actions = blocks.find(block => block.type === "actions")!
  assert.equal(actions.block_id, "moyai_profile:1700.100")
  const buttons = actions.elements as Array<{ action_id: string; value: string; text: { text: string }; style?: string }>
  assert.deepEqual(buttons.map(button => [button.action_id, button.value, button.text.text, button.style]), [
    ["apply_profile_0", "deep", "🧠 deep", undefined],
    ["apply_profile_1", "fast", "🌀 fast", "primary"],
  ])
  assert.equal((profileListReply("1700.100", { harnessId: "codex", modelId: "m1" }, {}, id => id).blocks as unknown[]).length, 2)
})

test("only a well-formed profile click on this server's buttons is accepted", () => {
  const payload = {
    type: "block_actions",
    team: { id: "T1" },
    user: { id: "U2" },
    channel: { id: "C1" },
    response_url: "https://hooks.slack.com/actions/T1/1/x",
    actions: [{ block_id: "moyai_profile:1700.100", action_id: "apply_profile_0", value: "Fast", action_ts: "1701.001" }],
  }
  assert.deepEqual(parseProfileClick(payload), {
    teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100", name: "fast",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.001",
  })
  assert.equal(parseProfileClick(undefined), undefined)
  assert.equal(parseProfileClick({ ...payload, type: "view_submission" }), undefined)
  assert.equal(parseProfileClick({ ...payload, actions: [...payload.actions, ...payload.actions] }), undefined)
  assert.equal(parseProfileClick({ ...payload, actions: [{ ...payload.actions[0], block_id: "other:1700.100" }] }), undefined)
  assert.equal(parseProfileClick({ ...payload, actions: [{ ...payload.actions[0], block_id: "moyai_profile:evil" }] }), undefined)
  assert.equal(parseProfileClick({ ...payload, actions: [{ ...payload.actions[0], block_id: "moyai_profile:1.1:2" }] }), undefined)
  assert.equal(parseProfileClick({ ...payload, actions: [{ ...payload.actions[0], action_id: "apply_profile_x" }] }), undefined)
  assert.equal(parseProfileClick({ ...payload, actions: [{ ...payload.actions[0], value: "not a name!" }] }), undefined)
  assert.equal(parseProfileClick({ ...payload, actions: [{ ...payload.actions[0], action_ts: "now" }] }), undefined)
  assert.equal(parseProfileClick({ ...payload, channel: { id: "evil" } }), undefined)
  assert.equal(parseProfileClick({ ...payload, user: { id: "<script>" } }), undefined)
  // A non-Slack response URL is dropped while the click still applies.
  assert.equal(parseProfileClick({ ...payload, response_url: "https://evil.example/x" })?.responseUrl, undefined)
  assert.equal(parseProfileClick({ ...payload, response_url: "http://hooks.slack.com/x" })?.responseUrl, undefined)
})
