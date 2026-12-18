import { SandboxApiException, type Sandbox } from "@alibaba-group/opensandbox"
import type { AppConfig } from "../config.js"
import type { ExchangeRule } from "../gateway/credentials.js"

export function credentialNetwork(config: AppConfig) {
  if (!config.credentialEgress?.length) return {}
  return {
    credentialProxy: { enabled: true },
    networkPolicy: { defaultAction: "deny" as const, egress: config.credentialEgress.map(target => ({ action: "allow" as const, target })) },
  }
}

const named = <T extends { name: string }>(items: T[], others: { name: string }[]) =>
  items.filter(item => !others.some(other => other.name === item.name))

// OpenSandbox asks the resolver for the header on each request a binding matches. The sandbox never holds a value.
export async function syncVault(sandbox: Sandbox, baseline: string[], resolver: string, rules: ExchangeRule[]) {
  const vault = sandbox.credentialVault
  const previous = await vault.get().catch(error => {
    if (error instanceof SandboxApiException && error.statusCode === 404) return undefined
    throw error
  })
  const credentials = rules.map(rule => ({ name: `cred-${rule.id}`, source: { type: "exchange" as const, endpoint: resolver } }))
  const bindings = rules.map(rule => ({
    name: `binding-${rule.id}`, auth: { credential: `cred-${rule.id}` },
    match: { schemes: ["https" as const], hosts: [rule.host], methods: [rule.method], paths: [rule.path] },
  }))
  const policy = await sandbox.getEgressPolicy()
  const allowed = (host: string) => policy.egress?.some(rule => rule.action === "allow" && rule.target === host)
  const hosts = [...new Set(rules.map(rule => rule.host))]
  const missing = hosts.filter(host => !allowed(host))
  // Credential hosts are the only rules added after creation, so anything else beyond the deployment's own list is a leftover.
  const stale = (policy.egress ?? []).flatMap(rule =>
    rule.action === "allow" && rule.target && !hosts.includes(rule.target) && !baseline.includes(rule.target) ? [rule.target] : [])
  // OpenSandbox checks the vault against the egress rules on every change: allow a host before binding it, unbind before removing it.
  if (missing.length) await sandbox.patchEgressRules(missing.map(target => ({ action: "allow", target })))
  try {
    if (!previous) {
      if (bindings.length) await vault.create({ credentials, bindings })
    } else {
      const moved = bindings.filter(binding => previous.bindings.some(old => old.name === binding.name && old.match?.paths?.[0] !== binding.match.paths[0]))
      const change = {
        credentials: { delete: named(previous.credentials, credentials).map(item => item.name), add: named(credentials, previous.credentials) },
        bindings: { delete: named(previous.bindings, bindings).map(item => item.name), add: named(bindings, previous.bindings), replace: moved },
      }
      if (Object.values(change.bindings).some(list => list.length)) await vault.patch({ expectedRevision: previous.revision, ...change })
    }
  } catch (error) {
    if (missing.length) await sandbox.deleteEgressRules(missing)
    throw error
  }
  if (stale.length) await sandbox.deleteEgressRules(stale)
}
