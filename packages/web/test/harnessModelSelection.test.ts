// Characterization tests: what the web app offers and sends for each harness id today.
// Harness-specific rules are about to move into per-harness registry entries (#2114), so every
// expectation below is written out per harness id instead of per code path.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { DEFAULT_HARNESSES, NATIVE_DEFAULT_MODEL } from "@moyai/shared"
import React, { act } from "react"
import { createServer } from "./viteServer"
import {
  draftSessionOptions, modelAfterHarnessChange, modelForHarness, modelsForHarness, resolveDraftChoice, selectDraftDefaults,
  selectDraftHarness, sortModels, suggestProfileName, suggestedModels,
} from "../src/modelSelection.js"
import { api } from "../src/v2-api"

const FABLE = "anthropic/claude-fable-5"
const OPUS = "anthropic/claude-opus-latest"
const SONNET = "anthropic/claude-sonnet-latest"
const SOL = "openai/gpt-sol-latest"
const GPT = "openai/gpt-5.4"
const GEMINI = "gemini/gemini-3-pro"
const KIMI = "groq/kimi"
const ROUTER = "auto_router/dev"
const IMAGE = "openai/gpt-image-1"
const EMBEDDING = "openai/text-embedding-3-small"
const GONE = "gone/model"

// One hosted catalog (no per-harness scoping) in the order the server hands it to the pickers.
const catalog = sortModels([FABLE, OPUS, SONNET, SOL, GPT, GEMINI, KIMI, ROUTER, IMAGE, EMBEDDING].map(id => ({ id })))
const CATALOG_ORDER = [ROUTER, FABLE, OPUS, SOL, SONNET, GPT, KIMI, GEMINI, EMBEDDING, IMAGE]
const noFamilyCatalog = [{ id: KIMI }, { id: "mistral/large" }]
const routerOnly = [{ id: "team-router", isAutoRouter: true }]

interface Expected {
  /** The model the harness brings with it, when it has one. */
  own: string | undefined
  /** The harness's own model when the catalog holds only an auto router. */
  ownFromRouter: string | undefined
  suggested: string[]
  listOrder: string[]
  /** Current model -> model after picking this harness in Settings, profiles and automations. */
  afterChange: Record<string, string>
  /** Previous draft model -> model after picking this harness in the composer or on the board. */
  draftSwitch: Record<string, string | undefined>
  /** The model a draft starts on when the saved default's model is no longer offered. */
  defaultFallback: string
}

// Hermes, OpenCode, Pi, Copilot, custom and unknown ids run any model and bring none of their own.
const ANY_MODEL: Expected = {
  own: undefined,
  ownFromRouter: undefined,
  suggested: [OPUS, SOL, SONNET, FABLE],
  listOrder: CATALOG_ORDER,
  afterChange: { [OPUS]: OPUS, [GPT]: GPT, [GEMINI]: GEMINI, [KIMI]: KIMI, [ROUTER]: ROUTER, [IMAGE]: OPUS, [GONE]: OPUS, "": OPUS },
  draftSwitch: { [OPUS]: OPUS, [GPT]: GPT, [GEMINI]: GEMINI, [GONE]: GONE },
  defaultFallback: ROUTER,
}

