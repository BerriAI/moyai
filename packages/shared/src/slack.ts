import { z } from "zod"

export const slackBotScopes = ["app_mentions:read", "chat:write", "im:history", "channels:history", "groups:history", "users:read"]
export const slackBotEvents = ["app_mention", "message.im", "message.channels", "message.groups", "tokens_revoked"]
export const slackUserScopes = ["channels:read", "groups:read", "channels:history", "groups:history"]
const strings = z.array(z.string()).default([])

// Only inspect the fields Moyai uses. Preserve other app features and permissions on export.
const manifest = z.object({
  display_information: z.object({ name: z.string().trim().min(1) }).passthrough(),
  features: z.object({
    bot_user: z.object({ display_name: z.string().min(1) }).passthrough().optional(),
    app_home: z.object({
      messages_tab_enabled: z.boolean().optional(),
      messages_tab_read_only_enabled: z.boolean().optional(),
    }).passthrough().default({}),
  }).passthrough().default({}),
  oauth_config: z.object({
    redirect_urls: strings,
    scopes: z.object({ bot: strings, user: strings }).passthrough().default({}),
  }).passthrough().default({}),
  settings: z.object({
    socket_mode_enabled: z.boolean().optional(),
    event_subscriptions: z.object({
      request_url: z.string().optional(), bot_events: strings,
    }).passthrough().default({}),
  }).passthrough().default({}),
}).passthrough()

export interface SlackManifestUrls {
  eventsUrl?: string
  redirectUrl?: string
  userRedirectUrl?: string
}

export function reviewSlackManifest(input: unknown, urls: SlackManifestUrls = {}) {
  const parsed = manifest.safeParse(input)
  if (!parsed.success) throw new Error(`Check ${parsed.error.issues[0].path.join(".")} in your Slack app manifest.`)
  const updated = structuredClone(parsed.data)
  const { features, settings, oauth_config } = updated
  const home = features.app_home
  const events = settings.event_subscriptions
  const scopes = oauth_config.scopes.bot
  const userScopes = oauth_config.scopes.user
  const redirectUrls = oauth_config.redirect_urls
  const checks = [
    { label: "Bot user", ok: Boolean(features.bot_user) },
    { label: "Direct messages", ok: home.messages_tab_enabled === true && home.messages_tab_read_only_enabled === false },
    ...slackBotScopes.map(scope => ({ label: scope, ok: scopes.includes(scope) })),
    ...slackUserScopes.map(scope => ({ label: `User · ${scope}`, ok: userScopes.includes(scope) })),
    ...slackBotEvents.map(event => ({ label: event, ok: events.bot_events.includes(event) })),
    { label: "Events API URL", ok: urls.eventsUrl ? events.request_url === urls.eventsUrl : Boolean(events.request_url) },
    { label: "OAuth redirect URL", ok: urls.redirectUrl ? redirectUrls.includes(urls.redirectUrl) : redirectUrls.length > 0 },
    ...(urls.userRedirectUrl ? [{ label: "User OAuth redirect URL", ok: redirectUrls.includes(urls.userRedirectUrl) }] : []),
    { label: "HTTP Events API", ok: settings.socket_mode_enabled !== true },
  ]
  const replacesEventsUrl = Boolean(urls.eventsUrl && events.request_url && events.request_url !== urls.eventsUrl)
  features.bot_user ??= { display_name: "Moyai" }
  home.messages_tab_enabled = true
  home.messages_tab_read_only_enabled = false
  settings.socket_mode_enabled = false
  if (urls.eventsUrl) events.request_url = urls.eventsUrl
  if (urls.redirectUrl && !redirectUrls.includes(urls.redirectUrl)) redirectUrls.push(urls.redirectUrl)
  if (urls.userRedirectUrl && !redirectUrls.includes(urls.userRedirectUrl)) redirectUrls.push(urls.userRedirectUrl)
  userScopes.push(...slackUserScopes.filter(scope => !userScopes.includes(scope)))
  scopes.push(...slackBotScopes.filter(scope => !scopes.includes(scope)))
  events.bot_events.push(...slackBotEvents.filter(event => !events.bot_events.includes(event)))
  return { checks, replacesEventsUrl, updated }
}

export interface SlackStatus {
  revision: string | null
  workspace?: string
  bot?: string
  clientId?: string
  clientSecretSet: boolean
  signingSecretSet: boolean
  deploymentCredentials: boolean
  eventsUrl: string
  redirectUrl: string
  userRedirectUrl: string
  state: "disconnected" | "pending" | "running" | "error"
  error?: string
}
export interface SlackProfileLinkPreview {
  slackUserId: string
  workspace: string
  displayName?: string
  handle?: string
  avatarUrl?: string
}

export function slackCredentialFormState(status: Pick<SlackStatus, "clientId" | "clientSecretSet" | "signingSecretSet" | "deploymentCredentials">) {
  const secretField = (saved: boolean) => ({
    required: !saved,
    placeholder: saved ? "Saved, leave blank to keep" : undefined,
  })
  return {
    editing: Boolean(status.clientId),
    clientId: { defaultValue: status.clientId ?? "", readOnly: status.deploymentCredentials },
    clientSecret: secretField(status.clientSecretSet),
    signingSecret: secretField(status.signingSecretSet),
  }
}
