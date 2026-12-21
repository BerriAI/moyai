import assert from "node:assert/strict"
import test from "node:test"
import { brandMark, connectorKey } from "../src/components/connectorLogos.js"

test("gateway connector names resolve to bundled brand marks", () => {
  for (const name of ["canva", "datadog", "figma", "github", "granola", "huggingface", "linear", "notion", "pylon", "slack"]) {
    assert.ok(brandMark(name), name)
  }
  assert.equal(brandMark("Hugging Face"), brandMark("huggingface"))
  assert.equal(brandMark("Linear MCP"), brandMark("linear"))
  assert.equal(brandMark("notion_mcp"), brandMark("notion"))
})

test("connectors without a public logo get no brand mark", () => {
  for (const name of ["artifacts", "DeepWiki", "license_trials", "LiteCS", "mcp"]) assert.equal(brandMark(name), undefined, name)
  assert.equal(connectorKey("license_trials"), "licensetrials")
})
