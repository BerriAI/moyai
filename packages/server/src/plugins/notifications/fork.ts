import { createHash } from "node:crypto"
import type { CommentPayload, Session, SessionEventKind } from "@moyai/shared"
import { findDirectoryUser } from "../../auth/accounts.js"
import type { AuthUser } from "../../auth/auth.js"
import type { Store } from "../../db/store.js"
import { transcriptKinds, type SessionOrchestrator } from "../../runtime/lifecycle.js"
import { CommentRefused, personId, preview } from "./comments.js"
import { notificationStore } from "./store.js"

// What a harness switch copies, and the comments between people, which are why the fork exists. Not the owner's
// earlier switches, which point at other sessions of theirs.
const forkKinds: readonly SessionEventKind[] = [...transcriptKinds.filter(kind => kind !== "harness_switched"), "comment"]

/**
 * Gives someone asked into a session one of their own that starts from a comment that asked people in.
 *
 * The fork is an ordinary session of theirs: their team, their default project and their own choice of agent.
 * It is linked to the owner's session the way a harness switch links its two sessions, so its first turn is
 * handed the copied conversation. It starts in a new workspace. Nothing is written to the owner's session.
 */
export async function forkFromComment(
  store: Store, orchestrator: Pick<SessionOrchestrator, "createSession" | "listHarnesses">, user: AuthUser, source: Session,
  input: { seq: number; operationKey: string },
): Promise<Session> {
  const me = await personId(store, user)
  if (source.userId === user.id || !await notificationStore(store).isAsked(source.id, me)) {
    throw new CommentRefused("Only someone asked into a session can fork it.", 403)
  }
  if (source.incognito || source.botId || source.taskKey) throw new CommentRefused("Session not found", 404)
  const [comment] = await store.listEvents(source.id, input.seq - 1, 1, input.seq)
  const asking = comment?.kind === "comment" ? comment.payload as Partial<CommentPayload> : undefined
  if (!asking?.people?.length) throw new CommentRefused("Fork from a message that asked people in.")

  const owner = await findDirectoryUser(store, source.userId)
  const ownerName = owner?.name || owner?.email || "a teammate"
  const harnessName = orchestrator.listHarnesses().find(harness => harness.id === source.harnessId)?.name ?? source.harnessId
  const key = createHash("sha256").update(JSON.stringify([source.id, me, input.seq, input.operationKey])).digest("hex")
  const fork = await orchestrator.createSession({
    // A request sent again finds the session its first try made.
    conversation: { key: `fork:${key}` },
    userId: user.id, teamId: user.teamId, isAdmin: user.role === "admin",
    title: source.title,
    folderId: (await store.listFolders(user.id)).find(folder => folder.isDefault)?.id,
    linkedFromSessionId: source.id,
  })
  try {
    await store.withSession(source.id, async (tx, current) => {
      // Checked again with the session locked, as a reply is, so a fork cannot be taken after its maker was removed.
      if (current.incognito || !await notificationStore(tx).isAsked(source.id, me)) throw new CommentRefused("Session not found", 404)
      if ((await tx.getSession(fork.id))?.latestEventSeq) return
      await tx.copyTranscript({ ...current, latestEventSeq: input.seq }, fork.id, forkKinds, harnessName)
      // The agent is handed status lines and not comments, so this line is how it learns what was asked.
      await tx.appendEvent(fork.id, null, "status", {
        message: `Forked from ${ownerName}’s session “${source.title}”. ${asking.author?.name || ownerName} asked: “${preview(asking.text ?? "")}”`,
      })
    })
  } catch (error) {
    // A fork that got nothing is not left in the person's list.
    await store.withSession(fork.id, async (tx, current) => {
      if (!current.latestEventSeq) await tx.deleteSession(fork.id)
    }).catch(() => {})
    throw error
  }
  return (await store.getSession(fork.id))!
}