const UNREGISTERED = "my-registered-harness"
const EXPECTED: Record<string, Expected> = {
  "claude-code": {
    own: FABLE,
    ownFromRouter: "team-router",
    suggested: [OPUS, SONNET, FABLE],
    listOrder: [ROUTER, FABLE, OPUS, SONNET, SOL, GPT, KIMI, GEMINI, EMBEDDING, IMAGE],
    afterChange: { [OPUS]: OPUS, [GPT]: FABLE, [GEMINI]: FABLE, [KIMI]: FABLE, [ROUTER]: ROUTER, [IMAGE]: FABLE, [GONE]: FABLE, "": FABLE },
    draftSwitch: { [OPUS]: FABLE, [GPT]: FABLE, [GEMINI]: FABLE, [GONE]: FABLE },
    defaultFallback: FABLE,
  },
  codex: {
    own: SOL,
    ownFromRouter: "team-router",
    suggested: [SOL, GPT, KIMI],
    listOrder: [SOL, GPT, KIMI, EMBEDDING, IMAGE, ROUTER, FABLE, OPUS, SONNET, GEMINI],
    afterChange: { [OPUS]: SOL, [GPT]: GPT, [GEMINI]: SOL, [KIMI]: KIMI, [ROUTER]: SOL, [IMAGE]: SOL, [GONE]: SOL, "": SOL },
    draftSwitch: { [OPUS]: SOL, [GPT]: SOL, [GEMINI]: SOL, [GONE]: SOL },
    defaultFallback: SOL,
  },
  antigravity: {
    own: undefined,
    ownFromRouter: undefined,
    suggested: [GEMINI],
    listOrder: [GEMINI, ROUTER, FABLE, OPUS, SOL, SONNET, GPT, KIMI, EMBEDDING, IMAGE],
    afterChange: { [OPUS]: GEMINI, [GPT]: GEMINI, [GEMINI]: GEMINI, [KIMI]: GEMINI, [ROUTER]: GEMINI, [IMAGE]: GEMINI, [GONE]: GEMINI, "": GEMINI },
    draftSwitch: { [OPUS]: OPUS, [GPT]: GPT, [GEMINI]: GEMINI, [GONE]: GONE },
    defaultFallback: ROUTER,
  },
  hermes: ANY_MODEL,
  opencode: ANY_MODEL,
  pi: ANY_MODEL,
  copilot: ANY_MODEL,
  custom: ANY_MODEL,
  [UNREGISTERED]: ANY_MODEL,
}
const HARNESS_IDS = Object.keys(EXPECTED)

test("every built-in harness id has pinned model-selection expectations", () => {
  assert.deepEqual(DEFAULT_HARNESSES.map(harness => harness.id).sort(), HARNESS_IDS.filter(id => id !== UNREGISTERED).sort())
  assert.deepEqual(catalog.map(model => model.id), CATALOG_ORDER)
})

test("only Claude Code and Codex bring a model of their own, and only they fall back to an auto router", () => {
  for (const id of HARNESS_IDS) {
    assert.equal(modelForHarness(catalog, id), EXPECTED[id].own, id)
    assert.equal(modelForHarness(routerOnly, id), EXPECTED[id].ownFromRouter, `${id} with only an auto router`)
    assert.equal(modelForHarness(noFamilyCatalog, id), undefined, `${id} without a family model`)
    assert.equal(modelForHarness([], id), undefined, `${id} with an empty catalog`)
  }
})

test("each harness suggests its own family first and never a router or non-chat model", () => {
  for (const id of HARNESS_IDS) {
    assert.deepEqual(suggestedModels(catalog, id).map(model => model.id), EXPECTED[id].suggested, id)
    assert.deepEqual(suggestedModels([], id), [], `${id} with an empty catalog`)
  }
})

test("each harness lists every offered model, with its own family leading for Claude Code, Codex and Antigravity", () => {
  for (const id of HARNESS_IDS) {
    const listed = modelsForHarness(catalog, id).map(model => model.id)
    assert.deepEqual(listed, EXPECTED[id].listOrder, id)
    assert.deepEqual([...listed].sort(), [...CATALOG_ORDER].sort(), `${id} hides no model`)
  }
})

test("picking a harness in Settings keeps a model that suits it and otherwise moves to the harness's pick", () => {
  for (const id of HARNESS_IDS) {
    for (const [current, next] of Object.entries(EXPECTED[id].afterChange)) {
      assert.equal(modelAfterHarnessChange(catalog, id, current), next, `${id} from ${current || "no model"}`)
    }
    // Nothing suits the harness: the first chat model offered, and the current one when nothing is offered at all.
    assert.equal(modelAfterHarnessChange(noFamilyCatalog, id, GONE), KIMI, `${id} without a family model`)
    assert.equal(modelAfterHarnessChange([], id, GONE), GONE, `${id} with an empty catalog`)
  }
})

