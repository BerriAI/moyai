import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const chartDir = fileURLToPath(new URL(".", import.meta.url))
const idpIssuer = "https://idp.example.test"
const gatewayUrl = "https://gateway.example.test"
const clientId = "moyai-web-client"

function renderDeployment(sets) {
  return execFileSync(
    "helm",
    ["template", "moyai", chartDir, "--show-only", "templates/deployment.yaml", ...sets.flatMap((s) => ["--set", s])],
    { encoding: "utf8" },
  )
}

describe("Moyai Helm chart image wiring", () => {
  it("selects the server command and passes the same image to OpenSandbox by default", () => {
    const defaults = renderDeployment([])
    const image = defaults.match(/image: "(ghcr\.io\/berriai\/moyai:[^"]+)"/)?.[1]
    assert.ok(image)
    assert.match(defaults, /command: \["node", "\/app\/packages\/server\/dist\/index\.js"\]/)
    assert.equal(defaults.match(/name: MOYAI_SANDBOX_IMAGE\n\s+value: "([^"]+)"/)?.[1], image)

    const custom = renderDeployment(["image.repository=registry.example.test/moyai", "image.tag=canary"])
    assert.match(custom, /image: "registry\.example\.test\/moyai:canary"/)
    assert.match(custom, /name: MOYAI_SANDBOX_IMAGE\n\s+value: "registry\.example\.test\/moyai:canary"/)
  })

  it("preserves explicit sandbox image overrides", () => {
    const custom = renderDeployment(["opensandbox.sandboxImage=registry.example.test/custom-sandbox:canary"])
    assert.match(custom, /image: "ghcr\.io\/berriai\/moyai:/)
    assert.match(custom, /name: MOYAI_SANDBOX_IMAGE\n\s+value: "registry\.example\.test\/custom-sandbox:canary"/)
  })

  it("uses a numeric image tag for both roles", () => {
    const numericTag = renderDeployment(["image.tag=42"])
    assert.match(numericTag, /image: "ghcr\.io\/berriai\/moyai:42"/)
    assert.match(numericTag, /name: MOYAI_SANDBOX_IMAGE\n\s+value: "ghcr\.io\/berriai\/moyai:42"/)
  })
})

describe("Moyai Helm chart gateway env wiring", () => {
  it("renders LITELLM_API_URL (not LITELLM_API_BASE or LITELLM_API_KEY) when auth.mode=oidc and gateway.existingSecret are both set", () => {
    const oidcWithGatewayAndSecret = renderDeployment([
      "auth.mode=oidc",
      `auth.oidcIssuer=${idpIssuer}`,
      `auth.oidcClientId=${clientId}`,
      `gateway.apiBase=${gatewayUrl}`,
      "gateway.existingSecret=litellm-gateway-secret",
    ])
    assert.match(oidcWithGatewayAndSecret, /name: LITELLM_API_URL\n\s+value: "https:\/\/gateway\.example\.test"/)
    assert.doesNotMatch(oidcWithGatewayAndSecret, /name: LITELLM_API_BASE\b/)
    assert.doesNotMatch(oidcWithGatewayAndSecret, /name: LITELLM_API_KEY\b/)

    const oidcStandaloneWithSecret = renderDeployment([
      "auth.mode=oidc",
      `auth.oidcIssuer=${idpIssuer}`,
      `auth.oidcClientId=${clientId}`,
      "gateway.existingSecret=litellm-gateway-secret",
    ])
    assert.doesNotMatch(oidcStandaloneWithSecret, /name: LITELLM_API_URL\b/)
    assert.match(oidcStandaloneWithSecret, /name: LITELLM_API_KEY\b/)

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
