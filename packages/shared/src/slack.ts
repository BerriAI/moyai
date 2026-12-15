import { z } from "zod"

export const slackBotScopes = ["app_mentions:read", "chat:write", "im:history"]
export const slackPersonaBotScopes = [
  ...slackBotScopes,
  "chat:write.customize",
  "channels:read",
  "channels:history",
  "channels:join",
  "groups:read",
  "groups:history",
  "im:read",
  "users:read",
  "files:read",
]
export const slackPersonaBotEvents = ["app_mention", "message.im", "message.channels", "message.groups"]
const botEvents = ["app_mention", "message.im"]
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
    scopes: z.object({ bot: strings }).passthrough().default({}),
  }).passthrough().default({}),
  settings: z.object({
    socket_mode_enabled: z.boolean().optional(),
    event_subscriptions: z.object({
      request_url: z.string().optional(), bot_events: strings,
    }).passthrough().default({}),
  }).passthrough().default({}),
}).passthrough()

export function reviewSlackManifest(input: unknown) {
  const parsed = manifest.safeParse(input)
  if (!parsed.success) throw new Error(`Check ${parsed.error.issues[0].path.join(".")} in your Slack app manifest.`)
  const updated = parsed.data
  const { features, settings, oauth_config } = updated
  const home = features.app_home
  const events = settings.event_subscriptions
  const scopes = oauth_config.scopes.bot
  const checks = [
    { label: "Bot user", ok: Boolean(features.bot_user) },
    { label: "Direct messages", ok: home.messages_tab_enabled === true && home.messages_tab_read_only_enabled === false },
    ...slackBotScopes.map(scope => ({ label: scope, ok: scopes.includes(scope) })),
    ...botEvents.map(event => ({ label: event, ok: events.bot_events.includes(event) })),
    { label: "Socket Mode", ok: settings.socket_mode_enabled === true },
  ]
  const switchesDelivery = !settings.socket_mode_enabled && Boolean(events.request_url || settings.interactivity || features.slash_commands)
  features.bot_user ??= { display_name: "Moyai" }
  home.messages_tab_enabled = true
  home.messages_tab_read_only_enabled = false
  settings.socket_mode_enabled = true
  scopes.push(...slackBotScopes.filter(scope => !scopes.includes(scope)))
  events.bot_events.push(...botEvents.filter(event => !events.bot_events.includes(event)))
  return { checks, switchesDelivery, updated }
}

export interface SlackStatus {
  revision: string | null
  workspace?: string
  bot?: string
  state: "disconnected" | "running" | "error"
  error?: string
}
