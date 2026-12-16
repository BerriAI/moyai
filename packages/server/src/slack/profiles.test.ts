import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryStore } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { agentPickerReply, modelPickerReply, parseSlackClick, profileLimit, profileListReply, SlackProfiles } from "./profiles.js"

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

const logo = (id: string) => `https://moyai.example/harness-logos/${id}.png`

test("the profile list renders one-tap buttons with the active profile highlighted", () => {
  const reply = profileListReply("1700.100", { harnessId: "codex", modelId: "m1" }, {
    fast: { harnessId: "codex", modelId: "m1" },
    deep: { harnessId: "claude-code", modelId: "m2" },
  }, id => id, logo)
  assert.match(reply.text, /Now running codex · `m1`/)
  assert.match(reply.text, /• claude-code · `m2` \(`deep`\)/)
  const blocks = reply.blocks as Array<Record<string, any>>
  assert.equal(blocks[0].accessory.image_url, logo("codex"))
  const lines = blocks.filter(block => block.type === "context" && block.elements[0]?.type === "image")
  assert.deepEqual(lines.map(line => [line.elements[0].image_url, line.elements[1].text]), [
    [logo("claude-code"), "claude-code · `m2` (`deep`)"],
    [logo("codex"), "codex · `m1` (`fast`)"],
  ])
  const actions = blocks.find(block => block.type === "actions")!
  assert.equal(actions.block_id, "moyai_profile:1700.100")
  const buttons = actions.elements as Array<{ action_id: string; value?: string; text: { text: string }; style?: string }>
  assert.deepEqual(buttons.map(button => [button.action_id, button.value, button.text.text, button.style]), [
    ["apply_profile_0", "deep", "deep", undefined],
    ["apply_profile_1", "fast", "fast", "primary"],
    ["save_profile", undefined, "Save", undefined],
  ])
  // Without saved profiles only the Save button renders.
  const empty = profileListReply("1700.100", { harnessId: "codex", modelId: "m1" }, {}, id => id, logo)
  const emptyActions = (empty.blocks as Array<Record<string, any>>).find(block => block.type === "actions")!
  assert.deepEqual(emptyActions.elements.map((e: any) => e.action_id), ["save_profile"])
})

test("the agent picker renders a dropdown with the current agent preselected and a Save button", () => {
  const harnesses = [{ id: "claude-code", name: "Claude Code" }, { id: "codex", name: "Codex" }]
  const reply = agentPickerReply("fallback", "1700.100", { harnessId: "codex", modelId: "m1" }, harnesses, id => id, logo)
  assert.equal(reply.text, "fallback")
  const blocks = reply.blocks as Array<Record<string, any>>
  assert.equal(blocks[0].accessory.image_url, logo("codex"))
  const legend = blocks.find(block => block.type === "context" && block.elements[0]?.type === "image")!
  assert.deepEqual(legend.elements.map((e: any) => e.image_url ?? e.text),
    [logo("claude-code"), "*Claude Code*", logo("codex"), "*Codex*"])
  const agents = blocks.find(block => block.block_id === "moyai_pick:1700.100")!
  const [select, save] = agents.elements
  assert.equal(select.action_id, "pick_agent")
  assert.deepEqual(select.options.map((option: any) => [option.value, option.text.text]),
    [["claude-code", "Claude Code"], ["codex", "Codex"]])
  assert.equal(select.initial_option.value, "codex")
  assert.deepEqual([save.action_id, save.text.text, save.style], ["save_agent", "Save", "primary"])
})

test("the model picker renders a grouped dropdown within Slack's option limits and a Save button", () => {
  const reply = modelPickerReply("fallback", "1700.100", { harnessId: "codex", modelId: "a/m1" },
    ["a/m1", "a/m2", "b/m3", "bare"], id => id, logo)
  assert.equal(reply.text, "fallback")
  const models = (reply.blocks as Array<Record<string, any>>).find(block => block.block_id === "moyai_pick_model:1700.100")!
  const [select, save] = models.elements
  assert.equal(select.action_id, "stage_model")
  assert.deepEqual(select.option_groups.map((group: any) => [group.label.text, group.options.map((o: any) => [o.value, o.text.text])]), [
    ["a", [["a/m1", "m1"], ["a/m2", "m2"]]],
    ["b", [["b/m3", "m3"]]],
    ["models", [["bare", "bare"]]],
  ])
  assert.equal(select.initial_option.value, "a/m1")
  assert.deepEqual([save.action_id, save.text.text, save.style], ["save_model", "Save", "primary"])
  // Oversized ids cannot exceed Slack's option-value limit; an empty catalog falls back to text.
  const long = modelPickerReply("fallback", "1700.100", { harnessId: "codex", modelId: "m1" }, ["x".repeat(151), "m1"], id => id, logo)
  const longSelect = (long.blocks as Array<Record<string, any>>).find(block => block.block_id === "moyai_pick_model:1700.100")!
  assert.deepEqual(longSelect.elements[0].option_groups.flatMap((group: any) => group.options.map((o: any) => o.value)), ["m1"])
  assert.deepEqual(modelPickerReply("fallback", "1700.100", { harnessId: "codex", modelId: "m1" }, ["x".repeat(151)], id => id, logo),
    { text: "fallback" })
})