test("picking a harness on a draft takes the harness's own model, else keeps the previous one", () => {
  for (const id of HARNESS_IDS) {
    for (const [previous, modelId] of Object.entries(EXPECTED[id].draftSwitch)) {
      assert.deepEqual(selectDraftHarness(catalog, id, { harnessId: "previous", modelId: previous }), { harnessId: id, modelId },
        `${id} from ${previous}`)
    }
    const own = EXPECTED[id].own
    assert.deepEqual(selectDraftHarness(catalog, id), own ? { harnessId: id, modelId: own } : { harnessId: id }, `${id} with no previous model`)
    assert.deepEqual(selectDraftHarness([], id), { harnessId: id }, `${id} with an empty catalog`)
  }
})

test("a draft keeps an offered default model on any harness and otherwise falls back per harness", () => {
  for (const id of HARNESS_IDS) {
    const { defaultFallback, own } = EXPECTED[id]
    assert.deepEqual(selectDraftDefaults(catalog, { harnessId: id, modelId: KIMI }), { harnessId: id, modelId: KIMI }, `${id} keeps its default`)
    assert.deepEqual(selectDraftDefaults(catalog, { harnessId: id, modelId: GONE }), { harnessId: id, modelId: defaultFallback }, `${id} default gone`)
    // A harness picked over the default does not inherit the default harness's model.
    assert.deepEqual(selectDraftDefaults(catalog, { harnessId: "other", modelId: KIMI }, { harnessId: id }),
      { harnessId: id, modelId: defaultFallback }, `${id} picked over the default`)
    assert.deepEqual(selectDraftDefaults([], { harnessId: id, modelId: GONE }), { harnessId: id, modelId: "" }, `${id} with an empty catalog`)
    assert.deepEqual(resolveDraftChoice(catalog, { harnessId: id, modelId: KIMI }), { harnessId: id, modelId: KIMI }, `${id} keeps a draft pick`)
    assert.deepEqual(resolveDraftChoice(catalog, { harnessId: id, modelId: GONE }), { harnessId: id, modelId: own }, `${id} draft pick gone`)
  }
})

test("a catalog scoped per harness offers each harness only its models, and the agent's configured model wins", () => {
  for (const id of HARNESS_IDS) {
    const native = { id: NATIVE_DEFAULT_MODEL, harnessIds: [id] }
    const elsewhere = { id: OPUS, harnessIds: ["elsewhere"] }
    const shared = { id: GPT }
    const scoped = [elsewhere, shared, native]
    assert.deepEqual(modelsForHarness(scoped, id).map(model => model.id).sort(), [GPT, NATIVE_DEFAULT_MODEL].sort(), id)
    assert.equal(modelForHarness(scoped, id), NATIVE_DEFAULT_MODEL, id)
    assert.deepEqual(suggestedModels(scoped, id), [native], id)
    assert.deepEqual(selectDraftHarness(scoped, id, { modelId: GPT }), { harnessId: id, modelId: NATIVE_DEFAULT_MODEL }, id)
    assert.deepEqual(resolveDraftChoice(scoped, { harnessId: id, modelId: OPUS }), { harnessId: id, modelId: NATIVE_DEFAULT_MODEL }, id)
    // A model scoped to another harness is never kept, and nothing is invented when the harness is offered none.
    assert.equal(modelAfterHarnessChange([elsewhere], id, OPUS), "", id)
    assert.deepEqual(selectDraftHarness([elsewhere], id, { modelId: OPUS }), { harnessId: id }, id)
    assert.deepEqual(selectDraftDefaults([elsewhere], { harnessId: id, modelId: OPUS }), { harnessId: id, modelId: "" }, id)
  }
})

