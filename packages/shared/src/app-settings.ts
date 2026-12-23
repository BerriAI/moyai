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
