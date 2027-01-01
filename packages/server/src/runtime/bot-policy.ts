import { sharedBot, type Bot, type Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { canUseBot } from "./bot-access.js"
import { botStore } from "../plugins/bots/store.js"
// lifecycle.ts reaches bot storage through this file, which it already imports, so it stays under its size ceiling.
export { botStore }

/**
 * Where a bot session's authority comes from.
 *
 * - `private-chat`: the owner's own chat with their bot.
 * - `owner-thread`: the owner's own non-chat bot session, such as a managed-bot
 *   Slack thread or a bot session the owner opened on the web.
 * - `shared-chat`: a teammate chatting with a bot shared with them.
 * - `automation`: a task chain started by an automation.
 * - `delegated`: any other task chain, such as a task delegated from a
 *   non-bot web session.
 *
 * Tasks take the kind of the bot session that started them, so a worker under
 * an owner thread is `owner-thread` too.
 */
export type BotSessionKind = "private-chat" | "owner-thread" | "shared-chat" | "automation" | "delegated"

/**
 * The one place that decides what a bot session may do.
 *
 * Load the policy once for the session, then ask it about the run's principal
 * (`run.initiatorUserId`, or the relay credential's user). Never re-derive
 * these rules from `isBotChat`, `taskKey` or `parentSessionId` at a call site.
 *
 * ```ts
 * const policy = await BotPolicy.load(store, session)
 * if (session.botId && !policy?.canCallModels(principal)) return forbidden()
 * const mode = policy?.taskMcpMode(principal) ?? "task"
 * ```
 *
 * `load` returns `undefined` when the session has no usable bot: no bot, a
 * disabled bot, a bot the session's user may no longer use, or a session
 * whose bot context cannot be trusted. Treat `undefined` as "no bot authority".
 *
 * Every grant to the owner requires the principal to be the bot's owner, so a
 * teammate steering an owner's session never acts with the owner's tools.
 */
export class BotPolicy {
  private constructor(
    readonly bot: Bot,
    readonly kind: BotSessionKind,
    /** Every session behind this one belongs to this bot, so none of the owner's other bots wrote its work. */
    private readonly ownWork = true,
    /**
     * This session began with work written by someone the bot's automation is
     * shared with, not by the owner. It reaches only what the bot itself holds:
     * its secrets, selected connectors, GitHub App, Slack app and memory. That
     * was recorded when the run started, so it lasts as long as the workspace.
     */
    readonly lentOut = false,
  ) {}

  /**
   * Whether people an automation is shared with may change what it does while
   * it keeps running this bot. They get everything the bot can reach, so its
   * owner must have picked that: a connector list, and the Moyai GitHub App. A
   * bot on every connector or the owner's GitHub account was never lent.
   */
  static lends(bot: Pick<Bot, "mcpAccess" | "githubIdentity">) {
    return Array.isArray(bot.mcpAccess) && bot.githubIdentity === "app"
  }

  // A public session request can supply botId and parentSessionId. Only a
  // server-created chat, an owner-created bot session, or a task chain under
  // one of them establishes bot context.
  static async load(store: Store, session: Session): Promise<BotPolicy | undefined> {
    if (!session.botId) return
    const isRoot = !session.isBotChat && !session.taskKey
    if (isRoot && (session.parentSessionId || session.automationId)) return
    const bot = await botStore(store).getBot(session.botId)
    if (!bot?.enabled || !await canUseBot(store, bot, session.userId, session.teamId)) return
    const owned = bot.ownerId === session.userId
    // Only the owner can open a non-chat session for a bot, in Slack or on the web.
    if (isRoot) return owned ? new BotPolicy(bot, "owner-thread") : undefined
    const chain = await BotPolicy.originOf(store, session)
    if (!chain) return
    const { origin, ownWork } = chain
    const lentOut = await BotPolicy.beganWithOthersWork(store, session)
    // Another member's chat runs the text the workspace saved for a public bot.
    return new BotPolicy(owned ? bot : sharedBot(bot), BotPolicy.classify(origin, owned), ownWork, lentOut)
  }

  /** The bot's own private chat with its owner. */
  get isPrivateChat() {
    return this.kind === "private-chat"
  }

  /** Test services are available only in owner chats and automations. */
  get allowsTestServices() {
    return this.kind === "private-chat" || this.kind === "automation"
  }

  /**
   * Delegating a task to a different bot stays within contexts the owner set
   * up themselves: their chat, their own thread, or their automation, plus
   * task chains under them. The target bot must still belong to the same
   * owner (admitTask checks it), so a shared chat or a task delegated from
   * another user's session never routes work into the owner's other bots.
   */
  get canDelegateAcrossBots() {
    return this.kind === "private-chat" || this.kind === "owner-thread" || (this.kind === "automation" && !this.lentOut)
  }

  /** Reaching agents through the owner's gateway sign-in. Work someone else wrote may only hand a task to its own bot that way. */
  canUseGatewayFor(botId?: string) {
    return this.canDelegateAcrossBots || (this.kind === "automation" && botId === this.bot.id)
  }

  /** The bot's MCP tool selection; `undefined` means every connected tool, which nobody lends. */
  get mcpSelection() {
    return this.lentOut && !Array.isArray(this.bot.mcpAccess) ? [] : this.bot.mcpAccess
  }

  isOwnedBy(principal: string | null | undefined) {
    return !!principal && this.bot.ownerId === principal
  }

  /** The owner is acting in their own chat or thread, or a task under it. */
  isOwnerActing(principal: string | null | undefined) {
    return this.isOwnedBy(principal) && (this.kind === "private-chat" || this.kind === "owner-thread")
  }

  /** Interactive tools: computer, skills, session lookup and the owner's MCP grant. */
  canUseTools(principal: string | null | undefined) {
    return this.isOwnerActing(principal)
  }

  /** Other models through the scripts relay. */
  canCallModels(principal: string | null | undefined) {
    return this.isOwnerActing(principal)
  }

  /** MCP calls. A task-scoped credential for the owner's admitted task turn also qualifies. */
  canUseMcp(principal: string | null | undefined, ownedTaskGrant = false) {
    return this.isOwnerActing(principal) || (ownedTaskGrant && this.isOwnedBy(principal))
  }

  /**
   * The owner's Slack tools (read the thread, post to channels they are in),
   * posted through the bot's own Slack app when it has one. The owner's own bot thread gets
   * the same tools as their other Slack threads; the turn must still be theirs.
   */
  canUseSlackTools(principal: string | null | undefined) {
    return this.isPrivateChat || (this.kind === "owner-thread" && this.isOwnedBy(principal))
  }

  /**
   * Slack tools scoped to the bot's own managed Slack app, for its automation's
   * admitted task turn only. Posts are authored by that app and limited to the
   * channels it is in, never the workspace app or the owner's
   * identity. The caller must still verify the admitted task turn
   * (automationCreator) and the managed app's installation and channel access
   * on every use.
   */
  canUseSlackToolsAsBot(principal: string | null | undefined) {
    return this.kind === "automation" && this.isOwnedBy(principal)
  }

  /**
   * The bot's own secrets: its owner's own chats with it, and its automation's
   * admitted task turn. The caller must have verified that turn
   * (automationCreator). A shared chat, a task from outside those chats, such as
   * one another of the owner's bots handed over, and a later turn in an
   * automation's session never hold them.
   */
  canHoldSecrets(principal: string | null | undefined, admittedAutomation = false) {
    if (admittedAutomation) return this.kind === "automation" && this.isOwnedBy(principal)
    return this.ownWork && this.isOwnerActing(principal)
  }

  /** Image generation stays limited to the private chat. */
  get canGenerateImages() {
    return this.isPrivateChat
  }

  /** Managing gateway MCP servers and skills stays limited to the private chat. */
  get canManageGateway() {
    return this.isPrivateChat
  }

  /** Searching and reading the owner's other sessions stays limited to the private chat. */
  get canSearchSessions() {
    return this.isPrivateChat
  }

  /**
   * Drops gateway credentials this session cannot use, so a runner never holds
   * a token that the relay would refuse. Issue and check from the same policy.
   */
  withholdUnusable<T extends { gatewayImageToken?: string; skills?: { management?: string } }>(access: T): T {
    return {
      ...access,
      ...(!this.canGenerateImages && { gatewayImageToken: undefined }),
      ...(!this.canManageGateway && access.skills && { skills: { ...access.skills, management: undefined } }),
    }
  }

  /**
   * The owner's thread passes the owner's principal to tasks it starts, so
   * workers get the bot-filtered MCP grant and other models. Private-chat
   * children deliberately do not inherit credentials.
   */
  canDelegateOwnerAccess(principal: string | null | undefined) {
    return this.kind === "owner-thread" && this.isOwnerActing(principal)
  }

  /**
   * A timer the owner set from their own chat or thread replays with the
   * owner's access, like a timer in any of their non-bot sessions. The wake
   * itself must still be authorized by the owner's live turn.
   */
  get keepsOwnerAccessOnScheduledWake() {
    return this.kind === "private-chat" || this.kind === "owner-thread"
  }

  /** The gateway grant for an admitted task turn under this bot. */
  taskMcpMode(principal: string | null | undefined): "task" | "owner-task" {
    return this.canDelegateOwnerAccess(principal) ? "owner-task" : "task"
  }

  /**
   * `lentOut`, for a caller that must know even while the bot is archived. A
   * task records it as well as the automation's run, which can be deleted first.
   */
  static async beganWithOthersWork(store: Store, session: Session): Promise<boolean> {
    if (!session.botId || !session.taskKey) return false
    const start = await BotPolicy.openingStart(store, session)
    if (start?.othersWork) return true
    if (session.automationId) {
      // A run with no readable start counts as someone else's. An older server starts
      // one without saying whose work it is, so the automation answers for it.
      return !start || (start.othersWork ?? !!(await store.getAutomation(session.automationId))?.editedBy)
    }
    const parent = session.parentSessionId ? await store.getSession(session.parentSessionId) : null
    return !!parent && BotPolicy.beganWithOthersWork(store, parent)
  }

  /** Which of the owner's bots, and the automations and outcomes that belong to them, a session may see. Someone else's work sees only its own bot. */
  static async botsInSight(store: Store, session: Session) {
    const othersWork = await BotPolicy.beganWithOthersWork(store, session)
    return (botId: string | null) => !othersWork || botId === session.botId
  }

  private static async openingStart(store: Store, session: Session) {
    const opening = session.taskKey ? await store.findRunByOperationKey(session.id, session.taskKey) : null
    return opening ? store.turnStart(session.id, opening.id) : undefined
  }

  // Walk a task chain up to the session that started it. Stop at any parent
  // that belongs to another user or team, or to a bot this user does not own.
  private static async originOf(store: Store, session: Session) {
    let current = session
    let ownWork = true
    const seen = new Set<string>()
    while (!current.isBotChat && current.taskKey && current.parentSessionId && !current.automationId) {
      if (seen.has(current.id)) return
      seen.add(current.id)
      const parent = await store.getSession(current.parentSessionId)
      if (!parent || !parent.botId || parent.userId !== session.userId || parent.teamId !== session.teamId) break
      if (parent.botId !== session.botId) {
        const author = await botStore(store).getBot(parent.botId)
        if (!author?.enabled || author.ownerId !== session.userId) break
      }
      ownWork &&= parent.botId === session.botId
      current = parent
    }
    return { origin: current, ownWork }
  }

  private static classify(origin: Session, owned: boolean): BotSessionKind {
    if (origin.automationId) return owned ? "automation" : "delegated"
    if (origin.isBotChat) return owned ? "private-chat" : "shared-chat"
    if (owned && !origin.taskKey && !origin.parentSessionId) return "owner-thread"
    return "delegated"
  }
}
