import assert from "node:assert/strict"
import test from "node:test"
import { profileNamePattern, resolveSessionPreference } from "@moyai/shared"
import { beginProfileApply, draftAwaitingModels, draftPreferenceCatalogStatus, draftSessionOptions, matchingProfile, modelAfterHarnessChange, modelDisplay, modelForHarness, modelsForHarness, resolveDraftChoice, retainEnabledDraftChoice, selectDraftDefaults, selectDraftHarness, sortModels, suggestProfileName, suggestedModels } from "../src/modelSelection.js"

test("only the newest profile application stays current across async harness switches", async () => {
  const requests = new Map<string, symbol>()
  const changes: string[] = []
  const apply = async (switchHarness: Promise<string>) => {
    const { isCurrent, finish } = beginProfileApply(requests, "alex", "session-a")
    const profile = await switchHarness
    if (isCurrent()) changes.push(profile)
    finish()
  }
  let finishOlder!: (profile: string) => void
  const older = apply(new Promise(resolve => { finishOlder = resolve }))
  assert.deepEqual(changes, [])
  await apply(Promise.resolve("newer"))
  finishOlder("older")
  await older
  assert.deepEqual(changes, ["newer"])
})

test("other sessions and accounts do not supersede a pending profile application", () => {
  const requests = new Map<string, symbol>()
  const original = beginProfileApply(requests, "alex", "session-a")
  beginProfileApply(requests, "alex", "session-b").finish()
  beginProfileApply(requests, "alex", null).finish()
  beginProfileApply(requests, "other", "session-a").finish()
  assert.equal(original.isCurrent(), true)
  original.finish()
  assert.equal(original.isCurrent(), false)
  assert.equal(requests.size, 0)
})

test("a draft uses its pick or its chosen harness's model only while the gateway offers it", () => {
  const gpt = "openai/gpt-5.4"
  const models = [{ id: "anthropic/claude-haiku-5-5" }, { id: gpt }]
  assert.deepEqual(resolveDraftChoice(models, { modelId: gpt }), { modelId: gpt })
  assert.deepEqual(resolveDraftChoice(models, { modelId: "gone" }), { modelId: undefined })
  assert.deepEqual(resolveDraftChoice(models, { harnessId: "codex", modelId: "gone" }), { harnessId: "codex", modelId: gpt })
  assert.deepEqual(resolveDraftChoice(models, { harnessId: "hermes" }), { harnessId: "hermes", modelId: undefined })
  assert.deepEqual(resolveDraftChoice(models), { modelId: undefined })
})

test("a web model pick is local to its draft and a fresh draft uses the available Settings default", () => {
  const defaults = { harnessId: "claude-code", modelId: "anthropic/claude-sonnet-5" }
  const preference = { kind: "model", id: "anthropic/claude-opus-5" } as const
  const picked = "anthropic/claude-haiku-5"
  const models = [defaults.modelId, preference.id, picked].map(id => ({ id }))
  const currentModel = (offered: typeof models, draft?: { modelId: string }) => selectDraftDefaults(
    offered, resolveSessionPreference(preference, defaults, () => true, offered) ?? defaults, resolveDraftChoice(offered, draft),
  ).modelId
  assert.equal(currentModel(models, { modelId: picked }), picked)
  assert.equal(currentModel(models), preference.id)
  assert.equal(currentModel(models.filter(model => model.id !== preference.id)), defaults.modelId)
})

test("uses the refreshed catalog default for both the picker and submission after disabling a draft agent", () => {
  const models = [{ id: "anthropic/claude-fable-5" }, { id: "openai/gpt-5.4" }]
  const defaults = { harnessId: "claude-code", modelId: models[0].id }
  const codexChoice = selectDraftHarness(models, "codex")
  const harnesses = [{ id: "claude-code" }]
  assert.equal(retainEnabledDraftChoice([...harnesses, { id: "codex" }], codexChoice), codexChoice)
  const draftChoice = retainEnabledDraftChoice(harnesses, codexChoice)
  const selection = selectDraftDefaults(models, defaults, draftChoice)
  assert.deepEqual(selection, defaults)
  assert.deepEqual(draftSessionOptions(models, selection.modelId, draftChoice, defaults, true, ""), defaults)
  const modelChoice = { modelId: models[1].id }
  assert.equal(retainEnabledDraftChoice(harnesses, modelChoice), modelChoice)
})

