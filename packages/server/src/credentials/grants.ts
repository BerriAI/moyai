import type { Run, Session } from "@moyai/shared"
import { findDirectoryUser } from "../auth/accounts.js"
import { PostgresStore, type Store } from "../db/store.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"

export type CredentialGrant = {
  runId: string
  sessionId: string
  userId: string | null
  writerEpoch: number
  sandboxId: string | null
  expires: number
  /** Set on grants that last a whole turn. Short single-use grants never outlive `expires`. */
  renews?: true
}

export function turnGrantExpiry(now = Date.now()) {
  return { expires: now + RUN_CREDENTIAL_TTL_MS, renews: true as const }
}

/**
 * A turn can outlast the credentials sealed when it started. The server extends
 * the run's expiry each time it picks the turn up again, so a grant that renews
 * follows that. Callers still check that the run itself is live.
 */
export async function unexpiredGrant(store: Store, grant: Pick<CredentialGrant, "expires" | "renews"> & { runId: string }, now = Date.now()) {
  if (!Number.isFinite(grant.expires)) return false
  if (grant.expires > now) return true
  return grant.renews === true && store instanceof PostgresStore && await store.getTurnRelayExpiry(grant.runId) > now
}

/**
 * A grant is live only while its run is. A grant on an automation run acts for
 * the automation's creator, so the stored creator is rechecked on every use:
 * losing the automation, the account or the team ends the grant mid-run.
 * `creatorOptional` is for the two grants that hold nothing of the creator's:
 * the service model credential, where the relay checks creator tokens itself,
 * and the orchestration tools, whose child turns are checked on their own.
 */
export async function activeCredentialGrant(store: Store, grant: CredentialGrant, { creatorOptional = false } = {}) {
  if (!grant.sandboxId || !await unexpiredGrant(store, grant)) return
  const [run, session] = await Promise.all([store.getRun(grant.runId), store.getSession(grant.sessionId)])
  if (!run || !session || run.finishedAt || !["running", "waiting_approval"].includes(run.status)
    || run.sessionId !== session.id || session.status === "archived"
    || (run.initiatorUserId ?? null) !== grant.userId || run.writerEpoch !== grant.writerEpoch
    || session.writerEpoch !== grant.writerEpoch || run.sandboxId !== grant.sandboxId
    || session.sandboxId !== grant.sandboxId) return
  if (!creatorOptional && run.initiatorSource === "automation" && !await automationCreator(store, run, session)) return
  // A turn delegated from an automation task turn is rechecked the same way:
  // losing the automation ends its inherited grants too. A delegated child
  // without the automation mark keeps its narrower grant untouched.
  if (!creatorOptional && await revokedDelegatedAutomation(store, run, session)) return
  return { run, session }
}

export function humanRunPrincipal(run: Run) {
  // Connector consent binds the relay to the owner, not a new human turn, and
  // a delegated bot task records its creator without acting as that person.
  return run.initiatorSource === "automation" || run.initiatorSource === "connector" || run.initiatorSource === "delegation"
    ? null : run.initiatorUserId ?? null
}

/**
 * The stored creator of an automation, for its admitted task turn only. The
 * creator comes from the automation record, never webhook data, and must
 * still own the automation and be active in the run's team.
 */
export async function automationCreator(store: Store, run: Run, session: Session) {
  if (run.initiatorSource !== "automation" || !run.initiatorUserId || !session.automationId ||
      run.sessionId !== session.id || session.taskKey !== run.operationKey) return
  const [automation, creator] = await Promise.all([
    store.getAutomation(session.automationId), findDirectoryUser(store, run.initiatorUserId),
  ])
  if (!automation || automation.ownerId !== run.initiatorUserId || session.userId !== automation.ownerId ||
      !creator || creator.disabled || creator.teamId !== session.teamId) return
  return creator
}

/**
 * Whose credentials a run may use. An automation's task turn acts as its
 * creator, with the same GitHub, Slack, skills and secrets as the creator's
 * own turn. A bot's automation stays on the bot's policy and gets none here.
 * Nor does a person writing in a session that began with someone else's work:
 * that work still fills its history and workspace.
 */
export async function runPrincipal(store: Store, run: Run) {
  const person = humanRunPrincipal(run)
  if (run.initiatorSource !== "automation" && !person) return null
  const session = await store.getSession(run.sessionId)
  if (run.initiatorSource !== "automation") {
    // Without its bot, a task session can't say whose work it began with.
    if (!session?.botId || !session.taskKey) return person
    return (await BotPolicy.load(store, session))?.lentOut === false ? person : null
  }
  return session && !session.botId && await automationCreator(store, run, session) ? run.initiatorUserId ?? null : null
}

/**
 * Whose GitHub account a run may use. This is `runPrincipal`, plus one case: a
 * bot's schedule acts as the owner who set it up, so work they moved from the
 * bot's chat to a schedule can still open pull requests. It covers GitHub only.
 * Their Slack, secrets and other tools stay withheld. Runs started by a webhook
 * or an event never qualify, because strangers can write that text, and the
 * server records which kind started the run when it starts.
 */
