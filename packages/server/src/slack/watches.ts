import type { Store } from "../db/store.js"
import type { SecretBox, SenderProfile, WorkspaceMessages } from "../workspace/messages.js"
import type { Admission, SlackRequest } from "./inbox.js"

export interface ChannelWatch {
  owner: { senderId: string; userId: string; teamId: string | null }
  /** The profile link that created the watch. Unlinking or relinking disables it. */
  linkId: string
  prompt?: string
  ts: string
}

export const defaultWatchPrompt =
  "You are this channel’s first responder. Triage the message below and reply in its thread with what you found or fixed."
const promptMax = 4000
const key = (installation: string, channel: string) => `slack:watch:${installation}:${channel}`

// A watch turns every new top-level channel message into a session for the
// watcher, as if they had mentioned the bot on it. It grants nobody else
// anything: authors still steer only through the usual thread permissions.
export class SlackChannelWatches {
  constructor(
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly messages: WorkspaceMessages,
  ) {}

  async get(installation: string, channel: string): Promise<ChannelWatch | undefined> {
    const id = key(installation, channel)
    return this.box.open<ChannelWatch>(id, await this.store.getGatewayGrant(id)) ?? undefined
  }

  /** Applies a /watch or /unwatch command from a linked sender; replies for the requester. */
  async change(request: SlackRequest, sender: SenderProfile, current?: Admission["current"]): Promise<string | undefined> {
    const { installation, channel, ts, command } = request
    if (!command || (command.action !== "watch" && command.action !== "unwatch")) return
    if (command.action === "watch" && command.prompt.length > promptMax) return "Those watch instructions are too long."
    // Slack I/O can overlap an unlink or relink.
    const latest = await this.messages.profile(installation, sender.senderId)
    if (latest?.linkId !== sender.linkId) return
    const id = key(installation, channel)
    let reply: string | undefined
    await this.store.updateGatewayGrant(id, async (raw, tx) => {
      if (await current?.(tx) === false) return raw
      const existing = this.box.open<ChannelWatch>(id, raw)
      // A redelivered or reordered command must not undo a newer change.
      if (existing && Number(existing.ts) >= Number(ts)) return raw
      const owned = existing && existing.owner.senderId === sender.senderId
        && existing.owner.userId === sender.account.userId && existing.owner.teamId === sender.account.teamId
      if (existing && !owned) {
        reply = command.action === "watch"
          ? `<@${existing.owner.senderId}> already watches this channel. Ask them to send \`/unwatch\` here first.`
          : `Only <@${existing.owner.senderId}> can stop this channel’s watch.`
        return raw
      }
      if (command.action === "unwatch") {
        reply = existing
          ? "Stopped watching this channel. New messages no longer start sessions."
          : "This channel isn’t being watched."
        return null
      }
      const watch: ChannelWatch = {
        owner: { senderId: sender.senderId, userId: sender.account.userId, teamId: sender.account.teamId },
        linkId: sender.linkId, ...(command.prompt ? { prompt: command.prompt } : {}), ts,
      }
      reply = (existing ? "Updated this channel’s watch. " :
        "Watching this channel: every new top-level message starts a session for you in its thread. ")
        + (watch.prompt ? `Each one opens with your instructions: “${watch.prompt}”.` : "Each one opens with the default triage instructions.")
        + " Prefix a message with `!aside` to keep me out of it; send `/unwatch` here to stop."
      return this.box.seal(id, watch)
    })
    return reply
  }
}