test("a new session submits the harness and model the draft shows, and rejects a model the harness is not offered", () => {
  const defaults = { harnessId: "claude-code", modelId: FABLE }
  for (const id of HARNESS_IDS) {
    const choice = resolveDraftChoice(catalog, selectDraftHarness(catalog, id, { modelId: GPT }))
    const shown = selectDraftDefaults(catalog, defaults, choice)
    assert.deepEqual(draftSessionOptions(catalog, shown.modelId, choice, defaults, true, ""), shown, id)
    assert.equal(shown.modelId, EXPECTED[id].own ?? GPT, id)

    const scoped = [{ id: GPT, harnessIds: ["elsewhere"] }, { id: OPUS }]
    assert.throws(() => draftSessionOptions(scoped, GPT, { harnessId: id, modelId: GPT }, defaults, true, ""),
      /Select an available model\./, id)
    assert.throws(() => draftSessionOptions([], GPT, { harnessId: id, modelId: GPT }, defaults, true, ""),
      /Waiting for your LiteLLM models\./, id)
    assert.throws(() => draftSessionOptions([], GPT, { harnessId: id, modelId: GPT }, defaults, true, "Gateway unreachable"),
      /Gateway unreachable/, id)
  }
})

test("a suggested profile name starts with the harness id", () => {
  for (const id of HARNESS_IDS) {
    const expected = id === UNREGISTERED ? "my-registered-harness" : `${id}-opus`
    assert.equal(suggestProfileName({}, { harnessId: id, modelId: OPUS }), expected, id)
  }
})

type Sent = [path: string, method: string | undefined, body: unknown]
function recordRequests(t: test.TestContext, reply: (path: string) => unknown = () => ({})) {
  const fetch = t.mock.method(globalThis, "fetch", async (path: string, _init?: RequestInit) => Response.json(reply(path)))
  return (): Sent[] => fetch.mock.calls.map(call => {
    const [path, init] = call.arguments
    return [String(path), init?.method, init?.body === undefined ? undefined : JSON.parse(String(init.body))]
  })
}

test("switching harness posts the harness, model and fallback model in place, for every harness id", async t => {
  const sent = recordRequests(t)
  for (const id of HARNESS_IDS) {
    await api.switchHarness("session a/1", id, OPUS)
    await api.switchHarness("session a/1", id, undefined, FABLE)
    await api.switchHarness("session a/1", id)
  }
  const path = "/api/sessions/session%20a%2F1/switch-harness"
  assert.deepEqual(sent(), HARNESS_IDS.flatMap((harnessId): Sent[] => [
    [path, "POST", { harnessId, modelId: OPUS, inPlace: true }],
    [path, "POST", { harnessId, fallbackModelId: FABLE, inPlace: true }],
    [path, "POST", { harnessId, inPlace: true }],
  ]))
})

test("a rejected harness switch surfaces the server's message and status", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Harness disabled" }, { status: 409 }))
  await assert.rejects(api.switchHarness("session", "codex", SOL), { message: "Harness disabled", status: 409 })
})

test("changing effort patches the session, and clearing it sends an explicit null", async t => {
  const sent = recordRequests(t)
  await api.setSessionEffort("session a/1", "xhigh")
  await api.setSessionEffort("session a/1", null)
  const path = "/api/sessions/session%20a%2F1"
  assert.deepEqual(sent(), [
    [path, "PATCH", { reasoningEffort: "xhigh" }],
    [path, "PATCH", { reasoningEffort: null }],
  ])
})

test("effort levels are requested by model id alone", async t => {
  const sent = recordRequests(t, () => ({ efforts: ["low", "high"] }))
  assert.deepEqual(await api.modelEfforts("bedrock/us.anthropic.claude-opus-5:1 & co"), { efforts: ["low", "high"] })
  assert.deepEqual(sent(), [["/api/models/efforts?model=bedrock%2Fus.anthropic.claude-opus-5%3A1+%26+co", undefined, undefined]])
})

test("a message carries a newly picked model and effort only when they are set", async t => {
  const sent = recordRequests(t)
  await api.sendMessage("session a/1", "hello", SOL, undefined, undefined, "op-1", "high")
  await api.sendMessage("session a/1", "hello", SOL, undefined, undefined, "op-2")
  await api.sendMessage("session a/1", "hello", undefined, undefined, undefined, "op-3")
  const path = "/api/sessions/session%20a%2F1/messages"
  assert.deepEqual(sent(), [
    [path, "POST", { content: "hello", modelId: SOL, reasoningEffort: "high", operationKey: "op-1" }],
    [path, "POST", { content: "hello", modelId: SOL, operationKey: "op-2" }],
    [path, "POST", { content: "hello", operationKey: "op-3" }],
  ])
})