export async function githubPrincipal(store: Store, run: Run) {
  const principal = await runPrincipal(store, run)
  if (principal || run.initiatorSource !== "automation" || !run.initiatorUserId) return principal
  const session = await store.getSession(run.sessionId)
  if (!session?.botId || !await automationCreator(store, run, session)) return null
  const [bot, start] = await Promise.all([store.getBot(session.botId), store.turnStart(session.id, run.id)])
  return bot?.enabled && bot.ownerId === run.initiatorUserId && bot.githubIdentity !== "app" && start?.ownerSchedule === true && !start.othersWork
    ? run.initiatorUserId : null
}

/**
 * The bot whose own secrets a run holds: the admitted task turn of an
 * automation that still runs that bot, or a turn its owner is behind in their
 * own chat with it. The automation, bot and owner are read again here, so a run
 * that waited while one of them stopped being valid starts without the secrets.
 * `directory` says whether everyone who signs in has an account, so a missing
 * one was removed.
 */
export async function secretsBot(store: Store, run: Run, directory: boolean) {
  const session = await store.getSession(run.sessionId)
  const policy = session && await BotPolicy.load(store, session)
  if (!policy) return null
  const { bot } = policy
  if (run.initiatorSource === "automation") {
    const automation = await automationCreator(store, run, session) && await store.getAutomation(session.automationId!)
    return automation && automation.botId === bot.id && policy.canHoldSecrets(run.initiatorUserId, true) ? bot.id : null
  }
  if (!policy.canHoldSecrets(humanRunPrincipal(run)) || await inheritedTaskScope(store, run)) return null
  // A saved timer can outlast its owner's account.
  const owner = await findDirectoryUser(store, bot.ownerId)
  return (owner ? owner.disabled : directory) ? null : bot.id
}

/**
 * The automation creator behind a background child turn whose grant was
 * delegated from the admitted automation task turn. The automation id comes
 * from the server-recorded task origin, never agent input, and the automation
 * and creator are rechecked on every use, like automationCreator: losing the
 * automation, the account or the team ends the inherited access mid-run.
 */
export async function delegatedAutomationCreator(store: Store, run: Run, session: Session) {
  if (!run.initiatorUserId || run.initiatorSource === "automation" || run.sessionId !== session.id
    || !session.parentSessionId || session.botId || session.taskKey || session.automationId) return
  const start = await store.turnStart(run.sessionId, run.id)
  const origin = start?.taskOrigin as { delegateMcp?: boolean; automationId?: string } | undefined
  if (origin?.delegateMcp !== true || !origin.automationId) return
  const [automation, creator] = await Promise.all([
    store.getAutomation(origin.automationId), findDirectoryUser(store, run.initiatorUserId),
  ])
  if (!automation || automation.ownerId !== run.initiatorUserId || session.userId !== automation.ownerId ||
      !creator || creator.disabled || creator.teamId !== session.teamId) return
  return creator
}

/**
 * True for a marked delegated child turn whose inherited automation grant no
 * longer stands: the server-recorded task origin names an automation, but the
 * per-use recheck (delegatedAutomationCreator) now fails. A turn without the
 * mark holds no creator-backed authority and is never revoked here. Every
 * path that honors the mark (credential grants, the gateway relay, workload
 * identity tokens) must apply this recheck on each use.
 */
export async function revokedDelegatedAutomation(store: Store, run: Run, session: Session) {
  if (run.initiatorSource === "automation" || run.sessionId !== session.id || !session.parentSessionId
    || session.botId || session.taskKey || session.automationId) return false
  const origin = (await store.turnStart(run.sessionId, run.id))?.taskOrigin as { automationId?: string } | undefined
  return !!origin?.automationId && !await delegatedAutomationCreator(store, run, session)
}

/**
 * A background child turn that inherited its parent turn's task-scoped grant
 * (taskOrigin.delegateMcp) carries the owner principal only so its connector
 * token passes the relay's run-initiator check. Owner-bound extras - personal
 * secrets, repositories, GitHub relays - stay withheld, matching what its
 * background parent held. The exception is a grant delegated from an admitted
 * automation task turn: that parent held the creator's full access, so its
 * children keep it, rechecked against the automation on every use.
 */
export async function inheritedTaskScope(store: Store, run: Run) {
  if (!run.initiatorUserId || run.initiatorSource === "automation") return false
  const start = await store.turnStart(run.sessionId, run.id)
  const origin = start?.taskOrigin as { delegateMcp?: boolean; automationId?: string } | undefined
  if (origin?.delegateMcp !== true || start?.background !== true) return false
  if (origin.automationId) {
    const session = await store.getSession(run.sessionId)
    if (session && await delegatedAutomationCreator(store, run, session)) return false
  }
  return true
}
