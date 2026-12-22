import { z } from "zod"
import type { Session } from "./sessions.js"

export const slackToolNames = {
  listChannels: "list_channels",
  findUser: "find_user",
  readChannelHistory: "read_channel_history",
  readThread: "read_thread",
  sendMessage: "send_message",
  startThread: "start_thread",
  requestConnectorAuth: "request_connector_auth",
  searchMessages: "search_messages",
} as const

export const slackToolErrorClasses = [
  "slack.access_denied", "slack.request_rejected", "slack.missing_scope", "slack.rate_limited",
  "slack.delivery_unconfirmed", "slack.delivery_rejected", "slack.unavailable",
] as const
export type SlackToolErrorClass = typeof slackToolErrorClasses[number]

export const managerCallback = "/api/integrations/slack/bots/callback"
export const slackManifestReadScope = "app_configurations:read"
export const slackManagerScopes = ["app_configurations:write", "managed_apps:install", slackManifestReadScope]
export const BotSlackSetup = z.object({
  sessionId: z.string().min(1),
  action: z.enum(["authorize", "install"]).optional(),
  name: z.string().trim().min(1).max(35).optional(),
}).strict()
export type BotSlackSetup = z.infer<typeof BotSlackSetup>
export const BotSlackDirectory = z.enum(["members", "channels"])
export type BotSlackDirectory = z.infer<typeof BotSlackDirectory>
export const BotSlackAccess = z.object({
  revision: z.string().uuid().nullable(),
  audience: z.enum(["owner", "shared"]),
  members: z.array(z.string().regex(/^[UW][A-Z0-9]{1,31}$/)).max(200),
  allowedChannels: z.array(z.string().regex(/^C[A-Z0-9]{1,31}$/)).max(200),
}).strict()
export type BotSlackAccess = z.infer<typeof BotSlackAccess>
export interface BotSlackStatus {
  available: boolean
  workspace?: string
  workspaceId?: string
  redirectUrl?: string
  linked?: boolean
  authorized?: boolean
  owner?: boolean
  name?: string | null
  appId?: string | null
  reauthorize?: boolean
  migrating?: boolean
  needsUpdate?: boolean
  hasJoined?: boolean
  access?: BotSlackAccess
}
export interface BotSlackOption {
  id: string
  name: string
  joined?: boolean
}

/** The redirect URL bot installs use, derived from the workspace app's admin redirect URL. */
export function slackBotRedirectUrl(redirectUrl: string) {
  return redirectUrl.replace(/\/api\/admin\/integrations\/slack\/oauth\/callback$/, managerCallback)
}
const messageScopes = ["app_mentions:read", "chat:write", "im:history", "channels:history", "groups:history"] as const
const channelScopes = ["channels:read", "groups:read"] as const
export const slackCustomizeScope = "chat:write.customize"
export const slackBotScopes = [...messageScopes, "users:read"]
// Existing installations can still handle mentions without membership or file access.
export const slackInstallScopes = [...slackBotScopes, ...channelScopes, "files:read", "files:write", "reactions:write", slackCustomizeScope]
export const slackManagedBotScopes = [...messageScopes, ...channelScopes, "channels:join", slackCustomizeScope] as const
export const slackBotEvents = ["app_mention", "message.im", "message.channels", "message.groups"] as const
export const slackAppHome = { messages_tab_enabled: true, messages_tab_read_only_enabled: false }
export const slackManagedBotEvents = slackBotEvents
export const slackEventsPath = "/hooks/slack/events"

export function slackManagedEventsUrl(publicUrl: string, botId: string) {
  return `${publicUrl}${slackEventsPath}?bot=${encodeURIComponent(botId)}`
}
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
    interactivity: z.object({
      is_enabled: z.boolean().optional(), request_url: z.string().optional(), message_menu_options_url: z.string().optional(),
    }).passthrough().default({}),
  }).passthrough().default({}),
}).passthrough()

