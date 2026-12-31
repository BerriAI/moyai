import { z } from "zod"

/** Where a browser reviews an MCP client's request to act as the signed-in person. */
export const MCP_CONSENT_PATH = "/connect/mcp"

export const MCP_CLIENT_ID_CHARS = 4096

/** The OAuth authorization request, as the client put it in the query string. */
export const McpAuthorizationRequest = z.object({
  response_type: z.literal("code"),
  client_id: z.string().min(1).max(MCP_CLIENT_ID_CHARS),
  redirect_uri: z.string().min(1).max(2048),
  state: z.string().max(4096).optional(),
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  code_challenge_method: z.literal("S256"),
  resource: z.string().max(2048).optional(),
})
export type McpAuthorizationRequest = z.infer<typeof McpAuthorizationRequest>

/** OAuth callbacks an admin allows for MCP clients, besides loopback addresses and the AI gateway's own. */
export const McpCallbackSettings = z.object({
  callbacks: z.array(z.string().trim().url().startsWith("https://", "Callbacks must be HTTPS URLs.").max(400)).max(20),
}).strict()
export type McpCallbackSettings = z.infer<typeof McpCallbackSettings>

export interface McpConsent { clientName: string; redirectUri: string }
export interface McpConnection {
  id: string
  clientName: string
  registration?: { clientId: string; redirectUris: string[]; redirectUriUsed: string }
  createdAt: string
  /** Refused for now: the person is on another team, or their sign-in cannot be checked. Not ended. */
  paused: boolean
}
