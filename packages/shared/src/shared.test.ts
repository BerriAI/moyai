import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  BlueprintSchema,
  DEFAULT_BLUEPRINTS,
  DEFAULT_HARNESSES,
  CreateSessionInputSchema,
  RunnerTurnRequestSchema,
  hasVisibleText,
  joinTextSegments,
  looksLikeAutoRouterModel,
  memoryBytes,
  memoryRequestExceedsLimit,
  preferredHarness,
} from "./index.js"

it("joins text phases with one paragraph break without altering the outer formatting", () => {
  assert.equal(joinTextSegments([]), "")
  assert.equal(joinTextSegments(["\nOnly answer.\n"]), "\nOnly answer.\n")
  assert.equal(joinTextSegments(["\nRunning tests.\r\n", "", "\n", "\n\nRenamed the file.\n"]), "\nRunning tests.\n\nRenamed the file.\n")
})

it("treats zero-width and other format characters as blank text", () => {
  assert.equal(hasVisibleText(""), false)
  assert.equal(hasVisibleText("  \n\t"), false)
  assert.equal(hasVisibleText("​"), false)
  assert.equal(hasVisibleText(" ​‌‍‎‏⁠﻿­ "), false)
  assert.equal(hasVisibleText("ok"), true)
  assert.equal(hasVisibleText("​*bold*​"), true)
})

it("treats a reply made only of blank HTML entities as blank text", () => {
  assert.equal(hasVisibleText("&nbsp;"), false)
  assert.equal(hasVisibleText(" &nbsp;\n&NBSP; &#160;&#xA0;&#8203;&zwj; "), false)
  assert.equal(hasVisibleText("&nb\u200bsp;"), false)
  assert.equal(hasVisibleText("&\u2060#160\ufeff;"), false)
  assert.equal(hasVisibleText("&nbsp;done"), true)
  assert.equal(hasVisibleText("a&nbsp;b"), true)
  assert.equal(hasVisibleText("Use `&nbsp;` for a space"), true)
  assert.equal(hasVisibleText("&amp;"), true)
  assert.equal(hasVisibleText("&#65;"), true)
  assert.equal(hasVisibleText("&#0;"), true)
  assert.equal(hasVisibleText("&#x110000;"), true)
  assert.equal(hasVisibleText("&nbsp"), true)
})

describe("@moyai/shared schemas", () => {
  it("provides certified default harnesses for Claude Code, Codex, Hermes, Antigravity, OpenCode, Pi, GitHub Copilot, and Custom", () => {
    const ids = DEFAULT_HARNESSES.map((h) => h.id)
    assert.deepEqual(ids, ["claude-code", "codex", "hermes", "antigravity", "opencode", "pi", "copilot", "custom"])
    for (const h of DEFAULT_HARNESSES) {
      assert.equal(h.capabilities.acpVersion, "1")
    }
  })

  it("provides portable default and fast-sandbox optional blueprints", () => {
    assert.equal(DEFAULT_BLUEPRINTS[0]?.runtimeProfile, "portable")
    assert.equal(DEFAULT_BLUEPRINTS[1]?.runtimeProfile, "fast-sandbox")
  })

  it("allocates the portable-default sandbox a 500m CPU request, 1 CPU limit and 4Gi memory", () => {
    const portable = DEFAULT_BLUEPRINTS.find((b) => b.id === "portable-default")
    assert.equal(portable?.cpuLimit, "1")
    assert.equal(portable?.cpuRequest, "500m")
    assert.equal(portable?.memoryLimit, "4Gi")
    const kvm = DEFAULT_BLUEPRINTS.find((b) => b.id === "fast-sandbox-kvm")
    assert.equal(kvm?.cpuRequest, undefined)
  })

  it("accepts an optional cpuRequest on blueprints", () => {
    const base = { id: "bp", name: "Blueprint", imageRef: "img:v1" }
    assert.equal(BlueprintSchema.parse(base).cpuRequest, undefined)
    assert.equal(BlueprintSchema.parse({ ...base, cpuRequest: "250m" }).cpuRequest, "250m")
  })

  it("validates session creation defaults", () => {
    const parsed = CreateSessionInputSchema.parse({ title: "Fix auth bug" })
    assert.equal(parsed.harnessId, undefined)
    assert.equal(parsed.blueprintId, "portable-default")
  })

  it("validates runner turn request with attribution", () => {
    const req = RunnerTurnRequestSchema.parse({
      sessionId: "sess-1",
      runId: "run-1",
      writerEpoch: 1,
      prompt: "hello",
      harness: DEFAULT_HARNESSES[0],
      modelId: "claude-sonnet-4",
      gatewayBaseUrl: "http://litellm-gateway.litellm.svc.cluster.local:4000/v1",
      gatewayApiKey: "<API_KEY>",
      attribution: {
        "x-moyai-user-id": "user-1",
        "x-moyai-session-id": "sess-1",
        "x-moyai-run-id": "run-1",
        "x-moyai-harness-id": "claude-code",
      },
    })
    assert.equal(req.writerEpoch, 1)
  })

  it("spots conventional LiteLLM auto-router names and routes them to Claude Code", () => {
    for (const id of ["auto_router/dev", "auto-router", "team-auto-router", "auto_router.prod", "Auto-Router/eu"]) {
      assert.equal(looksLikeAutoRouterModel(id), true, id)
      assert.equal(preferredHarness(id), "claude-code", id)
    }
    for (const id of ["smart-router", "autorouting-gpt", "gpt-6.2-sol", "claude-opus-4-6"]) {
      assert.equal(looksLikeAutoRouterModel(id), false, id)
    }
    assert.equal(preferredHarness("gpt-6.2-sol"), "codex")
    assert.equal(preferredHarness("claude-opus-4-6"), "claude-code")
    assert.equal(preferredHarness("gemini-3-pro"), "antigravity")
    assert.equal(preferredHarness("google/gemini-2.5-flash"), "antigravity")
    assert.equal(preferredHarness("antigravity-default"), "antigravity")
    assert.equal(preferredHarness("auto_router/gemini"), "claude-code")
  })
})

describe("memory quantity comparisons", () => {
  it("compares Kubernetes memory quantities across units and notations", () => {
    assert.equal(memoryRequestExceedsLimit("4Gi", "16Gi"), false)
    assert.equal(memoryRequestExceedsLimit("16Gi", "16Gi"), false)
    assert.equal(memoryRequestExceedsLimit("17Gi", "16Gi"), true)
    assert.equal(memoryRequestExceedsLimit("4096Mi", "4Gi"), false)
    assert.equal(memoryRequestExceedsLimit("4097Mi", "4Gi"), true)
    assert.equal(memoryRequestExceedsLimit("4G", "4Gi"), false)
    assert.equal(memoryRequestExceedsLimit("4.5G", "4Gi"), true)
    assert.equal(memoryRequestExceedsLimit("0.5Gi", "512Mi"), false)
  })

  it("never reports an unparsable quantity as exceeding the limit", () => {
    assert.equal(memoryBytes("4Gi"), 4n * 1024n ** 3n * 1_000_000_000n)
    assert.equal(memoryBytes("bogus"), undefined)
    assert.equal(memoryRequestExceedsLimit("bogus", "4Gi"), false)
    assert.equal(memoryRequestExceedsLimit("32Gi", "bogus"), false)
  })
})
