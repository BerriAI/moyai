import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { createModelPreferenceSaver } from "../src/modelPreference.js"
import type { ModelPreference } from "../src/v2-api.js"
import {
  draftAwaitingModels, draftSessionOptions, modelForHarness, resolveDraftChoice,
  retainEnabledDraftChoice, selectDraftDefaults, selectDraftHarness, sortModels,
} from "../src/modelSelection.js"

test("uses an available personal model for both the new session picker and the submitted first prompt", () => {
  const defaults = { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" }
  const preferred = "anthropic/claude-fable-5-2"
  const models = [{ id: defaults.modelId }, { id: preferred }, { id: "openai/gpt-5.5" }]
  const draft = (catalog: typeof models, override?: Partial<typeof defaults>) => {
    const choice = resolveDraftChoice(catalog, preferred, override)
    const selected = selectDraftDefaults(catalog, defaults, choice)
    assert.deepEqual(draftSessionOptions(catalog, selected.modelId, choice, defaults, true, ""), selected)
    return selected
  }
  assert.deepEqual(draft(models), { ...defaults, modelId: preferred })
  assert.deepEqual(draft(models.filter(model => model.id !== preferred)), defaults)
  const switched = selectDraftHarness(models, "codex")
  assert.deepEqual(draft(models, switched), switched)
})

test("start every pick immediately and replay only the newest unsaved version for this account", async t => {
  const { JSDOM } = createRequire(import.meta.url)("jsdom")
  const { window } = new JSDOM("", { url: "https://moyai.example.test" })
  Object.defineProperty(globalThis, "window", { configurable: true, value: window })
  const cleanup: (() => void)[] = []
  t.after(() => {
    for (const unsubscribe of cleanup) unsubscribe()
    window.close()
    Reflect.deleteProperty(globalThis, "window")
  })
  t.mock.method(Date, "now", () => 100)
  const writes: ModelPreference[] = []
  let errors = 0
  let rejectFirst!: () => void
  const first = new Promise<void>((_, reject) => { rejectFirst = () => reject(new Error("offline")) })
  const open = (accountId: string, version: number) => {
    const picks: string[] = []
    const saver = createModelPreferenceSaver(accountId, version, async (owner, choice) => {
      assert.equal(owner, "ada")
      writes.push(choice)
      if (choice.modelId === "first") await first
      if (choice.modelId === "last" && writes.length === 2) throw new Error("offline")
      return choice
    }, id => picks.push(id), () => { errors++ })
    cleanup.push(saver.subscribe())
    return { picks, pick: saver.pick }
  }
  const tab = open("ada", 0)
  const other = open("ada", 0)
  const pending = tab.pick("first")
  await tab.pick("last")
  assert.deepEqual(writes, [{ modelId: "first", version: 100 }, { modelId: "last", version: 101 }])
  rejectFirst()
  await pending
  assert.equal(errors, 1)
  assert.deepEqual(open("grace", 0).picks, [])
  assert.deepEqual(open("ada", 100).picks, ["last"])
  assert.deepEqual(open("ada", 101).picks, [])
  assert.deepEqual(open("ada", 102).picks, [])
  assert.equal(writes.length, 3)
  assert.deepEqual(writes[2], writes[1])
  await other.pick("another tab")
  assert.deepEqual(writes.at(-1), { modelId: "another tab", version: 102 })
  window.dispatchEvent(new window.StorageEvent("storage", { key: window.localStorage.key(0) }))
  assert.equal(writes.length, 4)
  assert.deepEqual(tab.picks, ["first", "last", "another tab"])
})

test("send a pick again above a version Slack or a faster clock saved first, but never a replayed pick", async t => {
  const { JSDOM } = createRequire(import.meta.url)("jsdom")
  const { window } = new JSDOM("", { url: "https://moyai.example.test" })
  Object.defineProperty(globalThis, "window", { configurable: true, value: window })
  t.after(() => {
    window.close()
    Reflect.deleteProperty(globalThis, "window")
  })
  t.mock.method(Date, "now", () => 100)
  const writes: ModelPreference[] = []
  let stored = 500
  const open = () => createModelPreferenceSaver("ada", 0, async (_, choice) => {
    writes.push(choice)
    return { version: Math.max(stored, choice.version) }
  }, () => {}, assert.fail)
  await open().pick("mine")
  assert.deepEqual(writes, [{ modelId: "mine", version: 100 }, { modelId: "mine", version: 501 }])
  // The next visit replays the cached pick once. A pick saved elsewhere since then keeps its place.
  stored = 900
  open().subscribe()()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes.slice(2), [{ modelId: "mine", version: 501 }])
})

test("without browser storage, still send selections newer than the account version", async () => {
  const writes: ModelPreference[] = []
  const version = Date.now() + 10_000
  const saver = createModelPreferenceSaver("ada", version, async (_, choice) => (writes.push(choice), choice), () => {}, assert.fail)
  await saver.pick("new")
  assert.deepEqual(writes, [{ modelId: "new", version: version + 1 }])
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