test("submits a selected model without a harness when the harness request is unavailable", () => {
  const modelId = "openai/gpt-5.5"
  const models = [{ id: modelId }]
  assert.deepEqual(draftSessionOptions(models, modelId, { modelId }, undefined, true, "Harness request failed"), {
    harnessId: undefined, modelId,
  })
  const defaults = { harnessId: "codex", modelId }
  assert.deepEqual(draftSessionOptions(models, modelId, undefined, defaults, true, ""), defaults)
  assert.deepEqual(draftSessionOptions(models, modelId, { harnessId: "hermes" }, defaults, true, ""), {
    harnessId: "hermes", modelId,
  })
})

test("can omit both selections without fetched defaults but rejects unavailable catalog selections", () => {
  const modelId = "openai/gpt-5.5"
  const defaults = { harnessId: "codex", modelId }
  assert.deepEqual(draftSessionOptions([], "", undefined, undefined, true, ""), { harnessId: undefined, modelId: undefined })
  assert.throws(() => draftSessionOptions([], "", undefined, defaults, true, "Catalog failed"), /Catalog failed/)
  assert.throws(() => draftSessionOptions([], modelId, { modelId }, undefined, true, ""), /Waiting for your LiteLLM models/)
})

test("does not submit the implicit catalog model before server defaults load", () => {
  const selectedModel = "anthropic/claude-fable-5"
  assert.deepEqual(draftSessionOptions([{ id: selectedModel }], selectedModel, undefined, undefined, true, ""), {
    harnessId: undefined, modelId: undefined,
  })
})

test("a saved default prevents implicit submission while the harness catalog is pending or unavailable", () => {
  const modelId = "openai/gpt-5.5"
  const models = [{ id: modelId }]
  const preference = { kind: "harness", id: "codex" } as const
  const options = (choice?: { modelId: string }, defaults?: { harnessId: string; modelId: string }, failed = false) =>
    draftSessionOptions(models, modelId, choice, defaults, true, "",
      draftPreferenceCatalogStatus(preference, choice, defaults, failed))

  assert.throws(() => options(), /default is still loading/)
  assert.throws(() => options(undefined, undefined, true), /Couldn’t load your session default/)
  assert.deepEqual(options({ modelId }, undefined, true), { harnessId: undefined, modelId })
  const defaults = { harnessId: "codex", modelId }
  assert.deepEqual(options(undefined, defaults), defaults)
  assert.equal(draftPreferenceCatalogStatus(null, undefined, undefined, false), undefined)
})

test("a saved profile stays pending after the harness catalog loads", () => {
  const profile = { kind: "profile", id: "review" } as const
  const defaults = { harnessId: "codex", modelId: "openai/gpt-5.5" }
  assert.equal(draftPreferenceCatalogStatus(profile, undefined, defaults, false, true), "loading")
  assert.equal(draftPreferenceCatalogStatus(profile, undefined, defaults, false, false), undefined)
  assert.equal(draftPreferenceCatalogStatus(profile, defaults, defaults, false, true), undefined)
})

