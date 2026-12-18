import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryStore } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { agentOptions, agentPickerReply, modelOptions, modelPickerReply, parseSlackClick, parseSlackSignInClick, profileLimit, profileListReply, SlackProfiles } from "./profiles.js"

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
  assert.match((await profiles.save("inst", "user", "constructor", { harnessId: "codex", modelId: "m" }))!, /Delete one first/)
  // Overwriting an existing name is allowed at the limit.
  assert.equal(await profiles.save("inst", "user", "fast", { harnessId: "hermes", modelId: "m3" }), undefined)
  assert.equal(await profiles.remove("inst", "user", "missing"), false)
  assert.equal(await profiles.remove("inst", "user", "fast"), true)
  assert.equal((await profiles.all("inst", "user")).fast, undefined)
  assert.equal(await profiles.remove("inst", "user", "constructor"), false)
  assert.equal(await profiles.save("inst", "user", "constructor", { harnessId: "codex", modelId: "m" }), undefined)
  assert.equal(await profiles.remove("inst", "user", "constructor"), true)
})

test("the profile list renders profile lines plus a dropdown and Save, active profile preselected", () => {
  const reply = profileListReply("1700.100", { harnessId: "codex", modelId: "m1" }, {
    fast: { harnessId: "codex", modelId: "m1" },
    deep: { harnessId: "claude-code", modelId: "m2" },
  }, id => id)
  assert.match(reply.text, /Now running codex · `m1`/)
  assert.match(reply.text, /• claude-code · `m2` \(`deep`\)/)
  assert.doesNotMatch(reply.text, /\p{Extended_Pictographic}/u)
  const blocks = reply.blocks as Array<Record<string, any>>
  // No remote images: a deployment Slack cannot reach renders a broken tile.
  assert.equal(JSON.stringify(blocks).includes('"image"'), false)
  const lines = blocks.filter(block => block.type === "context" && block.elements[0]?.text?.includes("·"))
  assert.deepEqual(lines.map(line => line.elements[0].text), [
    "claude-code · `m2` (`deep`)",
    "codex · `m1` (`fast`)",
  ])
  const actions = blocks.find(block => block.type === "actions")!
  assert.equal(actions.block_id, "moyai_profile:1700.100")
  const [select, save] = actions.elements
  assert.equal(select.action_id, "pick_profile")
  assert.equal(select.type, "external_select")
  assert.equal(select.min_query_length, 0)
  assert.equal(select.initial_option.value, "fast")
  assert.deepEqual([save.action_id, save.text.text, save.style], ["save", "Save", "primary"])
  assert.equal((profileListReply("1700.100", { harnessId: "codex", modelId: "m1" }, {}, id => id).blocks as unknown[]).length, 2)
})

test("the agent picker renders a dropdown plus Save with the active agent preselected", () => {
  const harnesses = [{ id: "claude-code", name: "Claude Code" }, { id: "codex", name: "Codex" }]
  const reply = agentPickerReply("fallback", "1700.100", { harnessId: "codex", modelId: "m1" }, harnesses, id => id)
  assert.equal(reply.text, "fallback")
  const blocks = reply.blocks as Array<Record<string, any>>
  assert.equal(JSON.stringify(blocks).includes('"image"'), false)
  const agents = blocks.find(block => block.block_id === "moyai_pick:1700.100")!
  const [select, save] = agents.elements
  assert.equal(select.action_id, "pick_agent")
  assert.equal(select.type, "external_select")
  assert.equal(select.min_query_length, 0)
  assert.deepEqual(agentOptions(harnesses, "").options.map(option => [option.value, option.text.text]),
    [["claude-code", "Claude Code"], ["codex", "Codex"]])
  assert.equal(select.initial_option.value, "codex")
  assert.equal(save.action_id, "save")
})

function catalog(ids: string[]) {
  return new Map(ids.map(id => [id, "litellm"]))
}

