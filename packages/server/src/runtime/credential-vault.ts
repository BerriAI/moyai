import { SandboxApiException, type Sandbox } from "@alibaba-group/opensandbox"
import type { AppConfig } from "../config.js"

export interface ExchangeRule {
  binding: string
  host: string
  method: string
  path: string
  run: string
}

export function credentialNetwork(config: AppConfig) {
  const settings = config.credentials
  if (!settings?.resolver) return {}
  if (!settings.egress?.length) throw new Error("Set MOYAI_CREDENTIAL_EGRESS to the sandbox's allowed runtime hosts")
  const resolver = new URL(settings.resolver).hostname
  if (settings.egress.some(host => host === resolver || (host.startsWith("*.") && resolver.endsWith(host.slice(1))))) {
    throw new Error("The credential resolver must be outside the sandbox allowlist")
  }
  return {
    credentialProxy: { enabled: true },
    networkPolicy: { defaultAction: "deny" as const, egress: settings.egress.map(target => ({ action: "allow" as const, target })) },
  }
}

export async function syncVault(sandbox: Sandbox, endpoint: string, baseline: string[], rules: ExchangeRule[], cleanupHosts: string[] = []) {
  const vault = sandbox.credentialVault
  const previous = await vault.get().catch(error => {
    if (error instanceof SandboxApiException && error.statusCode === 404) return undefined
    throw error
  })
  const policy = await sandbox.getEgressPolicy()
  if (policy.defaultAction !== "deny") throw new Error("Credential proxy requires a default-deny sandbox")
  const hosts = new Set(rules.map(rule => rule.host))
  if (hosts.has(new URL(endpoint).hostname)) throw new Error("Invalid credential host")
  const missing = [...hosts].filter(host => !policy.egress?.some(rule => rule.action === "allow" && rule.target === host))
  const previousHosts = new Set([...cleanupHosts, ...(previous?.bindings.flatMap(b => b.match?.hosts ?? []) ?? [])])
  const removed = [...previousHosts].filter(host => !hosts.has(host) && !baseline.includes(host) &&
    policy.egress?.some(rule => rule.action === "allow" && rule.target === host))
  try {
    if (missing.length) {
      await sandbox.patchEgressRules(missing.map(target => ({ action: "allow", target })))
      const updated = await sandbox.getEgressPolicy()
      if (updated.defaultAction !== "deny" || missing.some(host => !updated.egress?.some(rule => rule.action === "allow" && rule.target === host))) {
        throw new Error("Could not verify credential network rules")
      }
    }
    const credentials = [...new Set(rules.map(rule => rule.run))].map(name => ({
      name, source: { type: "exchange" as const, endpoint },
    }))
    const bindings = rules.map(rule => ({
      name: rule.binding, auth: { credential: rule.run },
      match: { schemes: ["https" as const], hosts: [rule.host], methods: [rule.method], paths: [rule.path] },
    }))
    if (previous) {
      const unchanged = previous.bindings.length === bindings.length && bindings.every(b => previous.bindings.some(old => old.name === b.name))
      if (!unchanged) {
        const active = await vault.patch({
          expectedRevision: previous.revision,
          credentials: {
            delete: previous.credentials.filter(old => !credentials.some(c => c.name === old.name)).map(c => c.name),
            add: credentials.filter(c => !previous.credentials.some(old => old.name === c.name)),
          },
          bindings: {
            delete: previous.bindings.filter(old => !bindings.some(b => b.name === old.name)).map(b => b.name),
            add: bindings.filter(b => !previous.bindings.some(old => old.name === b.name)),
          },
        })
        if (active.revision <= previous.revision) throw new Error("Credential vault update was not confirmed")
      }
    } else if (bindings.length) {
      const active = await vault.create({ credentials, bindings })
      if (!active.revision) throw new Error("Credential vault creation was not confirmed")
    }
  } catch (error) {
    if (missing.length) await sandbox.deleteEgressRules(missing)
    throw error
  }
  // OpenSandbox validates the active vault against every egress change.
  if (removed.length) await sandbox.deleteEgressRules(removed)
}
