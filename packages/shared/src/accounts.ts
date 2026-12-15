export type UserRole = "admin" | "member"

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
  members: MoyaiUser[]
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
}

export interface AuthOptions {
  mode: string
  setupRequired: boolean
  passwordSignIn: boolean
  ssoSignIn: boolean
}