test("the model picker groups the catalog by provider within Slack's option limits", () => {
  const ids = ["anthropic/claude-fable-5", "anthropic/claude-opus-5-5", "openai/gpt-5", "local-model"]
  const reply = modelPickerReply("fallback", "1700.100", { harnessId: "codex", modelId: "anthropic/claude-fable-5" }, ids, id => id)
  assert.equal(reply.text, "fallback")
  const blocks = reply.blocks as Array<Record<string, any>>
  assert.equal(JSON.stringify(blocks).includes('"image"'), false)
  const models = blocks.find(block => block.block_id === "moyai_pick_model:1700.100")!
  const [select, save] = models.elements
  assert.equal(select.action_id, "pick_model")
  assert.equal(select.type, "external_select")
  assert.equal(select.min_query_length, 0)
  assert.deepEqual(modelOptions(catalog(ids), "").option_groups!.map(group =>
    [group.label.text, ...group.options.map((option: any) => [option.value, option.text.text])]), [
    ["anthropic", ["anthropic/claude-fable-5", "claude-fable-5"], ["anthropic/claude-opus-5-5", "claude-opus-5-5"]],
    ["openai", ["openai/gpt-5", "gpt-5"]],
    ["litellm", ["local-model", "local-model"]],
  ])
  assert.deepEqual(select.initial_option, { text: { type: "plain_text", text: "claude-fable-5" }, value: "anthropic/claude-fable-5" })
  assert.equal(save.action_id, "save")
  // Oversized ids cannot exceed Slack's option-value limit; an empty catalog falls back to text.
  const long = modelPickerReply("fallback", "1700.100", { harnessId: "codex", modelId: "m1" }, ["x".repeat(151), "m1"], id => id)
  const longSelect = (long.blocks as Array<Record<string, any>>).find(block => block.block_id === "moyai_pick_model:1700.100")!
  assert.equal(longSelect.elements[0].initial_option.value, "m1")
  assert.deepEqual(modelOptions(catalog(["x".repeat(151)]), ""), { options: [] })
  assert.deepEqual(modelPickerReply("fallback", "1700.100", { harnessId: "codex", modelId: "m1" }, ["x".repeat(151)], id => id),
    { text: "fallback" })
})

test("large menus browse across providers and search before applying Slack's response limit", () => {
  const ids = [...Array.from({ length: 150 }, (_, i) => `a/gpt-${i}`), "openai/gpt-5", "openai/gpt"]
  const results = (query: string) => modelOptions(catalog(ids), query).option_groups!.flatMap(group => group.options.map(item => item.value))
  assert.equal(results("").length, 100)
  assert.ok(results("").includes("openai/gpt-5"))
  assert.equal(results("gpt").length, 100)
  assert.equal(results("gpt")[0], "openai/gpt")
  assert.deepEqual(results(" OPENAI gpt-5 "), ["openai/gpt-5"])
  assert.deepEqual(modelOptions(catalog(ids), "absent"), { options: [] })
  const agents = ids.map((id, i) => ({ id: `agent-${i}`, name: id }))
  assert.equal(agentOptions(agents, "").options.length, 100)
  assert.equal(agentOptions(agents, "openai/gpt-5").options[0].value, "agent-150")
})

function stagedState(blockId: string, selectId: string, value: string) {
  return { values: { [blockId]: { [selectId]: { selected_option: { value } } } } }
}

