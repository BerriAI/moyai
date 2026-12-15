import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"

describe("OpenSandbox blueprint resources", () => {
  it("uses the same per-blueprint sizes for discovery and allocation without mutating defaults", async t => {
    const config = loadConfig({
      MOYAI_BLUEPRINT_RESOURCES: JSON.stringify({
        "portable-default": { cpu: 4, memory: "32Gi" },
        "fast-sandbox-kvm": { memory: "16Gi" },
      }),
    })
    const server = await createServer({ config })
    t.after(() => server.close())
    const response = await server.app.inject({ method: "GET", url: "/api/blueprints" })
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json().blueprints, server.orchestrator.listBlueprints())

    const defaults = await createServer({ config: loadConfig({}) })
    t.after(() => defaults.close())
    const portable = defaults.orchestrator.getBlueprint("portable-default")
    const kvm = defaults.orchestrator.getBlueprint("fast-sandbox-kvm")
    assert.equal(portable.cpuLimit, "500m")
    assert.equal(portable.memoryLimit, "1Gi")
    assert.equal(kvm.memoryLimit, "4Gi")
    assert.deepEqual(server.orchestrator.getBlueprint(portable.id), {
      ...portable, cpuLimit: "4", memoryLimit: "32Gi",
    })
    assert.deepEqual(server.orchestrator.getBlueprint(kvm.id), {
      ...kvm, cpuLimit: "2", memoryLimit: "16Gi",
    })
  })

  it("accepts a CPU-only override in millicores or decimal cores", () => {
    for (const cpu of ["750m", "1.5"]) {
      const resources = { "portable-default": { cpu } }
      const config = loadConfig({ MOYAI_BLUEPRINT_RESOURCES: JSON.stringify(resources) })
      assert.deepEqual(config.blueprintResources, resources)
    }
  })

  it("rejects invalid sizes and misspelled keys at startup", () => {
    assert.throws(() => loadConfig({ MOYAI_BLUEPRINT_RESOURCES: "{" }), /MOYAI_BLUEPRINT_RESOURCES/)
    for (const resources of [
      { "portable-defalt": { cpu: "4" } },
      { "portable-default": { cpuLimit: "4" } },
      { "portable-default": { cpu: "0m" } },
      { "portable-default": { cpu: "0.0001" } },
      { "portable-default": { cpu: -1 } },
      { "fast-sandbox-kvm": { memory: "0Gi" } },
      { "fast-sandbox-kvm": { memory: "16GB" } },
    ]) {
      assert.throws(() => loadConfig({ MOYAI_BLUEPRINT_RESOURCES: JSON.stringify(resources) }))
    }
  })
})
