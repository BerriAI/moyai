import assert from "node:assert/strict"
import { test } from "node:test"
import { SandboxApiException, type Sandbox } from "@alibaba-group/opensandbox"
import { syncVault } from "./credential-vault.js"

type Binding = { name: string; match: { hosts: string[]; paths: string[] } }
type Vault = { revision: number; credentials: { name: string }[]; bindings: Binding[] }
type Patch = Record<"credentials" | "bindings", { add: { name: string }[]; delete: string[]; replace?: { name: string }[] }> & { expectedRevision: number }

function sandbox() {
  let vault: Vault | undefined
  const egress = new Set(["registry.npmjs.org"])
  const apply = <T extends { name: string }>(items: T[], change: Patch["bindings"]) =>
    [...items.filter(item => ![...change.delete, ...(change.replace ?? []).map(next => next.name)].includes(item.name)), ...change.add, ...(change.replace ?? [])] as T[]
  const refuse = (statusCode: number) => { throw new SandboxApiException({ statusCode }) }
  // Like OpenSandbox: one vault per sandbox, a binding needs an allowed host, and a patch must name the current revision.
  const store = (next: Vault) => next.bindings.every(binding => binding.match.hosts.every(host => egress.has(host))) ? (vault = next) : refuse(400)
  const api = {
    credentialVault: {
      get: async () => vault ?? refuse(404),
      create: async (request: Omit<Vault, "revision">) => vault ? refuse(409) : store({ revision: 1, ...request }),
      patch: async (request: Patch) => request.expectedRevision !== vault!.revision ? refuse(412) : store({ revision: vault!.revision + 1,
        credentials: apply(vault!.credentials, request.credentials), bindings: apply(vault!.bindings, request.bindings) }),
    },
    getEgressPolicy: async () => ({ defaultAction: "deny", egress: [...egress].map(target => ({ action: "allow", target })) }),
    patchEgressRules: async (rules: { target: string }[]) => rules.forEach(rule => egress.add(rule.target)),
    deleteEgressRules: async (hosts: string[]) => hosts.forEach(host =>
      vault?.bindings.some(binding => binding.match.hosts.includes(host)) ? refuse(400) : egress.delete(host)),
  }
  return { api: api as unknown as Sandbox, egress, vault: () => vault! }
}

const resolver = "https://gateway.example.com"
const orders = { id: "a", host: "staging.example.com", method: "GET", path: "/orders/42" }
const models = { id: "b", host: "api.example.com", method: "GET", path: "/v1/models" }

test("each attached credential becomes an Exchange source bound to its one request, on an allowed host", async () => {
  const { api, egress, vault } = sandbox()
  await syncVault(api, ["registry.npmjs.org"], resolver, [orders, models])
  assert.deepEqual(vault().credentials, [
    { name: "cred-a", source: { type: "exchange", endpoint: resolver } }, { name: "cred-b", source: { type: "exchange", endpoint: resolver } },
  ])
  assert.deepEqual(vault().bindings[0], { name: "binding-a", auth: { credential: "cred-a" },
    match: { schemes: ["https"], hosts: ["staging.example.com"], methods: ["GET"], paths: ["/orders/42"] } })
  assert.deepEqual([...egress].sort(), ["api.example.com", "registry.npmjs.org", "staging.example.com"])
})

test("a new resource moves the binding, and a removed credential loses its binding and its host", async () => {
  const { api, egress, vault } = sandbox()
  await syncVault(api, ["registry.npmjs.org"], resolver, [orders, models])
  await syncVault(api, ["registry.npmjs.org"], resolver, [{ ...orders, path: "/orders/43" }])
  assert.deepEqual(vault().credentials.map(item => item.name), ["cred-a"])
  assert.deepEqual(vault().bindings.map(item => [item.name, item.match.paths]), [["binding-a", ["/orders/43"]]])
  assert.deepEqual([...egress].sort(), ["registry.npmjs.org", "staging.example.com"])
  const settled = vault().revision
  await syncVault(api, ["registry.npmjs.org"], resolver, [{ ...orders, path: "/orders/43" }])
  assert.equal(vault().revision, settled)
  egress.add("left.example.com")
  await syncVault(api, ["registry.npmjs.org"], resolver, [])
  assert.deepEqual([vault().bindings, [...egress]], [[], ["registry.npmjs.org"]])
})

test("a vault change the sandbox refuses takes back the host it had just allowed", async () => {
  const { api, egress } = sandbox()
  Object.assign(api.credentialVault, { create: async () => { throw new Error("refused") } })
  await assert.rejects(syncVault(api, ["registry.npmjs.org"], resolver, [orders]), /refused/)
  assert.deepEqual([...egress], ["registry.npmjs.org"])
})
