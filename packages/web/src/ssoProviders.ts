import type { SsoSettingsView } from "@moyai/shared"

export type SsoProvider = "entra" | "okta" | "other"

export const DEFAULT_SSO_SCOPES = "openid profile email offline_access"
export const DEFAULT_SSO_TEAM_CLAIM = "groups"
export const TENANT_ID_PATTERN = "[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"

const entraIssuer = new RegExp(`^https://login\\.microsoftonline\\.com/(${TENANT_ID_PATTERN})/v2\\.0/?$`)

type SsoConnection = Pick<SsoSettingsView, "issuer" | "scopes" | "teamClaim" | "audience">

export function entraConnection(tenantId: string, apiScope: string): SsoConnection {
  return {
    issuer: `https://login.microsoftonline.com/${tenantId.toLowerCase()}/v2.0`,
    scopes: [DEFAULT_SSO_SCOPES, apiScope].filter(Boolean).join(" "),
    teamClaim: DEFAULT_SSO_TEAM_CLAIM,
    audience: "",
  }
}

/** The guided Entra fields for a saved connection, or null when it has values that form would drop. */
export function entraFields({ issuer, scopes, teamClaim, audience }: SsoConnection): { tenantId: string; apiScope: string } | null {
  const tenantId = entraIssuer.exec(issuer)?.[1]
  if (!tenantId || teamClaim !== DEFAULT_SSO_TEAM_CLAIM || audience) return null
  const saved = new Set(scopes.split(/\s+/).filter(Boolean))
  for (const scope of DEFAULT_SSO_SCOPES.split(" ")) if (!saved.delete(scope)) return null
  return saved.size > 1 ? null : { tenantId, apiScope: [...saved][0] ?? "" }
}

/** The guided Entra form always needs a secret, so public clients keep the raw form. */
export function savedProvider(settings: SsoConnection & Pick<SsoSettingsView, "hasClientSecret">): SsoProvider {
  if (settings.hasClientSecret && entraFields(settings)) return "entra"
  try {
    return /\.(okta|oktapreview|okta-emea)\.com$/.test(new URL(settings.issuer).hostname) ? "okta" : "other"
  } catch {
    return "other"
  }
}
