export interface GatewayLoginRegistrationSummary {
  gateway: string
  issuer: string
  clientId: string
  callback: string
}

export interface GatewayOptionsInput {
  adminMcpEnabled?: boolean
  requestTagsEnabled?: boolean | null
  extraRequestTags?: string[] | null
  /** JSON string of a static LiteLLM OAuth registration, null to clear, undefined to keep existing. */
  loginRegistration?: string | null
}

export interface GatewayOptionsView {
  adminMcpEnabled: boolean
  requestTagsEnabled: boolean
  extraRequestTags: string[]
  hasLoginRegistration: boolean
  loginRegistrationSummary: GatewayLoginRegistrationSummary | null
  updatedAt: string | null
}

export interface A2AGatewayOptionsInput {
  enabled?: boolean
  /** Gateway agent name template with a {botId} placeholder, null to restore the default. */
  agentTemplate?: string | null
}

export interface A2AGatewayOptionsView {
  enabled: boolean
  agentTemplate: string
  updatedAt: string | null
}
