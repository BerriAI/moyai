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

export interface HindsightEntryInput {
  userId: string
  botId: string
  url: string
  /** Required when creating an entry; omit or pass empty string to keep existing token when updating. */
  token?: string
}

export interface HindsightEntryView {
  userId: string
  botId: string
  url: string
  hasToken: boolean
}

export interface HindsightSettingsView {
  entries: HindsightEntryView[]
  updatedAt: string | null
}