test("holds the first prompt while models load instead of rejecting it", () => {
  const defaults = { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" }
  // Before /api/models resolves, submitting the draft would throw and reject
  // the user's first prompt, so the composer must keep the submit path closed.
  assert.throws(() => draftSessionOptions([], defaults.modelId, undefined, defaults, true, ""), /Waiting for your LiteLLM models/)
  assert.equal(draftAwaitingModels(false, true), true)
  // Once the catalog resolves, the gate opens and the same draft submits.
  assert.equal(draftAwaitingModels(false, false), false)
  assert.deepEqual(draftSessionOptions([{ id: defaults.modelId }], defaults.modelId, undefined, defaults, true, ""), defaults)
  // If the catalog fails, loading ends and the existing error handling takes
  // over: the submit attempt surfaces the fetch error and keeps the draft.
  assert.throws(() => draftSessionOptions([], defaults.modelId, undefined, defaults, true, "Gateway unreachable"), /Gateway unreachable/)
  // An open session's composer never waits on the catalog.
  assert.equal(draftAwaitingModels(true, true), false)
})

test("keeps the picked model on a harness switch without a compatible model", () => {
  const modelId = "openai/gpt-5.5"
  const claude = "anthropic/claude-fable-5"
  const models = [{ id: claude }, { id: modelId }]
  for (const harnessId of ["hermes", "custom"]) {
    assert.deepEqual(selectDraftHarness(models, harnessId, { modelId }), { harnessId, modelId })
    assert.deepEqual(selectDraftHarness(models, harnessId), { harnessId })
  }
  assert.deepEqual(selectDraftHarness(models, "claude-code", { modelId }), { harnessId: "claude-code", modelId: claude })
  assert.deepEqual(selectDraftHarness([], "claude-code", { modelId }), { harnessId: "claude-code", modelId })
})

test("prefers the configured pair when the model is available", () => {
  const defaults = { harnessId: "codex", modelId: "openai/gpt-5.4" }
  assert.deepEqual(selectDraftDefaults([{ id: "anthropic/claude-fable-5" }, { id: "openai/gpt-5.4" }], defaults), defaults)
})

test("falls back to an available model for the configured harness", () => {
  const defaults = { harnessId: "codex", modelId: "openai/gpt-5.4" }
  assert.deepEqual(selectDraftDefaults([{ id: "anthropic/claude-fable-5" }, { id: "openai/gpt-5.5" }], defaults), {
    harnessId: "codex", modelId: "openai/gpt-5.5",
  })
})

test("does not invent a model when the catalog is empty or has no match", () => {
  const defaults = { harnessId: "codex", modelId: "openai/gpt-5.4" }
  for (const models of [[], [{ id: "anthropic/claude-fable-5" }]]) {
    assert.deepEqual(selectDraftDefaults(models, defaults), { harnessId: "codex", modelId: "" })
  }
})

test("falls back to the first available model for Hermes and custom harnesses", () => {
  const models = [{ id: "openai/gpt-5.4" }, { id: "anthropic/claude-fable-5" }]
  for (const harnessId of ["hermes", "custom"]) {
    const defaults = { harnessId, modelId: "unavailable" }
    assert.deepEqual(selectDraftDefaults(models, defaults), { harnessId, modelId: models[0].id })
    assert.deepEqual(selectDraftDefaults([], defaults), { harnessId, modelId: "" })
  }
})

test("keeps a model picked before defaults load without pinning the placeholder harness", () => {
  const modelId = "openai/gpt-5.5"
  const models = [{ id: modelId }, { id: "anthropic/claude-fable-5" }]
  assert.deepEqual(selectDraftDefaults(models, { harnessId: "codex", modelId: "openai/gpt-5.4" }, { modelId }), {
    harnessId: "codex", modelId,
  })
  assert.deepEqual(selectDraftDefaults(models, { harnessId: "codex", modelId }, { harnessId: "claude-code" }), {
    harnessId: "claude-code", modelId: "anthropic/claude-fable-5",
  })
})

test("ranks direct first-party Claude models ahead of Bedrock regional variants", () => {
  const models = [
    { id: "bedrock/us.anthropic.claude-fable-5-2", provider: "bedrock" },
    { id: "bedrock/us-gov.anthropic.claude-fable-5-2", provider: "bedrock" },
    { id: "bedrock/global.anthropic.claude-fable-5-2", provider: "bedrock" },
    { id: "bedrock/eu.anthropic.claude-fable-5-2", provider: "bedrock" },
    { id: "anthropic/claude-fable-5-2", provider: "anthropic" },
    { id: "anthropic/claude-fable-5", provider: "anthropic" },
    { id: "anthropic/claude-opus-4-7", provider: "anthropic" },
    { id: "anthropic/claude-sonnet-4-6", provider: "anthropic" },
    { id: "openai/gpt-6.2-sol", provider: "openai" },
    { id: "openai/tts-1-hd-1106", provider: "openai" },
    { id: "openai/whisper-1", provider: "openai" },
  ]
  const sorted = sortModels(models)
  assert.equal(sorted[0]?.id, "anthropic/claude-fable-5")
  assert.equal(modelForHarness(sorted, "claude-code"), "anthropic/claude-fable-5")
  assert.equal(modelForHarness(sorted, "codex"), "openai/gpt-6.2-sol")
  assert.ok(
    sorted.findIndex((m) => m.id === "anthropic/claude-fable-5-2") <
      sorted.findIndex((m) => m.id === "bedrock/us.anthropic.claude-fable-5-2"),
    "direct Anthropic Fable models should rank above Bedrock Fable models",
  )
  assert.ok(
    sorted.findIndex((m) => m.id === "openai/tts-1-hd-1106") >= sorted.length - 2,
    "provider-prefixed non-chat models should sort to the bottom",
  )
})

test("prefers Bedrock Fable 5 over other families when no direct Fable 5 is available", () => {
  const models = [
    { id: "anthropic/claude-opus-4-7", provider: "anthropic" },
    { id: "openai/gpt-6.2-sol", provider: "openai" },
    { id: "bedrock/us.anthropic.claude-fable-5", provider: "bedrock" },
    { id: "bedrock/global.anthropic.claude-fable-5", provider: "bedrock" },
  ]
  const sorted = sortModels(models)
  assert.equal(sorted[0]?.id, "bedrock/global.anthropic.claude-fable-5")
  assert.equal(modelForHarness(sorted, "claude-code"), sorted[0]?.id)
})

test("returns no Claude model if the catalog is empty or has no compatible models", () => {
  assert.equal(modelForHarness(sortModels([]), "claude-code"), undefined)
  assert.equal(modelForHarness(sortModels([{ id: "openai/gpt-6.2-sol" }]), "claude-code"), undefined)
})

test("falls back cleanly to global/us Bedrock models when no direct Anthropic models exist", () => {
  const models = [
    { id: "bedrock/us-gov.anthropic.claude-opus-5", provider: "bedrock" },
    { id: "bedrock/eu.anthropic.claude-opus-5", provider: "bedrock" },
    { id: "bedrock/global.anthropic.claude-opus-5", provider: "bedrock" },
    { id: "bedrock/us.anthropic.claude-opus-5", provider: "bedrock" },
  ]
  const sorted = sortModels(models)
  assert.equal(sorted[0]?.id, "bedrock/global.anthropic.claude-opus-5")
  assert.equal(sorted[1]?.id, "bedrock/us.anthropic.claude-opus-5")
})

test("ranks LiteLLM auto routers above every direct model, by flag or by name", () => {
  const models = [
    { id: "anthropic/claude-fable-5", provider: "anthropic" },
    { id: "smart-router", provider: "openai", isAutoRouter: true },
    { id: "openai/gpt-6.2-sol", provider: "openai" },
    { id: "auto_router/dev", provider: "openai" },
  ]
  const sorted = sortModels(models)
  assert.deepEqual(sorted.slice(0, 2).map((m) => m.id).sort(), ["auto_router/dev", "smart-router"])
  assert.equal(sorted[2]?.id, "anthropic/claude-fable-5")
})

test("uses an auto router for a harness switch only when no family model exists", () => {
  const router = { id: "smart-router", provider: "openai", isAutoRouter: true }
  const withClaude = sortModels([router, { id: "anthropic/claude-fable-5", provider: "anthropic" }])
  assert.equal(modelForHarness(withClaude, "claude-code"), "anthropic/claude-fable-5")
  assert.equal(modelForHarness(withClaude, "codex"), "smart-router")
  assert.equal(modelForHarness([router], "claude-code"), "smart-router")
  assert.equal(modelForHarness([router], "hermes"), undefined)
})

test("prefers direct family models over auto routers with family tokens in their aliases", () => {
  const models = sortModels([
    { id: "auto-router-gpt-5" },
    { id: "claude-smart", isAutoRouter: true },
    { id: "openai/gpt-5.5" },
    { id: "anthropic/claude-sonnet" },
  ])
  assert.equal(modelForHarness(models, "codex"), "openai/gpt-5.5")
  assert.equal(modelForHarness(models, "claude-code"), "anthropic/claude-sonnet")
})

test("model names shorten only well-known IDs and never collide within a provider", () => {
  const names = {
    "anthropic/claude-opus-latest": "Opus Latest", "anthropic/claude-opus-5-6": "Opus 5.6", "anthropic/claude-sonnet-5": "Sonnet 5",
    "anthropic/claude-opus-4-5-20251101": "claude-opus-4-5-20251101", "openai/gpt-astra-latest": "GPT Astra Latest",
    "openai/gpt-6.2-sol": "GPT 6.2 Sol", "openai/gpt-5.3-chat-latest": "gpt-5.3-chat-latest",
    "bedrock/us.anthropic.claude-opus-5": "us.anthropic.claude-opus-5", "openrouter/x/y": "x/y", "test-model": "test-model",
  }
  for (const [id, name] of Object.entries(names)) assert.equal(modelDisplay(id).name, name)
  assert.equal(modelDisplay("bedrock/claude-opus-latest").provider, "bedrock")
  assert.equal(modelDisplay("test-model").provider, "")
})

test("a harness leads with its own model family without dropping the rest", () => {
  const models = ["openai/gpt-6.2-sol", "anthropic/claude-opus-latest", "groq/kimi"].map(id => ({ id }))
  assert.deepEqual(modelsForHarness(models, "claude-code").map(model => model.id),
    ["anthropic/claude-opus-latest", "openai/gpt-6.2-sol", "groq/kimi"])
  assert.deepEqual(modelsForHarness(models, "opencode"), models)
})

test("a matching profile needs no explicit pick, and suggested names are valid and unused", () => {
  const opus = { harnessId: "claude-code", modelId: "anthropic/claude-opus-latest" }
  const profiles = { zed: opus, opus }
  assert.equal(matchingProfile(profiles, opus), "opus")
  assert.equal(matchingProfile(profiles, opus, ["zed"]), "zed")
  assert.equal(matchingProfile(profiles, opus, ["unrelated", "zed"]), "zed")
  assert.equal(matchingProfile(profiles, { ...opus, harnessId: "codex" }, ["zed"]), undefined)
  assert.equal(matchingProfile(undefined, opus), undefined)
  assert.equal(suggestProfileName({}, opus), "claude-code-opus")
  assert.equal(suggestProfileName({ "claude-code-opus": opus }, opus), "claude-code-opus-2")
  assert.match(suggestProfileName({}, { harnessId: "claude-code", modelId: "bedrock/us.anthropic.claude-opus-5" }), profileNamePattern)
})

test("suggested models lead with the harness's own latest aliases and skip routers and non-chat models", () => {
  const models = sortModels([
    "openai/text-embedding-3-small", "openai/gpt-5.4", "openai/gpt-sol-latest", "openai/gpt-astra-latest", "anthropic/claude-fable-5",
    "anthropic/claude-opus-latest", "anthropic/claude-sonnet-latest", "bedrock/claude-opus-latest",
  ].map(id => ({ id })).concat({ id: "org-router", isAutoRouter: true } as { id: string }))
  const ids = (harness: string) => suggestedModels(models, harness).map(model => model.id)
  assert.deepEqual(ids("claude-code"),
    ["anthropic/claude-opus-latest", "anthropic/claude-sonnet-latest", "bedrock/claude-opus-latest", "anthropic/claude-fable-5"])
  assert.deepEqual(ids("codex"), ["openai/gpt-sol-latest", "openai/gpt-astra-latest", "openai/gpt-5.4"])
  assert.equal(ids("opencode").length, 4)
})

test("changing harness keeps a model that suits it and otherwise picks one that does", () => {
  const models = ["anthropic/claude-fable-5", "anthropic/claude-opus-latest", "openai/gpt-5.4", "gemini-4-neon"].map(id => ({ id }))
  assert.equal(modelAfterHarnessChange(models, "antigravity", "openai/gpt-5.4"), "gemini-4-neon")
  assert.equal(modelAfterHarnessChange(models, "opencode", ""), "anthropic/claude-opus-latest")
  assert.equal(modelAfterHarnessChange(models, "claude-code", "anthropic/claude-opus-latest"), "anthropic/claude-opus-latest")
  assert.equal(modelAfterHarnessChange(models, "codex", "anthropic/claude-fable-5"), "openai/gpt-5.4")
  assert.equal(modelAfterHarnessChange(models, "opencode", "openai/gpt-5.4"), "openai/gpt-5.4")
})

test("automatic and suggested models skip image, audio and realtime models", () => {
  const claude = "anthropic/claude-fable-5"
  const nonChat = ["openai/gpt-image-1", "openai/gpt-4o-audio-preview", "openai/gpt-4o-realtime-preview"]
  const catalog = (...ids: string[]) => sortModels([...nonChat, claude, ...ids].map(id => ({ id })))
  assert.equal(modelAfterHarnessChange(catalog("auto_router/dev"), "codex", claude), "auto_router/dev")
  assert.equal(modelAfterHarnessChange(catalog("openai/o3"), "codex", claude), "openai/o3")
  assert.equal(modelAfterHarnessChange(catalog(), "codex", claude), claude)
  assert.equal(modelAfterHarnessChange(catalog("openai/o3"), "codex", "openai/gpt-image-1"), "openai/o3")
  assert.equal(modelAfterHarnessChange(catalog(), "opencode", "openai/gpt-image-1"), claude)
  const fineTuned = "openai/ft:gpt-5.4:org::abc"
  assert.equal(modelAfterHarnessChange(catalog("openai/gpt-5.4", fineTuned), "opencode", fineTuned), fineTuned)
  assert.deepEqual(suggestedModels(catalog("openai/o3"), "codex").map(({ id }) => id), ["openai/o3"])
})


test("mixed local model choices only offer models for the selected harness", () => {
  const native = { id: "native-default", harnessIds: ["claude-code"] }
  const gateway = { id: "openai/gpt-5.4", harnessIds: ["codex"] }
  const mixed = [native, gateway]
  assert.deepEqual(modelsForHarness(mixed, "claude-code"), [native])
  assert.deepEqual(modelsForHarness(mixed, "codex"), [gateway])
  assert.deepEqual(modelsForHarness(mixed, "hermes"), [])
  assert.deepEqual(suggestedModels(mixed, "claude-code"), [native])
  assert.equal(modelForHarness(mixed, "claude-code"), native.id)
  assert.equal(modelAfterHarnessChange(mixed, "claude-code", gateway.id), native.id)
  assert.equal(modelAfterHarnessChange(mixed, "codex", native.id), gateway.id)
  assert.equal(modelAfterHarnessChange(mixed, "hermes", native.id), "")
  assert.deepEqual(resolveDraftChoice(mixed, { harnessId: "codex", modelId: native.id }), { harnessId: "codex", modelId: gateway.id })
  assert.deepEqual(selectDraftDefaults(mixed, { harnessId: "codex", modelId: gateway.id }, { harnessId: "claude-code", modelId: gateway.id }),
    { harnessId: "claude-code", modelId: native.id })
  assert.throws(() => draftSessionOptions(mixed, native.id, { harnessId: "codex", modelId: native.id },
    { harnessId: "codex", modelId: gateway.id }, true, ""), /available model/)
  assert.deepEqual(modelDisplay(native.id), { name: "Agent’s configured model", provider: "" })
})