test("only a well-formed Save tap on this server's pickers is accepted", () => {
  const payload = {
    type: "block_actions",
    team: { id: "T1" },
    user: { id: "U2" },
    channel: { id: "C1" },
    response_url: "https://hooks.slack.com/actions/T1/1/x",
    actions: [{ block_id: "moyai_profile:1700.100", action_id: "save", action_ts: "1701.001" }],
    state: stagedState("moyai_profile:1700.100", "pick_profile", "Fast"),
  }
  assert.deepEqual(parseSlackClick(payload), {
    kind: "profile", teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100", name: "fast",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.001",
  })
  const agent = {
    ...payload,
    actions: [{ block_id: "moyai_pick:1700.100", action_id: "save", action_ts: "1701.002" }],
    state: stagedState("moyai_pick:1700.100", "pick_agent", "codex"),
  }
  assert.deepEqual(parseSlackClick(agent), {
    kind: "agent", teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100", harnessId: "codex",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.002",
  })
  const model = {
    ...payload,
    actions: [{ block_id: "moyai_pick_model:1700.100", action_id: "save", action_ts: "1701.003" }],
    state: stagedState("moyai_pick_model:1700.100", "pick_model", "openai/gpt-5"),
  }
  assert.deepEqual(parseSlackClick(model), {
    kind: "model", teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100", modelId: "openai/gpt-5",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.003",
  })
  // A Save tap before any pick still routes so the owner gets an explanation.
  assert.deepEqual(parseSlackClick({ ...model, state: undefined }), {
    kind: "model", teamId: "T1", userId: "U2", channel: "C1", threadTs: "1700.100",
    responseUrl: "https://hooks.slack.com/actions/T1/1/x",
    deliveryKey: "slack:interactive:C1:U2:1701.003",
  })
  // The dropdown's own events stage a pick client-side and are ignored here.
  assert.equal(parseSlackClick({ ...model, actions: [{ ...model.actions[0], action_id: "pick_model", selected_option: { value: "openai/gpt-5" } }] }), undefined)
  assert.equal(parseSlackClick(undefined), undefined)
  assert.equal(parseSlackClick({ ...payload, type: "view_submission" }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [...payload.actions, ...payload.actions] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], block_id: "other:1700.100" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], block_id: "moyai_profile:evil" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], block_id: "moyai_profile:1.1:2" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], action_id: "apply_profile_0" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, state: stagedState("moyai_profile:1700.100", "pick_profile", "not a name!") }), undefined)
  assert.equal(parseSlackClick({ ...payload, actions: [{ ...payload.actions[0], action_ts: "now" }] }), undefined)
  assert.equal(parseSlackClick({ ...payload, channel: { id: "evil" } }), undefined)
  assert.equal(parseSlackClick({ ...payload, user: { id: "<script>" } }), undefined)
  assert.equal(parseSlackClick({ ...agent, state: stagedState("moyai_pick:1700.100", "pick_agent", "-bad id") }), undefined)
  assert.equal(parseSlackClick({ ...model, state: stagedState("moyai_pick_model:1700.100", "pick_model", "has <angle>") }), undefined)
  assert.equal(parseSlackClick({ ...model, state: stagedState("moyai_pick_model:1700.100", "pick_model", "x".repeat(513)) }), undefined)
  // A non-Slack response URL is dropped while the click still applies.
  assert.equal(parseSlackClick({ ...payload, response_url: "https://evil.example/x" })?.responseUrl, undefined)
  assert.equal(parseSlackClick({ ...payload, response_url: "http://hooks.slack.com/x" })?.responseUrl, undefined)
})

test("messages posted before Save still apply their one-tap controls", () => {
  function click(block: string, action: Record<string, unknown>, elements?: unknown[]) {
    const block_id = `${block}:1700.100`
    return parseSlackClick({
      type: "block_actions", team: { id: "T1" }, user: { id: "U2" }, channel: { id: "C1" },
      actions: [{ block_id, action_ts: "1701.001", ...action }],
      message: { blocks: [{ type: "actions", block_id, elements }] },
    })
  }

  const profile = click("moyai_profile", { action_id: "apply_profile_0", value: "fast" })
  assert.ok(profile?.kind === "profile" && profile.name === "fast")
  const agent = click("moyai_pick", { action_id: "pick_agent_2", value: "codex" })
  assert.ok(agent?.kind === "agent" && agent.harnessId === "codex")
  const select = { type: "static_select", action_id: "pick_model" }
  const pick = { ...select, selected_option: { value: "test/model" } }
  const model = click("moyai_pick_model", pick, [select])
  assert.ok(model?.kind === "model" && model.modelId === "test/model")
  assert.equal(click("moyai_pick_model", pick, [select, { type: "button", action_id: "save" }]), undefined)
  assert.equal(click("moyai_pick_model", pick), undefined)
  assert.equal(click("moyai_pick", { action_id: "pick_agent_2", value: "bad id" }), undefined)
  assert.equal(click("moyai_profile", { action_id: "pick_agent_2", value: "codex" }), undefined)
})

test("parseSlackSignInClick only accepts signed sign-in button clicks with a Slack response URL", () => {
  const nonce = "123e4567-e89b-12d3-a456-426614174000"
  const payload = {
    type: "block_actions",
    team: { id: "T1" },
    user: { id: "U2" },
    response_url: "https://hooks.slack.com/actions/T1/99/abc",
    actions: [{ type: "button", block_id: `moyai_sign_in:${nonce}`, action_id: "sign_in" }],
  }
  assert.deepEqual(parseSlackSignInClick(payload), {
    teamId: "T1",
    userId: "U2",
    nonce,
    responseUrl: "https://hooks.slack.com/actions/T1/99/abc",
  })
  assert.equal(parseSlackSignInClick({ ...payload, actions: [{ block_id: `moyai_sign_in:${nonce}`, action_id: "other" }] }), undefined)
  assert.equal(parseSlackSignInClick({ ...payload, actions: [{ block_id: "moyai_sign_in:not-a-uuid", action_id: "sign_in" }] }), undefined)
  assert.equal(parseSlackSignInClick({ ...payload, response_url: "https://evil.example/x" }), undefined)
  assert.equal(parseSlackSignInClick({ ...payload, response_url: undefined }), undefined)
})
