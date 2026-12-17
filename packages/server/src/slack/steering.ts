import { randomUUID } from "node:crypto"
import { WebAPIPlatformError, type WebClient } from "@slack/web-api"
import type { Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { SignInRequired } from "../gateway/login.js"
import { WorkspaceError, type ConversationRoute, type SecretBox, type SenderProfile, type WorkspaceMessages } from "../workspace/messages.js"
import type { SlackSessionCommands } from "./commands.js"
import type { Admission, SlackRequest } from "./inbox.js"
import { checkMembership, type SlackThreadEvents } from "./thread.js"

type Owner = { senderId: string; userId: string; teamId: string | null }
type Access = { ts: string; id?: string; linkId?: string; ownerLinkId?: string; policyId?: string }
interface Thread {
  owner: Owner
  access: Record<string, Access>
}

function key(installation: string, channel: string, ts: string) {
  return `slack:steering:${installation}:${channel}:${ts}`
}

function sleepKey(installation: string, channel: string, ts: string) {
  return `slack:sleeping:${installation}:${channel}:${ts}`
}

function isOwner(owner: Owner, sender: SenderProfile) {
  return owner.senderId === sender.senderId && owner.userId === sender.account.userId && owner.teamId === sender.account.teamId
}

function permission(thread: Thread, owner: SenderProfile, participant: SenderProfile, ts: string) {
  // Keep the ID used by turns admitted under a per-thread grant before
  // organization steering became the default. Explicit policy changes rotate it.
  const entry = thread.access[participant.senderId]
  if (entry?.id && entry.ownerLinkId === owner.linkId && entry.policyId === owner.policyId
    && entry.linkId === participant.linkId && Number(entry.ts) < Number(ts)) return entry.id
  if (owner.allowOrganization) return owner.policyId
}

// A grant authorizes input to one thread. It never creates a conversation
// binding for the teammate or changes the session's credential principal.
export class SlackSteering {
  constructor(
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly messages: WorkspaceMessages,
    private readonly threads: SlackThreadEvents,
    private readonly client: (installation: string) => Promise<WebClient>,
    private readonly sessionCommands: SlackSessionCommands,
  ) {}

  private async read(id: string) {
    return this.box.open<Thread>(id, await this.store.getGatewayGrant(id))
  }

  private async thread(request: SlackRequest, sender: SenderProfile) {
    const { installation, channel, threadTs, isMention, command } = request
    if (!threadTs) return
    const id = key(installation, channel, threadTs)
    let thread = await this.read(id)
    if (thread) return thread
    const existing = await this.threads.owner(installation, channel, threadTs)
    if (!existing && (!isMention || command || !request.message.text.trim())) return
    // Serialize competing first mentions across replicas before creating a
    // private session. Never silently hand an existing thread to a new author.
    await this.store.updateGatewayGrant(id, async raw => {
      if (raw) {
        thread = this.box.open<Thread>(id, raw)
        return raw
      }
      const { userId, teamId } = sender.account
      thread = { owner: existing ?? { senderId: sender.senderId, userId, teamId }, access: {} }
      return this.box.seal(id, thread)
    })
    return thread
  }

  private async members(installation: string, workspaceId: string, channel: string, owner: string, participant: string) {
    const bot = await this.client(installation)
    // An event's team_id names the receiving installation. Slack Connect
    // can deliver messages here from someone in another organization.
    try {
      const { user } = await bot.users.info({ user: participant })
      if (!user || user.id !== participant || user.team_id !== workspaceId || user.deleted || user.is_stranger
        || user.is_restricted || user.is_ultra_restricted || user.is_bot || user.is_app_user) return false
      await checkMembership(bot, channel, owner, participant)
      return true
    } catch (error) {
      // A temporary lookup failure must leave the inbox or reply available for retry.
      if (error instanceof WorkspaceError && error.statusCode === 403) return false
      if (error instanceof WebAPIPlatformError && ["user_not_found", "channel_not_found", "not_in_channel"].includes(error.data.error)) return false
      throw error
    }
  }

  // A different person's failed renewal must not prompt the requester to sign in.
  private async otherProfile(installation: string, senderId: string) {
    try {
      return await this.messages.profile(installation, senderId)
    } catch (error) {
      if (!(error instanceof SignInRequired)) throw error
    }
  }

  private async change(request: SlackRequest, workspaceId: string, sender: SenderProfile, current?: Admission["current"]) {
    const { installation, channel, threadTs, ts, command } = request
    if (!threadTs || !command || (command.action !== "allow" && command.action !== "revoke")) return
    const { target, action } = command
    if (target === sender.senderId) return "You already own this session."
    if (sender.allowOrganization) return "Anyone in your organization can steer. Switch to Only me in Slack settings to limit access."
    let other: SenderProfile | undefined
    if (action === "allow") {
      if (!await this.members(installation, workspaceId, channel, sender.senderId, target)) {
        return "I couldn’t verify channel membership. Choose a full member of this workspace who’s in this channel."
      }
      other = await this.otherProfile(installation, target)
      if (!other) {
        if (await this.messages.hasProfileBinding(installation, target)) {
          return "Your teammate is linked. Ask them to sign in to Moyai with the same account, then try `allow` again."
        }
        return "Ask your teammate to mention me in this channel and follow the private link to connect or reconnect. Then try `allow` again."
      }
    }
    // Slack I/O can overlap a withdrawal, unlink, or a change in policy.
    const latest = await this.messages.profile(installation, sender.senderId)
    if (latest?.linkId !== sender.linkId || latest.policyId !== sender.policyId) return
    const id = key(installation, channel, threadTs)
    let changed = false
    await this.store.updateGatewayGrant(id, async (raw, tx) => {
      if (await current?.(tx) === false) return raw
      const thread = this.box.open<Thread>(id, raw)
      if (!thread || !isOwner(thread.owner, sender) || Number(thread.access[target]?.ts) >= Number(ts)) return raw
      thread.access[target] = other
        ? { ts, id: randomUUID(), linkId: other.linkId, ownerLinkId: sender.linkId, policyId: sender.policyId }
        : { ts }
      changed = true
      return this.box.seal(id, thread)
    })
    if (!changed) return
    return other
      ? `<@${target}> can now steer this thread using your session. Reply with \`@Moyai revoke @teammate\` to remove access.`
      : `<@${target}> can no longer steer this thread.`
  }

  /** The thread's /sleep record, stored outside the thread grant so a nap never rotates access. */
  private async sleeping(installation: string, channel: string, threadTs: string) {
    const id = sleepKey(installation, channel, threadTs)
    return this.box.open<{ ts: string; asleep: boolean }>(id, await this.store.getGatewayGrant(id))
  }

  /** Silence only replies sent after the nap began; a reply reordered across /sleep still counts. */
  private napping(record: { ts: string; asleep: boolean } | null | undefined, ts: string) {
    return record?.asleep === true && Number(record.ts) < Number(ts)
  }

  // Flips the thread's sleep state. Any newer message advances the stored
  // timestamp, even without a state change, so an out-of-order delivery
  // cannot revive a state a later message already confirmed or replaced.
  private async toggleSleep(request: Pick<SlackRequest, "installation" | "channel" | "threadTs" | "ts">, asleep: boolean, current?: Admission["current"]) {
    const { installation, channel, threadTs, ts } = request
    if (!threadTs) return
    const id = sleepKey(installation, channel, threadTs)
    let state: { changed: boolean; asleep: boolean } | undefined
    await this.store.updateGatewayGrant(id, async (raw, tx) => {
      if (await current?.(tx) === false) return raw
      const existing = this.box.open<{ ts: string; asleep: boolean }>(id, raw)
      if (Number(existing?.ts) >= Number(ts)) {
        state = { changed: false, asleep: existing!.asleep }
        return raw
      }
      state = { changed: (existing?.asleep ?? false) !== asleep, asleep }
      return this.box.seal(id, { ts, asleep })
    })
    return state
  }

  private async setSleep(request: SlackRequest, asleep: boolean, current?: Admission["current"]) {
    const state = await this.toggleSleep(request, asleep, current)
    if (!state) return
    if (state.changed) {
      return state.asleep ? "Going quiet in this thread: I’ll ignore plain replies until someone mentions me or sends `/wake`."
        : "I’m awake and replying in this thread again."
    }
    // Report the state that actually holds, which a newer message may have set.
    return state.asleep ? "Already quiet in this thread. Mention me or send `/wake` to wake me."
      : "I wasn’t asleep in this thread."
  }

  async route(request: SlackRequest, workspaceId: string, sender: SenderProfile, current?: Admission["current"]): Promise<ConversationRoute | string | undefined> {
    const { installation, isMention, command, threadTs, ts, channel } = request
    if (command?.action === "help") {
      const usage = await this.sessionCommands.prepare(request, sender)?.configure()
      return typeof usage === "string" ? usage : undefined
    }
    const chatCommand = !command && this.sessionCommands.isChatCommand(request.message.text)
    const steers = command?.action === "allow" || command?.action === "revoke"
    const sleeps = command?.action === "sleep" || command?.action === "wake"
    const thread = await this.thread(request, sender)
    if (!thread || !threadTs) {
      if (command) return "Start a session in this thread first."
      // A mention without text never opens a thread; answer instead of staying silent.
      if (isMention && !request.message.text.trim()) return "Send a text prompt to start a task."
      return
    }
    if (isOwner(thread.owner, sender)) {
      if (steers) return this.change(request, workspaceId, sender, current)
      if (sleeps) return this.setSleep(request, command!.action === "sleep", current)
      if (this.napping(await this.sleeping(installation, channel, threadTs), ts)) {
        // Explicit slash commands still work while asleep; plain replies stay silent.
        if (!isMention && !command) return
        if (isMention) await this.toggleSleep(request, false, current)
      }
      return { owner: sender, ...this.sessionCommands.prepare(request, sender, current) }
    }
    if (command?.action === "feedback") {
      // Anyone linked in the thread can report; the session itself is untouched.
      const owner = await this.otherProfile(installation, thread.owner.senderId)
      if (!owner || !isOwner(thread.owner, owner)) return "The owner needs to reconnect this session."
      const session = await this.messages.conversationSession(
        installation, owner.senderId, owner.account.userId, `${channel}:${threadTs}`,
      )
      if (!session) return "Start a session in this thread first."
      return this.sessionCommands.recordFeedback(session, command.expectations, request)
    }
    if ((command || chatCommand) && !sleeps) {
      return steers ? "Only the session owner can change who can steer."
        : "Only the session owner can change the agent or model."
    }
    const owner = await this.otherProfile(installation, thread.owner.senderId)
    if (!owner || !isOwner(thread.owner, owner)) {
      if (!isMention) return
      if (!owner && await this.messages.hasProfileBinding(installation, thread.owner.senderId)) {
        return "The session owner needs to sign in to Moyai again."
      }
      return "The owner needs to reconnect this session."
    }
    const permissionId = permission(thread, owner, sender, ts)
    if (!permissionId) {
      if (isMention) return `You can’t steer <@${owner.senderId}>’s session. Ask them to reply with \`@Moyai allow @yourname\` in this thread.`
      return
    }
    // Anyone who may steer may also quiet or wake the thread, under the same
    // membership screen a steered turn would pass.
    if (sleeps) {
      if (!await this.members(installation, workspaceId, channel, owner.senderId, sender.senderId)) {
        if (isMention) return `You can’t steer <@${owner.senderId}>’s session. Ask them to reply with \`@Moyai allow @yourname\` in this thread.`
        return
      }
      return this.setSleep(request, command!.action === "sleep", current)
    }
    if (this.napping(await this.sleeping(installation, channel, threadTs), ts)) {
      if (!isMention) return
      await this.toggleSleep(request, false, current)
    }
    const source = { ownerId: owner.senderId, participantLinkId: sender.linkId, permissionId, threadTs }
    const participant = { ...source, channel, ts, senderId: sender.senderId, linkId: owner.linkId }
    return {
      owner, source,
      allowed: () => this.authorized(installation, workspaceId, owner.account, participant),
      beforeSubmit: runId => this.join(runId, participant),
    }
  }

  // A live steer does not rotate the runner's turn token. Narrow its Slack
  // audience first, even if the adapter response is lost. Run cleanup owns
  // these records along with the other Slack turn receipts.
  private async join(runId: string, participant: Record<string, string>) {
    const id = `slack:turn:${runId}:participant:${participant.ts}`
    await this.store.updateGatewayGrant(id, async raw => raw ?? this.box.seal(id, participant))
    return () => this.store.updateGatewayGrant(id, async () => null)
  }

  async participants(runId: string) {
    const rows = await this.store.listGatewayGrants(`slack:turn:${runId}:participant:`)
    return rows.map(row => this.box.open<Record<string, string>>(row.key, row.encrypted))
  }

  async authorized(
    installation: string, workspaceId: string, session: Pick<Session, "userId" | "teamId">, source: Record<string, string>,
    checked?: Set<string>,
  ) {
    const { channel, threadTs, ownerId, senderId, ts } = source
    if (!ownerId || !threadTs || !senderId || !channel || !ts) return false
    if (!checked?.has(senderId)) {
      if (!await this.members(installation, workspaceId, channel, ownerId, senderId)) return false
      checked?.add(senderId)
    }
    const [owner, participant, thread] = await Promise.all([
      this.messages.profile(installation, ownerId), this.messages.profile(installation, senderId),
      this.read(key(installation, channel, threadTs)),
    ])
    if (!owner || !participant || !thread || !isOwner(thread.owner, owner)
      || session.userId !== owner.account.userId || session.teamId !== owner.account.teamId
      || owner.linkId !== source.linkId || participant.linkId !== source.participantLinkId
      || !source.permissionId || permission(thread, owner, participant, ts) !== source.permissionId) return false
    return true
  }
}
