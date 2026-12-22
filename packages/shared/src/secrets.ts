import { z } from "zod"

/** What a saved secret is. Only "token" works as a placeholder; every other type is used outside an HTTPS header. */
export const SecretType = z.enum(["token", "database", "private_key", "aws", "password", "other"])
export type SecretType = z.infer<typeof SecretType>

const SecretHost = z.string().max(253).regex(/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/)
/** Hosts that may receive a secret. An empty list means any public host. */
export const SecretHosts = z.array(SecretHost).max(20)
export const SecretSettings = z.object({ type: SecretType.optional(), hosts: SecretHosts.optional() })
export type SecretSettings = z.infer<typeof SecretSettings>
export type SavedSecret = { name: string; type: SecretType; hosts: string[] }

/** The hosts a turn's placeholders can be used on ("*" is any), and the token that proves the turn to the proxy. */
export const SecretProxyGrant = z.object({ token: z.string().min(1), hosts: z.array(z.string()) })
export type SecretProxyGrant = z.infer<typeof SecretProxyGrant>

/** Accepts hosts or pasted URLs separated by commas or spaces. Returns undefined when any entry is not a host. */
export function parseSecretHosts(text: string): string[] | undefined {
  const hosts = text.split(/[\s,]+/).filter(Boolean)
    .map(entry => entry.toLowerCase().replace(/^https:\/\//, "").replace(/[/?#].*$/, ""))
  const parsed = SecretHosts.safeParse([...new Set(hosts)])
  return parsed.success ? parsed.data : undefined
}

export function secretHostMatches(patterns: readonly string[], host: string) {
  const name = host.toLowerCase().replace(/\.$/, "")
  return patterns.some(pattern => pattern === "*" || pattern === name || (pattern.startsWith("*.") && name.endsWith(pattern.slice(1))))
}

/** A best guess, shown in Settings where a person can correct it. */
export function detectSecretType(name: string, value: string): SecretType {
  if (/^\s*-----BEGIN /.test(value)) return "private_key"
  if (/^AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)$/.test(name) || /^A(?:KIA|SIA)[A-Z0-9]{16}$/.test(value)) return "aws"
  if (/^https?:\/\//i.test(value)) return "other"
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return "database"
  if (/[\r\n]/.test(value.trim()) || /^\s*[{[]/.test(value)) return "other"
  if (/(?:PASSWORD|PASSWD|PASSPHRASE)$/.test(name)) return "password"
  if (/(?:WEBHOOK|SIGNING|ENCRYPTION|JWT)_?(?:SECRET|KEY)$/.test(name)) return "other"
  return "token"
}
