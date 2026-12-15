import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const chartDir = fileURLToPath(new URL(".", import.meta.url))
const gatewayUrl = "https://gateway.example.test"

function renderDeployment(sets) {
  return execFileSync(
    "helm",
    ["template", "moyai", chartDir, "--show-only", "templates/deployment.yaml", ...sets.flatMap((s) => ["--set", s])],
    { encoding: "utf8" },
  )
}

describe("Moyai Helm chart gateway env wiring", () => {
  it("forwards SSO users to LITELLM_API_URL in accounts mode and keeps the key for password accounts", () => {
    const accountsWithGatewayAndSecret = renderDeployment([
      "auth.mode=accounts",
      `gateway.apiBase=${gatewayUrl}`,
      "gateway.existingSecret=litellm-gateway-secret",
    ])
    assert.match(accountsWithGatewayAndSecret, /name: LITELLM_API_URL\n\s+value: "https:\/\/gateway\.example\.test"/)
    assert.doesNotMatch(accountsWithGatewayAndSecret, /name: LITELLM_API_BASE\b/)
    assert.match(accountsWithGatewayAndSecret, /name: LITELLM_API_KEY\b/)
    assert.doesNotMatch(accountsWithGatewayAndSecret, /OIDC/)

    const accountsStandalone = renderDeployment(["auth.mode=accounts"])
    assert.doesNotMatch(accountsStandalone, /name: LITELLM_API_URL\b/)
    assert.doesNotMatch(accountsStandalone, /name: LITELLM_API_KEY\b/)

    const proxyWithGatewayAndSecret = renderDeployment([
      "auth.mode=proxy",
      `gateway.apiBase=${gatewayUrl}`,
      "gateway.existingSecret=litellm-gateway-secret",
    ])
    assert.match(proxyWithGatewayAndSecret, /name: LITELLM_API_BASE\n\s+value: "https:\/\/gateway\.example\.test"/)
    assert.match(proxyWithGatewayAndSecret, /name: LITELLM_API_KEY\b/)
    assert.doesNotMatch(proxyWithGatewayAndSecret, /name: LITELLM_API_URL\b/)
  })
})