test("a new session is created with the picked harness, model and effort as given", async t => {
  const sent = recordRequests(t)
  for (const harnessId of HARNESS_IDS) {
    await api.createSession({ prompt: "hello", harnessId, modelId: OPUS, reasoningEffort: "max", operationKey: "op" })
  }
  await api.createSession({ prompt: "hello", operationKey: "op" })
  assert.deepEqual(sent(), [
    ...HARNESS_IDS.map((harnessId): Sent => ["/api/sessions", "POST", { prompt: "hello", harnessId, modelId: OPUS, reasoningEffort: "max", operationKey: "op" }]),
    ["/api/sessions", "POST", { prompt: "hello", operationKey: "op" }],
  ])
})

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

test("the setup picker offers each harness its model list and the selected model's effort levels", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  const globals = { window, document: window.document, Event: window.Event, CustomEvent: window.CustomEvent,
    Element: window.Element, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
    Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: window.clearTimeout.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const requested: string[] = []
  t.mock.method(globalThis, "fetch", async (path: string) => {
    requested.push(path)
    return Response.json({ efforts: ["low", "medium", "xhigh", "max"] })
  })
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
  cleanup.push(() => server.close())
  const { SetupPicker } = await server.ssrLoadModule("/components/SetupPicker.tsx") as typeof import("../src/components/SetupPicker")
  const { createRoot } = await import("react-dom/client")
  const harnesses = [...DEFAULT_HARNESSES, { ...DEFAULT_HARNESSES[0], id: UNREGISTERED, slug: UNREGISTERED, name: "Registered" }]
  const models = catalog.map(model => ({ ...model, provider: model.id.split("/")[0] }))

  for (const harness of harnesses) {
    const container = document.querySelector("#root")!
    const root = createRoot(container)
    const changes: unknown[] = []
    await act(async () => root.render(React.createElement(SetupPicker, {
      harnesses, models, preferredProfiles: [], harnessId: harness.id, modelId: KIMI, effort: "xhigh",
      disabled: false, busy: false, profilesDisabled: false, harnessDisabled: false, modelDisabled: false,
      onApplyProfile: async () => {}, onSaveFailed: () => {},
      onChangeHarness: id => changes.push(["harness", id]), onChangeModel: id => changes.push(["model", id]),
      onChangeEffort: async effort => { changes.push(["effort", effort]) },
    })))
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="Session setup"]')!
    assert.equal(trigger.getAttribute("aria-label"), `Session setup, ${harness.name} + kimi, Extra high effort`, harness.id)
    await act(async () => trigger.click())
    const menu = document.querySelector('[aria-label="Session setup"][role=dialog]')!
    assert.deepEqual([...menu.querySelectorAll("[role=option]")].map(option => option.getAttribute("title")), EXPECTED[harness.id].listOrder, harness.id)
    const radios = [...menu.querySelectorAll<HTMLButtonElement>("[role=radio]")]
    assert.deepEqual(radios.map(radio => radio.textContent), ["Default", "Low", "Medium", "Extra high", "Max"], harness.id)
    assert.equal(radios.find(radio => radio.getAttribute("aria-checked") === "true")?.textContent, "Extra high", harness.id)
    assert.deepEqual([...menu.querySelectorAll('[aria-label="Harness"] button')].map(button => button.textContent), harnesses.map(entry => entry.name))

    // Each control reports only its own change: the picker never pairs a harness with a model itself.
    const other = harnesses.find(entry => entry.id !== harness.id)!
    await act(async () => [...menu.querySelectorAll<HTMLButtonElement>('[aria-label="Harness"] button')].find(button => button.textContent === other.name)!.click())
    await act(async () => menu.querySelector<HTMLButtonElement>(`[role=option][title="${OPUS}"]`)!.click())
    await act(async () => radios[0].click())
    assert.deepEqual(changes, [["harness", other.id], ["model", OPUS], ["effort", null]], harness.id)
    await act(async () => {
      root.unmount()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
  assert.deepEqual([...new Set(requested)], [`/api/models/efforts?model=${encodeURIComponent(KIMI)}`])
})
