export interface GatewayLoginRegistrationSummary {
  gateway: string
  issuer: string
  clientId: string
  callback: string
}

export interface GatewayOptionsInput {
  requestTagsEnabled?: boolean | null
  extraRequestTags?: string[] | null
  /** JSON string of a static LiteLLM OAuth registration, null to clear, undefined to keep existing. */
  loginRegistration?: string | null
}

export interface GatewayOptionsView {
  requestTagsEnabled: boolean
  extraRequestTags: string[]
  hasLoginRegistration: boolean
  loginRegistrationSummary: GatewayLoginRegistrationSummary | null
  updatedAt: string | null
}

export interface A2AGatewayOptionsInput {
  /** LiteLLM gateway base URL, null to clear, undefined to keep existing. */
  url?: string | null
  /** Gateway agent name template with a {botId} placeholder, null to restore the default. */
  agentTemplate?: string | null
  /** Gateway virtual key, null to clear, undefined to keep existing. */
  apiKey?: string | null
}

export interface A2AGatewayOptionsView {
  url: string | null
  agentTemplate: string
  hasApiKey: boolean
  updatedAt: string | null
}
