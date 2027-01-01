import type { UserRole } from "./roles.js"

export interface MoyaiUser {
  id: string
  email: string
  name: string
  role: UserRole
  teamId: string | null
  signIn: "password" | "sso"
  disabled: boolean
  createdAt: string
  lastSignInAt: string | null
}

export interface TeamView {
  id: string | null
  /** Admin-set display name. The raw team id stays the identifier; the alias is display only. */
  alias: string | null
  members: MoyaiUser[]
}

export interface TeamSummary {
  id: string
  alias: string | null
  memberCount: number
  /** Admin-set instructions Moyai follows on every turn a member of this team sends. */
  instructions: string | null
}

export interface SsoSettingsView {
  configured: boolean
  issuer: string
  clientId: string
  hasClientSecret: boolean
  scopes: string
  teamClaim: string
  audience: string
  callbackUrl: string
  updatedAt: string | null
  /** Present when Moyai created the Entra app itself. */
  entra?: EntraAppDetails
}

/** What the admin still needs after Moyai creates the Entra app. Contains no secrets. */
export interface EntraAppDetails {
  /** Where the admin chooses which groups can sign in. */
  assignUrl: string
  /** Missing once an admin replaces the secret by hand. */
  secretExpiresAt?: string
  /** The second app that lets LiteLLM accept each person's token. */
  api?: { assignUrl: string; environment: string }
}

export interface EntraConnectStart {
  userCode: string
  verificationUrl: string
  intervalSeconds: number
  /** Sealed by the server and returned unchanged while waiting for approval. */
  attempt: string
}

export type EntraConnectResult = { status: "pending" } | { status: "connected"; settings: SsoSettingsView }

export interface AuthOptions {
  mode: string
  /** A local launcher opens the configured gateway sign-in directly. */
  localWorkspace?: boolean
  setupRequired: boolean
  passwordSignIn: boolean
  ssoSignIn: boolean
}

export type GatewayAuthMethod = "service-account" | "token-exchange" | "personal-key"

export interface GatewaySettingsInput {
  url: string
  method: GatewayAuthMethod
  token?: string
}

export interface GatewaySettingsView {
  url: string
  method: GatewayAuthMethod
  hasToken: boolean
  supportsPasswordSkills: boolean
  updatedAt: string | null
}

/**
 * Gateway usage dashboard pre-filtered to Moyai traffic via its `moyai` request tag.
 * Null for direct provider URLs (OpenAI, Anthropic), which serve no LiteLLM dashboard.
 */
export function gatewayUsageUrl(gatewayUiRoot: string): string | null {
  let hostname: string
  try {
    hostname = new URL(gatewayUiRoot.trim()).hostname
  } catch {
    return null
  }
  if (hostname === "api.openai.com" || hostname === "api.anthropic.com") return null
  let end = gatewayUiRoot.length
  while (end > 0 && gatewayUiRoot[end - 1] === "/") end--
  return gatewayUiRoot.slice(0, end) + "/ui?page=new_usage&view=tag&tag=moyai"
}
