import { randomUUID } from "node:crypto"
import { WebAPIPlatformError, type WebClient } from "@slack/web-api"
import type { Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { SignInRequired } from "../gateway/login.js"
import { ownerSignIn, WorkspaceError, type ConversationRoute, type SecretBox, type SenderProfile, type WorkspaceContext, type WorkspaceMessages } from "../workspace/messages.js"
import { nothingRunning, opensSession, slackCommandHelp, type SlackSessionCommands } from "./commands.js"
import { mentionReorderMs, type Admission, type SlackRequest } from "./inbox.js"
import { checkMembership, localTeammate, type SlackThread, type SlackThreadEvents } from "./thread.js"

type Owner = { senderId: string; userId: string; teamId: string | null }
type Access = { ts: string; id?: string; linkId?: string; ownerLinkId?: string; policyId?: string }
interface Thread {
  owner: Owner
  access: Record<string, Access>
  sleptAt?: string
  resumeTags?: string[]
}

function key(installation: string, channel: string, ts: string) {
  return `slack:steering:${installation}:${channel}:${ts}`
}

function isAsleep(thread: Thread | null | undefined) {
  return !!thread?.sleptAt && !thread.resumeTags?.length
}

function ignoresReply(thread: Thread | null | undefined, ts: string) {
  return isAsleep(thread) || (!!thread?.sleptAt && Number(ts) <= Number(thread.resumeTags?.[0]))
}

// Slack can deliver a sleep after several later tags. Keep the first tag
// after the latest sleep plus recent tags covering Slack's retry window.
function applyMention(thread: Thread, ts: string, sleep: boolean) {
  if (thread.sleptAt && Number(ts) <= Number(thread.sleptAt)) return
  const tags = thread.resumeTags ?? []
  if (sleep) {
    thread.sleptAt = ts
    thread.resumeTags = tags.filter(tag => Number(tag) > Number(ts))
    return
  }
  if (tags.includes(ts)) return
  tags.push(ts)
  tags.sort((a, b) => Number(a) - Number(b))
  const cutoff = Number(tags.at(-1)) - mentionReorderMs / 1000
  thread.resumeTags = tags.filter((tag, i) => i === 0 || Number(tag) >= cutoff)
}

function isOwner(owner: Owner, sender: SenderProfile) {
  return owner.senderId === sender.senderId && owner.userId === sender.account.userId && owner.teamId === sender.account.teamId
}

type Permitted = Pick<SenderProfile, "senderId" | "linkId" | "policyId" | "allowOrganization">

function permission(thread: Thread, owner: Permitted, participant: Permitted, ts: string) {
  // Keep the ID used by turns admitted under a per-thread grant before
  // organization steering became the default. Explicit policy changes rotate it.
  const entry = thread.access[participant.senderId]
  if (entry?.id && entry.ownerLinkId === owner.linkId && entry.policyId === owner.policyId
    && entry.linkId === participant.linkId && Number(entry.ts) < Number(ts)) return entry.id
  if (owner.allowOrganization) return owner.policyId
}

const memberTtlMs = 60_000
const nonMemberTtlMs = 5_000

// A grant authorizes input to one thread, not access to the owner's credentials.
export class SlackSteering {
  private readonly recentMembers = new Map<string, { checkedAt: number; until: number; member: Promise<boolean> }>()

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

  private async thread(request: SlackRequest, sender: SenderProfile, validateOpening?: () => Promise<object | string>) {
    const { installation, channel, threadTs, isMention, command } = request
    if (!threadTs) return
    const id = key(installation, channel, threadTs)
    let thread = await this.read(id)
    if (thread) return thread
    const existing = await this.threads.owner(installation, channel, threadTs)
    // A mentioned /model, /agent or /profile opens a session; other commands need one first.
    if (!existing && (!isMention || (command && !opensSession(command)) || !request.message.text.trim())) return
    // Refused setup commands must not reserve an unowned thread.
    if (!existing && validateOpening) {
      const selection = await validateOpening()
      if (typeof selection === "string") return selection
    }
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
      if (!await localTeammate(bot, workspaceId, participant)) return false
      await checkMembership(bot, channel, owner, participant)
      return true
    } catch (error) {
      // A temporary lookup failure must leave the inbox or reply available for retry.
      if (error instanceof WorkspaceError && error.statusCode === 403) return false
      if (error instanceof WebAPIPlatformError && ["user_not_found", "channel_not_found", "not_in_channel"].includes(error.data.error)) return false
      throw error
    }
  }

  // Opening a session in the web app makes many requests at once. Posts and turns never use this cache.
  private async recentMember(
    installation: string, workspaceId: string, channel: string, owner: string, participant: string, maxAgeMs = Infinity,
  ) {
    const id = JSON.stringify([installation, workspaceId, channel, owner, participant])
    const now = Date.now()
    for (const [key, { until }] of this.recentMembers) if (until <= now) this.recentMembers.delete(key)
    const cached = this.recentMembers.get(id)
    // A check in progress is as fresh as a new one.
    if (cached && now - cached.checkedAt <= maxAgeMs) return cached.member
    const entry = { checkedAt: Infinity, until: Infinity, member: this.members(installation, workspaceId, channel, owner, participant) }
    this.recentMembers.set(id, entry)
    try {
      const member = await entry.member
      entry.checkedAt = Date.now()
      entry.until = entry.checkedAt + (member ? memberTtlMs : nonMemberTtlMs)
      return member
    } catch (error) {
      // A failed recheck says nothing new, so an earlier answer keeps the time it has left.
      if (this.recentMembers.get(id) === entry) {
        if (cached && cached.until > Date.now()) this.recentMembers.set(id, cached)
        else this.recentMembers.delete(id)
      }
      throw error
    }
  }

  /** Whether a linked teammate may open this thread's session in Moyai: the same people who may steer it by replying. */
  async mayJoin(
    { installation, workspaceId, channel, threadTs, senderId }: SlackThread,
    session: Pick<Session, "userId" | "teamId">, participant: Permitted, { fresh = false, maxAgeMs }: { fresh?: boolean; maxAgeMs?: number } = {},
  ) {
    if (!threadTs || channel.startsWith("D")) return false
    const [owner, saved] = await Promise.all([
      this.messages.storedLinkedSender(installation, session, senderId), this.read(key(installation, channel, threadTs)),
    ])
    const expected = { senderId, userId: session.userId, teamId: session.teamId }
    if (!owner || (saved && (saved.owner.senderId !== senderId || saved.owner.userId !== session.userId
      || saved.owner.teamId !== session.teamId))) return false
    if (!permission(saved ?? { owner: expected, access: {} }, owner, participant, String(Date.now() / 1000))) return false
    return fresh ? this.members(installation, workspaceId, channel, senderId, participant.senderId)
      : this.recentMember(installation, workspaceId, channel, senderId, participant.senderId, maxAgeMs)
  }

  /** Whether the owner lets anyone besides themselves open this thread's session: their organization, or someone they let into this thread. */
  async sharedWithOthers({ installation, channel, threadTs, senderId }: SlackThread, session: Pick<Session, "userId" | "teamId">) {
    if (!threadTs || channel.startsWith("D")) return false
    const [owner, saved] = await Promise.all([
      this.messages.storedLinkedSender(installation, session, senderId), this.read(key(installation, channel, threadTs)),
    ])
    if (!owner || (saved && (saved.owner.senderId !== senderId || saved.owner.userId !== session.userId
      || saved.owner.teamId !== session.teamId))) return false
    if (owner.allowOrganization) return true
    // A grant counts only while it still lets its person in: made under the owner's current link and policy, to the
    // Slack link that person still has. Read from what is stored, as opening a session is, so nobody's sign-in is renewed.
    for (const [participantId, entry] of Object.entries(saved?.access ?? {})) {
      if (!entry.id || entry.ownerLinkId !== owner.linkId || entry.policyId !== owner.policyId) continue
      if (await this.messages.profileId(installation, participantId) === entry.linkId) return true
    }
    return false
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

  // Sleep sends no reply; a 💤 reaction on the sleep message confirms the thread is muted.
  private async confirmSleep(request: SlackRequest) {
    const { installation, channel, ts } = request
    try {
      const bot = await this.client(installation)
      await bot.reactions.add({ channel, timestamp: ts, name: "zzz" })
    } catch (error) {
      // Installations predating reactions:write, and Slack's redelivered events
      // (already_reacted), must still mute the thread silently.
      if (!(error instanceof WebAPIPlatformError)) throw error
    }
  }

  async asleep(installation: string, channel: string, threadTs?: string) {
    if (!threadTs || channel.startsWith("D")) return false
    return isAsleep(await this.read(key(installation, channel, threadTs)))
  }

  async ignoresReply(request: SlackRequest) {
    const { installation, channel, threadTs, ts } = request
    return !!threadTs && ignoresReply(await this.read(key(installation, channel, threadTs)), ts)
  }

  // Only the latest authorized mention controls replies, even if Slack delivers it first.
  private async recordMention(
    request: SlackRequest, current?: Admission["current"],
    grant?: { owner: SenderProfile; sender: SenderProfile; permissionId: string },
  ): Promise<boolean | "admission_blocked"> {
    const { installation, channel, threadTs, ts, isMention, command } = request
    if (!isMention || !threadTs || threadTs === ts) return true
    const id = key(installation, channel, threadTs)
    let allowed: boolean | "admission_blocked" = false
    await this.store.updateGatewayGrant(id, async (raw, tx) => {
      if (await current?.(tx) === false) {
        allowed = "admission_blocked"
        return raw
      }
      const thread = this.box.open<Thread>(id, raw)
      if (!thread) return raw
      if (grant) {
        const { owner, sender, permissionId } = grant
        if (!isOwner(thread.owner, owner) || permission(thread, owner, sender, ts) !== permissionId) return raw
        // Membership I/O may overlap a revoke, unlink or policy change.
        for (const profile of [owner, sender].sort((a, b) => a.senderId.localeCompare(b.senderId))) {
          if (!await this.messages.profileUnchanged(tx, installation, profile)) return raw
        }
      }
      allowed = true
      applyMention(thread, ts, command?.action === "sleep")
      return this.box.seal(id, thread)
    })
    return allowed
  }

  async route(request: SlackRequest, workspaceId: string, sender: SenderProfile, current?: Admission["current"],
    onDecision?: WorkspaceContext["onDecision"]): Promise<ConversationRoute | string | undefined> {
    const { installation, isMention, command, threadTs, ts, channel } = request
    // An agent-authored opening (start_thread) is a prompt, never a command:
    // "use sonnet" written by a model must not change the requester's settings.
    const chatCommand = !command && !request.agentAuthored && this.sessionCommands.isChatCommand(request.message.text)
    const steers = command?.action === "allow" || command?.action === "revoke"
    const prepared = request.agentAuthored ? undefined : this.sessionCommands.prepare(request, sender, current)
    const thread = await this.thread(request, sender, prepared?.validateOpening)
    if (typeof thread === "string") return thread
    if (!thread || !threadTs) {
      if (command?.action === "help") return slackCommandHelp
      if (command?.action === "stop") return nothingRunning
      if (command) {
        return opensSession(command)
          ? "Start a session in this thread first, or mention me with the command (like `@Moyai !model`) to start one."
          : "Start a session in this thread first."
      }
      return
    }
    // A muted thread can still have a task running, so Slack's stop button keeps working there.
    const stopButton = command?.action === "stop" && command.button
    if (!isMention && !stopButton && ignoresReply(thread, ts)) return onDecision?.("thread_muted", "ignored")
    if (!isMention && command?.action === "help") return slackCommandHelp
    if (isOwner(thread.owner, sender)) {
      const recorded = await this.recordMention(request, current)
      if (command?.action === "sleep") {
        if (recorded === true) await this.confirmSleep(request)
        return
      }
      if (command?.action === "help") return slackCommandHelp
      if (command?.action === "stop") return this.sessionCommands.stop(request, sender, `${channel}:${threadTs}`)
      if (steers) return this.change(request, workspaceId, sender, current)
      return { owner: sender, ...prepared }
    }
    const denied = `You can’t steer <@${thread.owner.senderId}>’s session. Ask them to reply with \`@Moyai allow @yourname\` in this thread.`
    let owner: SenderProfile | undefined
    let permissionId: string | undefined
    try {
      owner = await this.otherProfile(installation, thread.owner.senderId)
      if (owner && isOwner(thread.owner, owner)) permissionId = permission(thread, owner, sender, ts)
      // Commands return before the normal turn membership check.
      if (isMention && (command || chatCommand)) {
        const canSteer = owner && permissionId
          && await this.members(installation, workspaceId, channel, owner.senderId, sender.senderId)
          && await this.recordMention(request, current, { owner, sender, permissionId }) === true
        if (command?.action === "sleep") {
          if (!canSteer) return denied
          await this.confirmSleep(request)
          return
        }
      }
    } catch (error) {
      // Help remains available even when the separate permission check fails.
      if (command?.action !== "help") throw error
    }
    if (command?.action === "help") return slackCommandHelp
    if (command?.action === "feedback") {
      // Anyone linked in the thread can report; the session itself is untouched.
      if (!owner || !isOwner(thread.owner, owner)) return "The owner needs to reconnect this session."
      const session = await this.messages.conversationSession(
        installation, owner.senderId, owner.account.userId, `${channel}:${threadTs}`,
      )
      if (!session) return "Start a session in this thread first."
      return this.sessionCommands.sendFeedback(session, command.expectations, sender, request)
    }
    if (command?.action === "pin") {
      // Anyone who may open this session can keep it in their own sidebar.
      if (!owner || !isOwner(thread.owner, owner)) return "The owner needs to reconnect this session."
      if (!permissionId || !await this.members(installation, workspaceId, channel, owner.senderId, sender.senderId)) return denied
      const session = await this.messages.conversationSession(
        installation, owner.senderId, owner.account.userId, `${channel}:${threadTs}`,
      )
      return session ? this.sessionCommands.pin(session, sender, command.pinned) : "Start a session in this thread first."
    }
    if (command?.action === "stop") {
      if (!owner || !isOwner(thread.owner, owner)) return "The owner needs to reconnect this session."
      const source = { channel, threadTs, ts, ownerId: owner.senderId, linkId: owner.linkId, senderId: sender.senderId, participantLinkId: sender.linkId }
      if (!permissionId || !await this.authorized(installation, workspaceId, owner.account, { ...source, permissionId })) return denied
      return this.sessionCommands.stop(request, owner, `${channel}:${threadTs}`)
    }
    if (command || chatCommand) {
      return steers ? "Only the session owner can change who can steer."
        : "Only the session owner can change the harness or model."
    }
    if (!owner || !isOwner(thread.owner, owner)) {
      if (!isMention) return
      if (!owner && await this.messages.hasProfileBinding(installation, thread.owner.senderId)) {
        onDecision?.("needs_sign_in", "notice_pending")
        return ownerSignIn
      }
      return "The owner needs to reconnect this session."
    }
    if (!permissionId) {
      onDecision?.("not_allowed_to_steer", isMention ? "notice_pending" : "ignored")
      return isMention ? denied : undefined
    }
    const source = { ownerId: owner.senderId, participantLinkId: sender.linkId, permissionId, threadTs }
    const participant = { ...source, channel, ts, senderId: sender.senderId, linkId: owner.linkId }
    return {
      owner, source,
      allowed: async () => {
        if (!await this.authorized(installation, workspaceId, owner.account, participant)) return false
        return this.recordMention(request, current, { owner, sender, permissionId })
      },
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

  async anonymousAuthorized(
    installation: string, workspaceId: string, session: Pick<Session, "userId" | "teamId">, source: Record<string, string>,
    phase: "admission" | "delivery",
  ) {
    const { channel, threadTs, ownerId, senderId, ts, linkId, ownerPolicyId } = source
    if (source.anonymousRoute !== "true" || !ownerId || !senderId || ownerId === senderId ||
      !channel || !threadTs || !ts || ts === threadTs || !linkId || !ownerPolicyId) return false
    if (!await this.members(installation, workspaceId, channel, ownerId, senderId)) return false
    const [thread, owner] = await Promise.all([
      this.read(key(installation, channel, threadTs)),
      this.otherProfile(installation, ownerId),
    ])
    return !!thread && !!owner && isOwner(thread.owner, owner) &&
      session.userId === owner.account.userId && session.teamId === owner.account.teamId &&
      owner.linkId === linkId && owner.policyId === ownerPolicyId && owner.allowOrganization &&
      !thread.access[senderId] && (phase === "delivery" || !ignoresReply(thread, ts))
  }

  async anonymousRoute(request: SlackRequest, workspaceId: string): Promise<ConversationRoute | undefined> {
    const { installation, channel, threadTs, ts, userId } = request
    if (!threadTs || threadTs === ts || request.command || this.sessionCommands.isChatCommand(request.message.text)) return
    const id = key(installation, channel, threadTs)
    const thread = await this.read(id)
    if (!thread || ignoresReply(thread, ts) || thread.owner.senderId === userId || thread.access[userId]) return
    const owner = await this.otherProfile(installation, thread.owner.senderId)
    if (!owner || !isOwner(thread.owner, owner) || !owner.allowOrganization) return
    const source = { ownerId: owner.senderId, anonymousRoute: "true", ownerPolicyId: owner.policyId }
    const allowed = () => this.anonymousAuthorized(installation, workspaceId, owner.account, {
      ...source, channel, threadTs, ts, senderId: userId, linkId: owner.linkId,
    }, "admission")
    if (!await allowed()) return
    return { owner, source, allowed }
  }
}