export interface SlackManifestUrls {
  eventsUrl?: string
  interactiveUrl?: string
  redirectUrl?: string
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
  // Bot installs from chat authorize against the same app with their own callback.
  const botRedirect = urls.redirectUrl && slackBotRedirectUrl(urls.redirectUrl)
  const checks = [
    { label: "Bot user", ok: Boolean(features.bot_user) },
    { label: "Direct messages", ok: home.messages_tab_enabled === true && home.messages_tab_read_only_enabled === false },
    ...slackInstallScopes.map(scope => ({ label: scope, ok: scopes.includes(scope) })),
    ...slackBotEvents.map(event => ({ label: event, ok: events.bot_events.includes(event) })),
    { label: "Events API URL", ok: urls.eventsUrl ? events.request_url === urls.eventsUrl : Boolean(events.request_url) },
    { label: "Interactivity URL", ok: urls.interactiveUrl
      ? settings.interactivity.is_enabled === true && settings.interactivity.request_url === urls.interactiveUrl
      : settings.interactivity.is_enabled === true },
    { label: "Options Load URL", ok: urls.interactiveUrl
      ? settings.interactivity.message_menu_options_url === urls.interactiveUrl
      : Boolean(settings.interactivity.message_menu_options_url) },
    { label: "OAuth redirect URL", ok: urls.redirectUrl ? redirectUrls.includes(urls.redirectUrl) : redirectUrls.length > 0 },
    { label: "Bot redirect URL", ok: botRedirect ? redirectUrls.includes(botRedirect) : redirectUrls.length > 0 },
    ...slackManagerScopes.map(scope => ({ label: `${scope} (user)`, ok: userScopes.includes(scope) })),
    { label: "HTTP Events API", ok: settings.socket_mode_enabled !== true },
  ]
  const replacesEventsUrl = Boolean(urls.eventsUrl && events.request_url && events.request_url !== urls.eventsUrl)
  features.bot_user ??= { display_name: "Moyai" }
  Object.assign(home, slackAppHome)
  settings.socket_mode_enabled = false
  if (urls.eventsUrl) events.request_url = urls.eventsUrl
  if (urls.interactiveUrl) {
    settings.interactivity.is_enabled = true
    settings.interactivity.request_url = urls.interactiveUrl
    settings.interactivity.message_menu_options_url = urls.interactiveUrl
  }
  if (urls.redirectUrl && !redirectUrls.includes(urls.redirectUrl)) redirectUrls.push(urls.redirectUrl)
  if (botRedirect && !redirectUrls.includes(botRedirect)) redirectUrls.push(botRedirect)
  scopes.push(...slackInstallScopes.filter(scope => !scopes.includes(scope)))
  userScopes.push(...slackManagerScopes.filter(scope => !userScopes.includes(scope)))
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
  /** Absent from servers predating the Slack picker controls. */
  interactiveUrl?: string
  redirectUrl: string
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

export const SlackDestination = {
  channel: z.string().regex(/^[CGD][A-Z0-9]+$/).optional().describe("Channel ID. Omit for the originating conversation."),
  threadTs: z.string().regex(/^\d+\.\d+$/).optional().describe("Thread root timestamp. Omit to reply here."),
}
export const SlackDownload = z.object({ ...SlackDestination, fileId: z.string().regex(/^F[A-Z0-9]+$/) }).strict()
export const SlackAvatar = z.object({
  user: z.string().regex(/^[UW][A-Z0-9]+$/).describe("Slack user ID, such as a senderId from the thread."),
}).strict()
export const SlackUpload = z.object({
  ...SlackDestination,
  filename: z.string().min(1).refine(name => !/[\\/\p{Cc}]/u.test(name) && !name.startsWith(".")),
  requestId: z.union([z.string(), z.number()]),
  text: z.string().trim().min(1).optional(),
  topLevel: z.boolean().optional().describe("Set true only when the request asks for the file in the main channel. Posts it at the channel root instead of in this thread. Omit threadTs."),
  requestTs: z.string().regex(/^\d+\.\d+$/).optional().describe("With topLevel, the message ts of the latest Slack request after any live follow-up."),
}).strict()
export const SlackFileRef = z.object({ id: z.string().regex(/^F[A-Z0-9]+$/), name: z.string().optional() })
export type SlackFileRef = z.infer<typeof SlackFileRef>

/** A message share or link unfurl carried in a Slack message's attachments. */
export interface SlackShareRef {
  url?: string
  author?: string
  text?: string
}

export interface SlackThreadMessage {
  files?: SlackFileRef[]
  shares?: SlackShareRef[]
  ts: string
  author: string
  senderId: string
  text: string
  edited?: boolean
  bot?: boolean
}

export interface SlackThreadPage {
  /** The session owner's new web messages are posted in this thread. */
  webMessages?: boolean
  channel: string
  threadTs?: string
  senderId: string
  botUserId: string
  messages: SlackThreadMessage[]
  nextCursor?: string
  /** Display names for users mentioned in message text, keyed by Slack user ID. */
  users?: Record<string, string>
  /** Turn IDs keyed by Slack timestamp for sessions created before message attribution. */
  turns?: Record<string, string>
}

// Slack turns can resume personal chats, but cannot run as a bot or a background task.
// A saved backlog draft is excluded: a Slack reply would start the task without it.
export function canSyncToSlack(session: Session) {
  return session.status !== "archived" && !session.botId && !session.isBotChat &&
    !session.taskKey && !session.automationId && !session.parentSessionId && !session.backlogDraft
}

export const SlackSyncRequest = z.object({
  channel: z.union([z.literal("dm"), z.string().regex(/^[CG][A-Z0-9]{1,31}$/)]),
}).strict()
export type SlackSyncRequest = z.infer<typeof SlackSyncRequest>
export type SlackSync =
  | { state: "setup" | "link" }
  | { state: "synced"; url: string }
  | { state: "ready"; title: string; workspace: string; allowOrganization: boolean; channels: Array<{ id: string; name: string }> | null }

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

export function stripBotMention(text: string, botUserId: string): string {
  return text.replace(/<@([A-Z0-9]+)(?:\|[^<>]*)?>/g, (tag, id) => id === botUserId ? "" : tag).trim()
}

export function slackVisibleText(text: string, botUserId?: string, users?: Record<string, string>) {
  return (botUserId ? text.replaceAll(`<@${botUserId}>`, "@Moyai") : text)
    .replace(/<https?:\/\/[^<>|]+\|([^<>]+)>/g, "$1")
    .replace(/<@([A-Z0-9]+)>/g, (_, id: string) => `@${users?.[id] ?? id}`)
    .replace(/<#\w+\|([^<>]+)>/g, "#$1")
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
}

/** A Slack session title without the source prefix, a leading bot mention or raw Slack markup. */
export function slackTitle(title: string, page?: Pick<SlackThreadPage, "botUserId" | "users">) {
  const bot = page?.botUserId
  const text = title.replace(/^Slack · /, "")
  // Saved titles usually have the bot mention stripped already, so only drop a leading mention known to be the bot.
  const lead = bot ? text.replace(new RegExp(`^<@${bot}(?:\\|[^<>]*)?>\\s*`), "") : text
  // Titles saved since readable titles hold plain text; only older raw titles carry markup or entities.
  const raw = /<(?:[@#!]|[a-z]+:)|&(?:lt|gt|amp);/.test(text)
  const clean = (value: string) => {
    if (!raw) return value.trim()
    // Decode entities last so text the user typed as escaped brackets is kept, not read as markup.
    return value
      .replace(/<@([UW][A-Z0-9]+)(?:\|([^<>]*))?>/g, (_, id: string, label?: string) =>
        id === bot ? "@Moyai" : `@${page?.users?.[id] ?? label ?? id}`)
      .replace(/<#[A-Z0-9]+\|([^<>]+)>/g, "#$1")
      .replace(/<#[A-Z0-9]+>|<![^<>]*>/g, "")
      .replace(/<(?:mailto:)?([a-z]+:[^<>|]+|[^<>|@\s]+@[^<>|\s]+)(?:\|([^<>]+))?>/g, (_, target: string, label?: string) => label ?? target)
      // An older title limit could cut a tag in half.
      .replace(/<(?:@[UW][A-Z0-9]+|#[CG][A-Z0-9]+|![\w^]+|[a-z]+:)[^<>]*$/, "")
      .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
      .replace(/\s+/g, " ").trim()
  }
  return clean(lead) || clean(text) || text
}

/** The Slack link for a session's thread, or its DM when there is no thread. */
export function slackThreadUrl(page: Pick<SlackThreadPage, "channel" | "threadTs">) {
  return page.threadTs ? slackMessageUrl(page.channel, page.threadTs) : `https://slack.com/archives/${encodeURIComponent(page.channel)}`
}

export const SLACK_COMMAND_KEYWORDS = ["model", "agent", "harness", "effort", "profile", "profiles", "help", "commands", "allow", "revoke", "flag", "feedback", "goal"] as const

export const SLACK_COMMANDS_SUMMARY =
  "Slack commands work in a thread or a DM with Moyai, sent bare (`!model`) or tagged (`@Moyai !model`); every command also takes `/` when tagged (`@Moyai /model`), but Slack intercepts a bare `/model`, so use `!` there, and other `/`-prefixed text such as `/review` goes to the coding harness as a prompt: " +
  "`!model` (show current harness and model, with a dropdown plus Save button), " +
  "`!model <model-id>` (switch model from the next turn; the provider prefix is optional), " +
  "`!harness` (pick a harness from a dropdown and tap Save to switch; legacy alias `!agent`), " +
  "`!harness <harness> [model-id]` (switch harnesses in a linked session), " +
  "`!effort` (show this session’s reasoning effort, with a dropdown plus Save button when the model supports levels), " +
  "`!effort <level>` (set the reasoning effort from the next turn; `!effort default` returns to the model’s default), " +
  "`!profile` (saved harness × model profiles, applied with a dropdown plus Save button; alias `!profiles`), " +
  "`!profile save <name>`, `!profile <name>`, and `!profile delete <name>` (save, apply, or delete a profile), " +
  "`!allow @teammate` and `!revoke @teammate` (change who can steer), " +
  "`!goal <objective>` (work an objective persistently until it is met), with `!goal` or `!goal status`, `!goal pause`, `!goal resume`, and `!goal cancel` to inspect or control it, " +
  "`!flag <what you expected>` (flag this session for admin review; alias `!feedback`), and " +
  "`!help` (list commands; alias `!commands`). " +
  "Send `@Moyai sleep` to pause replies in this thread; the bot confirms with a 💤 reaction on that message. Mention the bot again to resume. " +
  "In a thread without a session yet, mentioning the bot with `!model`, `!harness <harness> [model-id]`, or `!profile <name>` (for example `@Moyai !model`) starts a session with that setup. " +
  "Only the session owner can change the model, harness, or steering access; the owner can also switch models or harnesses in plain English (for example, `@Moyai switch model to <model>` or `@Moyai use <harness>`), and send `link` or `unlink` in a DM to manage Slack profile linking."

export function slackMessageUrl(channel: string, ts: string, threadTs?: string) {
  const url = `https://slack.com/archives/${encodeURIComponent(channel)}/p${encodeURIComponent(ts.replace(".", ""))}`
  return threadTs && ts !== threadTs ? `${url}?${new URLSearchParams({ thread_ts: threadTs, cid: channel })}` : url
}