test("only a well-formed click on this server's controls is accepted", () => {
  const payload = {
    type: "block_actions",
    team: { id: "T1" },
    user: { id: "U2" },
    channel: { id: "C1" },
    response_url: "https://hooks.slack.com/actions/T1/1/x",
    actions: [{ block_id: "moyai_profile:1700.100", action_id: "apply_profile_0", value: "Fast", action_ts: "1701.001" }],
  }
  assert.deepEqual(parseSlackClick(payload), {
    kind: "profile", teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100", name: "fast",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.001",
  })
  const agent = { ...payload, actions: [{ block_id: "moyai_pick:1700.100", action_id: "pick_agent_1", value: "codex", action_ts: "1701.002" }] }
  assert.deepEqual(parseSlackClick(agent), {
    kind: "agent", teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100", harnessId: "codex",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.002",
  })
  const model = {
    ...payload,
    actions: [{ block_id: "moyai_pick_model:1700.100", action_id: "save_model", action_ts: "1701.003" }],
    state: { values: { "moyai_pick_model:1700.100": { stage_model: { selected_option: { value: "openai/gpt-5" } } } } },
  }
  assert.deepEqual(parseSlackClick(model), {
    kind: "model", teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100", modelId: "openai/gpt-5",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.003",
  })
  // The dropdown's own dispatch only stages the pick; Save submits it.
  assert.equal(parseSlackClick({ ...model, actions: [{
    block_id: "moyai_pick_model:1700.100", action_id: "stage_model",
    selected_option: { value: "openai/gpt-5" }, action_ts: "1701.003",
  }] }), undefined)
  assert.equal(parseSlackClick({ ...model, state: undefined })?.kind, "incomplete")
  const saveAgent = {
    ...payload,
    actions: [{ block_id: "moyai_pick:1700.100", action_id: "save_agent", action_ts: "1701.004" }],
    state: { values: { "moyai_pick:1700.100": { pick_agent: { selected_option: { value: "codex" } } } } },
  }
  assert.deepEqual(parseSlackClick(saveAgent), {
    kind: "agent", teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100", harnessId: "codex",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.004",
  })
  assert.deepEqual(parseSlackClick({ ...saveAgent, state: {} }), {
    kind: "incomplete", control: "agent", teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.004",
  })
  assert.equal(parseSlackClick({
    ...payload,
    actions: [{ block_id: "moyai_profile:1700.100", action_id: "save_profile", action_ts: "1701.005" }],
  })?.kind, "save")
  assert.equal(parseSlackClick(undefined), undefined)
  assert.equal(parseSlackClick({ ...payload, type: "view_submission" }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [...payload.actions, ...payload.actions] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], block_id: "other:1700.100" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], block_id: "moyai_profile:evil" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], block_id: "moyai_profile:1.1:2" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], action_id: "apply_profile_x" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], value: "not a name!" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], action_ts: "now" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, channel: { id: "evil" } }), undefined)
  assert.equal(parseSlackClick({ ...payload, user: { id: "<script>" } }), undefined)
  assert.equal(parseSlackClick({ ...agent, actions: [{ ...agent.actions[0], value: "-bad id" }] }), undefined)
  const staged = (value: string) => ({ values: { "moyai_pick_model:1700.100": { stage_model: { selected_option: { value } } } } })
  assert.equal(parseSlackClick({ ...model, state: staged("has <angle>") }), undefined)
  assert.equal(parseSlackClick({ ...model, state: staged("x".repeat(513)) }), undefined)
  assert.equal(parseSlackClick({ ...saveAgent, state: { values: { "moyai_pick:1700.100": { pick_agent: { selected_option: { value: "-bad id" } } } } } }), undefined)
  // A non-Slack response URL is dropped while the click still applies.
  assert.equal(parseSlackClick({ ...payload, response_url: "https://evil.example/x" })?.responseUrl, undefined)
  assert.equal(parseSlackClick({ ...payload, response_url: "http://hooks.slack.com/x" })?.responseUrl, undefined)
})
