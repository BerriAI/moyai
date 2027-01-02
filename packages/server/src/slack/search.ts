import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { slackMessageUrl, slackToolNames, slackVisibleText, type SlackThreadMessage } from "@moyai/shared"
import { WebAPIRateLimitedError, type WebClient } from "@slack/web-api"
import { z } from "zod"
import { WorkspaceError } from "../workspace/messages.js"
import type { SlackBinding, SlackToolAccess } from "./access.js"
import { historyReadMs, pageInfo, threadMessage } from "./thread.js"
import { result } from "./result.js"

type SearchAccess = Pick<SlackToolAccess, "channel" | "fromSlack" | "origin" | "readChannel"> & {
  binding: Pick<SlackBinding, "botUserId">
}

const timestamp = z.string().regex(/^\d{1,11}(?:\.\d+)?$/)
const channelId = z.string().regex(/^[CG][A-Z0-9]+$/)
const input = z.object({
  query: z.string().trim().min(1).describe("One keyword or exact phrase in message text or filenames, case insensitive"),
  channel: channelId.optional().describe("Exact channel ID from list_channels. Defaults to the invoking channel."),
  threadTs: z.string().regex(/^\d{1,11}\.\d+$/).optional().describe("Set to a thread root timestamp to search its replies."),
  oldest: timestamp.optional().describe("Only messages after this Slack timestamp"),
  latest: timestamp.optional().describe("Only messages before this Slack timestamp"),
  cursor: z.string().min(1).optional().describe("nextCursor from the previous page of this search"),
})

type Search = z.infer<typeof input>
type Match = SlackThreadMessage & { threadTs: string; url: string; matchedFiles?: string[] }
type Thread = { threadTs: string; replies: number }

// conversations.history omits ordinary replies. Expose their roots so the caller can
// follow a thread even when the initial message didn't contain the search term.
async function searchPage(client: WebClient, channel: string, botUserId: string, args: Search) {
  const { threadTs, cursor, oldest, latest } = args
  const params = { channel, cursor, oldest, latest, inclusive: false, limit: 200 }
  const page = threadTs
    ? await client.conversations.replies({ ...params, ts: threadTs })
    : await client.conversations.history(params)
  if (!page.ok) throw new WorkspaceError("Couldn’t read this Slack conversation.")
  const term = args.query.normalize().toLowerCase()
  const includes = (text: string) => text.normalize().toLowerCase().includes(term)
  const matches: Match[] = []
  const threads: Thread[] = []
  for (const message of page.messages ?? []) {
    if (threadTs && message.thread_ts && message.thread_ts !== threadTs) continue
    const ts = timestamp.safeParse(message.ts).data
    if (!ts || (oldest && Number(ts) <= Number(oldest)) || (latest && Number(ts) >= Number(latest))) continue
    // A deleted root can still have visible replies. Never return its text.
    const root = threadTs ?? message.thread_ts ?? ts
    if (!threadTs && root === ts && message.reply_count) threads.push({ threadTs: root, replies: message.reply_count })
    const item = threadMessage(message, botUserId)
    if (!item) continue
    // Match visible filenames alongside captions without copying raw Slack file metadata.
    const text = message.text?.trim() ? slackVisibleText(item.text, botUserId) : item.text
    const textMatch = includes(text)
    const matchedFiles = message.files?.flatMap(file => file.name && includes(file.name) ? [file.name] : [])
    if (!textMatch && !matchedFiles?.length) continue
    matches.push({
      ...item, text, threadTs: root, url: slackMessageUrl(channel, ts, root),
      ...(!textMatch && { matchedFiles }),
    })
  }
  return { matches, threads, ...pageInfo(page) }
}

// A turn started in a Slack channel searches that channel by default. A Moyai
// chat or a Slack DM has no channel to fall back to.
function defaultChannel(access: SearchAccess) {
  const origin = access.fromSlack ? access.origin?.channel : undefined
  return origin?.startsWith("D") ? undefined : origin
}

async function search(access: SearchAccess, args: Search, signal: AbortSignal) {
  const { latest, oldest } = args
  if (access.fromSlack && !access.origin) throw new WorkspaceError("The originating Slack conversation is unavailable.")
  const channel = args.channel ?? defaultChannel(access)
  if (!channel) throw new WorkspaceError("This conversation has no Slack channel to default to. Pass channel with an ID from list_channels.")
  if (latest && oldest && Number(latest) <= Number(oldest)) throw new WorkspaceError("Use an earlier oldest timestamp.")
  return access.readChannel(channel, () => scan(access, channel, args, signal))
}

async function scan(access: SearchAccess, channel: string, args: Search, signal: AbortSignal) {
  const { threadTs } = args
  const { botUserId } = access.binding
  const threads: Thread[] = []
  const deadline = Date.now() + historyReadMs
  const seen = new Set<string>()
  let cursor = args.cursor
  // Skip empty pages while the shared history read budget permits. Then
  // return the roots and cursor so the caller can resume without rescanning.
  for (;;) {
    signal.throwIfAborted()
    if (cursor) seen.add(cursor)
    try {
      const client = await access.channel(channel)
      const page = await searchPage(client, channel, botUserId, { ...args, cursor })
      const nextCursor = page.nextCursor && !seen.has(page.nextCursor) ? page.nextCursor : undefined
      if (!page.matches.length && nextCursor && Date.now() < deadline) {
        threads.push(...page.threads)
        cursor = nextCursor
        continue
      }
      // An unlink or membership change during the last Slack read must win.
      await access.channel(channel)
      threads.push(...page.threads)
      const partial = page.partial || Boolean(page.nextCursor)
      const boundary = timestamp.safeParse(page.lastTs).data
      return {
        channel, matches: page.matches, nextCursor, ...(threadTs ? { threadTs } : { threads }),
        ...(partial && { partial }),
        ...(partial && !nextCursor && boundary && { nextWindow: threadTs ? { oldest: boundary } : { latest: boundary } }),
      }
    } catch (error) {
      if (!(error instanceof WebAPIRateLimitedError) || !cursor) throw error
      // Earlier pages may point to matching replies. The resume cursor skips them.
      await access.channel(channel)
      return {
        channel, partial: true, nextCursor: cursor, retryAfterSeconds: error.retryAfter,
        ...(threads.length > 0 && { threads }),
      }
    }
  }
}

export function registerSearch(server: McpServer, access: SearchAccess) {
  // Without a default the schema requires the channel, so the call is not sent without one.
  const required = channelId.describe("Exact channel ID from list_channels. Required: this conversation has no channel to default to.")
  const shape = defaultChannel(access) ? input.shape
    : { ...input.shape, channel: required as unknown as typeof input.shape.channel }
  server.registerTool(slackToolNames.searchMessages, {
    description: "Search Slack messages and filenames in an accessible channel or thread. Use threadTs for replies to a listed root. To continue even after an empty page, pass nextCursor as cursor or apply nextWindow’s time bounds. Respect retryAfterSeconds.",
    annotations: { readOnlyHint: true },
    inputSchema: shape,
  }, (args, { signal }) => result(() => search(access, args, signal)))
}
