import assert from "node:assert/strict"
import test from "node:test"
import "fake-indexeddb/auto"
import { IDBFactory } from "fake-indexeddb"
import type { Run, Session, SessionEvent } from "@moyai/shared"
import { applySavedChange, applySessionRevision, applySubmittedRun, coalesceSessionRefresh, fromSlack, initializeSessionChoice, keepSessionChoice, messageModel, openCreatedSession, openSessionTranscript, refreshSessionSnapshot, rememberedSessionRow, SessionTranscriptCache } from "../src/sessionTranscript"
import { slackTimeline } from "../src/components/slackTimeline"
import { selectCompactionStartedAt, type SessionTimeline } from "../src/components/sessionTimeline"
import { computeFollowUpRuns } from "../src/sessionQueue"
import { profileAfterDraftCreation, type AppliedProfile } from "../src/modelSelection"
import { DeviceSessions, keptOnDevice } from "../src/deviceSessions"

interface Detail { session: { id: string } & Partial<Session>; events: SessionEvent[]; runs: Run[]; approvals: never[] }
interface Subscription {
  id: string
  afterSeq: number
  closed: boolean
  emit: (evt: SessionEvent) => void
}

function message(sessionId: string, seq: number, text = `${sessionId}-${seq}`): SessionEvent {
  return {
    id: `${sessionId}-event-${seq}`, seq, sessionId, runId: null, kind: "user_message",
    payload: { text }, createdAt: new Date(0).toISOString(),
  }
}

const texts = (timeline: SessionTimeline) =>
  timeline.items.map(item => item.kind === "message" ? item.text : item.id)
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

// A stand-in for the API and SSE endpoint, with App's real timeline model on top.
function harness(server: Record<string, SessionEvent[]>, onEvent?: (event: SessionEvent) => void, onMissingRuns?: () => void) {
  const requests: { id: string; metadataOnly: boolean }[] = []
  const subscriptions: Subscription[] = []
  const log: string[] = []
  const timelines: SessionTimeline[] = []
  const loaded: Detail[] = []
  const accepted: number[] = []
  const frames = new Map<number, () => void>()
  const runs: Record<string, Run[]> = {}
  // What the server says about each session besides its id, and the sessions it refuses.
  const sessions: Record<string, Partial<Session>> = {}
  const refused: Record<string, Error> = {}
  const errors: Error[] = []
  const revision = { issued: { current: 0 }, applied: { current: 0 } }
  let nextFrame = 1
  let gate: Promise<void> | undefined

  const open = (id: string, cache: SessionTranscriptCache, initial?: Detail, onLoaded?: (detail: Detail) => void, onRemembered?: () => boolean | Promise<void>) => openSessionTranscript<Detail>({
    id, cache, initial, revision, onRemembered,
    // As App does: the device keeps a transcript only when the server's session allows it.
    keep: detail => keptOnDevice(detail.session),
    getSession: async (sessionId, metadataOnly) => {
      requests.push({ id: sessionId, metadataOnly })
      await gate
      if (refused[sessionId]) throw refused[sessionId]
      const sessionRuns = runs[sessionId] ?? []
      return {
        // The session row names its last event, as the server's does.
        session: { id: sessionId, latestEventSeq: server[sessionId].at(-1)?.seq ?? 0, ...sessions[sessionId] },
        events: metadataOnly ? [] : [...server[sessionId]],
        runs: metadataOnly ? sessionRuns.filter(run => !run.finishedAt) : sessionRuns, approvals: [],
      }
    },
    subscribe: (sessionId, afterSeq, onEvent) => {
      log.push(`subscribe:${sessionId}:${afterSeq}`)
      const sub: Subscription = { id: sessionId, afterSeq, closed: false, emit: onEvent }
      subscriptions.push(sub)
      return () => { sub.closed = true }
    },
    requestFrame: callback => { frames.set(nextFrame, callback); return nextFrame++ },
    cancelFrame: handle => { frames.delete(handle) },
    onLoaded: detail => { loaded.push(detail); log.push(`loaded:${detail.session.id}`); onLoaded?.(detail) },
    onMissingRuns,
    onTimeline: timeline => { timelines.push(timeline); log.push(`timeline:${texts(timeline).length}`) },
    onEvent: evt => { accepted.push(evt.seq); onEvent?.(evt) },
    onReconnect: () => { log.push("reconnect") },
    onError: error => {
      if (!refused[id]) throw error
      errors.push(error)
    },
  })
  // The server replays everything after the cursor, as GET /events?afterSeq= does.
  const replay = (sub: Subscription, ...extra: SessionEvent[]) => {
    for (const evt of [...extra, ...server[sub.id].filter(e => e.seq > sub.afterSeq)]) sub.emit(evt)
  }
  const flushFrames = () => {
    for (const [handle, callback] of [...frames]) { frames.delete(handle); callback() }
  }
  return {
    open, replay, flushFrames, requests, subscriptions, log, timelines, loaded, accepted, frames, runs, revision, sessions, refused, errors,
    hold() { let release!: () => void; gate = new Promise(resolve => { release = resolve }); return () => { gate = undefined; release() } },
  }
}

test("ordered stream events settle queue badges across stale metadata, reconnect and navigation", async () => {
  const cache = new SessionTranscriptCache()
  const event = (seq: number, status: string): SessionEvent => ({
    ...message("A", seq), runId: "queued", kind: "status", payload: { status },
  })
  const server: Record<string, SessionEvent[]> = { A: [{ ...message("A", 1), runId: "queued" }], B: [message("B", 1)] }
  const h = harness(server)
  const queued = { id: "queued", sessionId: "A", status: "queued", startedAt: message("A", 1).createdAt } as Run
  h.runs.A = [queued]
  h.runs.B = [{ ...queued, sessionId: "B" }]
  const badges = (runs = h.loaded.at(-1)!.runs, sessionId = "A") =>
    computeFollowUpRuns(runs, sessionId, h.timelines.at(-1)!.runQueueStates).map(run => run.id)
  const a = h.open("A", cache)
  await settle()
  assert.deepEqual(badges(), ["queued"])
  const first = h.subscriptions.at(-1)!
  const running = event(2, "running")
  first.emit(running)
  h.flushFrames()
  assert.deepEqual(badges(), [], "the stream clears the badge without a metadata refresh")
  assert.deepEqual(badges([{ ...queued }]), [], "a stale snapshot cannot restore the badge")
  a.reconnect()
  const resumed = h.subscriptions.at(-1)!
  assert.equal(resumed.afterSeq, 2)
  assert.deepEqual(badges(), [], "reconnect cannot discard the running evidence")
  server.A.push(event(3, "queued"))
  h.replay(resumed, running)
  h.flushFrames()
  assert.deepEqual(badges([{ ...queued, status: "running" }]), ["queued"], "a later requeue wins")
  const terminal = { ...event(4, "idle"), kind: "assistant_message" as const, payload: { text: "Done" } }
  resumed.emit(terminal)
  h.flushFrames()
  assert.deepEqual(badges(), [], "a terminal event wins over stale queued metadata")
  a.close()
  const b = h.open("B", cache)
  await settle()
  assert.deepEqual(badges(undefined, "B"), ["queued"])
  b.close()
  const reopened = h.open("A", cache)
  await settle()
  assert.deepEqual(badges(), [], "reopening a cached transcript preserves terminal evidence")
  reopened.close()
})

test("a streamed compaction shows while the run metadata is still queued", async () => {
  const start: SessionEvent = {
    ...message("A", 2), runId: "run", kind: "tool_call", payload: { callId: "compact", name: "Compact conversation" },
  }
  const h = harness({ A: [{ ...message("A", 1), runId: "run" }] })
  h.runs.A = [{ id: "run", sessionId: "A", status: "queued", startedAt: start.createdAt } as Run]
  const transcript = h.open("A", new SessionTranscriptCache())
  await settle()
  const stream = h.subscriptions.at(-1)!
  const compaction = (sessionId = "A") => selectCompactionStartedAt(h.timelines.at(-1)!, sessionId)
  assert.equal(compaction(), undefined)

  stream.emit(start)
  h.flushFrames()
  assert.equal(h.loaded.at(-1)!.runs[0]?.status, "queued")
  assert.equal(compaction(), start.createdAt, "the compaction event does not wait for running metadata or a running event")
  assert.equal(compaction("B"), undefined)

  stream.emit({ ...start, id: "different-run-result", seq: 3, runId: "other", kind: "tool_result", payload: { callId: "compact" } })
  h.flushFrames()
  assert.equal(compaction(), start.createdAt)

  stream.emit({ ...start, id: "matching-result", seq: 4, kind: "tool_result", payload: { callId: "compact" } })
  h.flushFrames()
  assert.equal(compaction(), undefined)

  stream.emit({ ...start, id: "second-compaction", seq: 5 })
  h.flushFrames()
  assert.equal(compaction(), start.createdAt)

  stream.emit({ ...start, id: "terminal", seq: 6, kind: "status", payload: { status: "idle" } })
  h.flushFrames()
  assert.equal(compaction(), undefined)
  transcript.close()
})

test("Slack history updates in place without replacing the private event cache or cursor", async () => {
  const source = { kind: "slack", senderId: "U1", channel: "C1", ts: "10.1" }
  const first = { ...message("one", 1), runId: "turn", payload: { text: "Look", source } }
  const cache = new SessionTranscriptCache()
  const h = harness({ one: [first] })
  const transcript = h.open("one", cache)
  const project = (events: SessionEvent[]) => slackTimeline(events, {
    channel: "C1", senderId: "U1", threadTs: "10.1", botUserId: "B1",
    messages: [
      { ts: "10.1", senderId: "U1", author: "You", text: "Look", files: [{ id: "F1", name: "layout.png" }] },
      { ts: "10.2", senderId: "U2", author: "Avery", text: "Try the second image" },
      { ts: "10.3", senderId: "B1", author: "Bot", text: "Checking", bot: true },
    ],
  })
  transcript.present(project)
  await settle()
  const snapshot = () => h.timelines.at(-1)!
  assert.deepEqual(texts(snapshot()), ["Look", "Try the second image", "Checking"])
  assert.match(JSON.stringify(snapshot()), /layout.png/)
  assert.match(JSON.stringify(snapshot()), /Avery/)
  const [sub] = h.subscriptions
  sub.emit({ ...message("one", 2), runId: "turn", kind: "conversation_changed", payload: { ts: "10.3", mirrored: true } })
  sub.emit({ ...message("one", 3), runId: "turn", kind: "assistant_delta", payload: { text: "Checking" } })
  h.flushFrames()
  assert.deepEqual(texts(snapshot()), ["Look", "Try the second image", "Checking"])
  sub.emit({ ...message("one", 4), runId: "turn", payload: {
    source: { ...source, ts: "10.2", senderId: "U2" }, text: "Try the second image",
  } })
  h.flushFrames()
  assert.equal(texts(snapshot()).filter(text => text === "Try the second image").length, 1)
  sub.emit({ ...message("one", 5), kind: "conversation_changed", payload: { ts: "10.1", deleted: true } })
  h.flushFrames()
  assert.doesNotMatch(JSON.stringify(snapshot()), /layout.png/)
  assert.ok(texts(snapshot()).includes("Message deleted"))
  transcript.present(events => slackTimeline(events))
  assert.doesNotMatch(JSON.stringify(snapshot()), /Avery/)
  assert.equal(h.subscriptions.length, 1)
  assert.deepEqual(h.accepted, [2, 3, 4, 5])
  transcript.reconnect()
  assert.equal(h.subscriptions[1].afterSeq, 5)
  transcript.close()
  transcript.present(project)
  const raw = cache.take("one")!
  assert.deepEqual(raw.map(event => event.seq), [1, 2, 3, 4, 5])
  assert.doesNotMatch(JSON.stringify(raw), /layout.png|Avery/)
})

test("a newer applied metadata refresh prevents a delayed send response from restoring a finished run", () => {
  const applied = { current: 0 }
  let runs = ["queued"]
  applySessionRevision(2, applied, () => { runs = [] })
  applySessionRevision(1, applied, () => { runs.push("queued") })
  assert.deepEqual(runs, [])
  applySessionRevision(3, applied, () => { runs.push("next") })
  assert.deepEqual(runs, ["next"])
})

test("an older successful refresh can apply when a newer request fails", async () => {
  const applied = { current: 0 }
  let nextRevision = 0
  let state = "initial"
  const refresh = async (request: Promise<string>) => {
    const revision = ++nextRevision
    const fresh = await request
    applySessionRevision(revision, applied, () => { state = fresh })
  }
  let resolveEarlier!: (state: string) => void
  const earlier = refresh(new Promise(resolve => { resolveEarlier = resolve }))
  await assert.rejects(refresh(Promise.reject(new Error("request failed"))))
  resolveEarlier("earlier successful snapshot")
  await earlier
  assert.equal(state, "earlier successful snapshot")
  assert.equal(applied.current, 1)
})

test("the session choice initializes once per session and survives same-session refreshes", () => {
  const initialized: { current: string | null } = { current: null }
  const choices: { harnessId: string; modelId: string }[] = []
  const snapshot = (id: string, modelId: string, isBotChat = false) =>
    ({ id, isBotChat, harnessId: isBotChat ? "codex" : "claude-code", modelId })
  const apply = (session: ReturnType<typeof snapshot>) => initializeSessionChoice(initialized, session, c => choices.push(c))

  // The first valid snapshot initializes the choice, even when an earlier load attempt failed.
  apply(snapshot("A", "model-a"))
  assert.deepEqual(choices, [{ harnessId: "claude-code", modelId: "model-a" }])

  // Metadata refreshes after a send, interrupt or retried load of the same
  // session keep whatever the user selected in the meantime.
  apply(snapshot("A", "model-a"))
  apply(snapshot("A", "model-a"))
  assert.equal(choices.length, 1)

  // A different session still initializes from its own snapshot.
  apply(snapshot("B", "model-b"))
  assert.deepEqual(choices.at(-1), { harnessId: "claude-code", modelId: "model-b" })
  assert.equal(choices.length, 2)

  // Leaving to the composer resets the marker, so reopening re-reads the snapshot.
  initialized.current = null
  apply(snapshot("A", "model-a"))
  assert.equal(choices.length, 3)

  initialized.current = null
  apply(snapshot("C", "model-c", true))
  assert.deepEqual(choices.at(-1), { harnessId: "codex", modelId: "model-c" })
  assert.equal(choices.length, 4)

  apply({ ...snapshot("C", "model-d", true), harnessId: "claude-code" })
  assert.deepEqual(choices.at(-1), { harnessId: "claude-code", modelId: "model-d" })
  assert.equal(choices.length, 5)

  apply(snapshot("A", "model-a"))
  apply({ ...snapshot("A", "test/astra"), harnessId: "codex" })
  assert.deepEqual(choices.at(-1), { harnessId: "codex", modelId: "test/astra" })
  assert.equal(choices.length, 7)
})

test("a completed bot chat switch supersedes an in-flight snapshot", () => {
  const initialized = { current: "chat" }
  const applied = { current: 0 }
  const before = { id: "chat", isBotChat: true, harnessId: "codex", modelId: "model-a" }
  const after = { ...before, modelId: "model-b" }
  let choice = { harnessId: before.harnessId, modelId: before.modelId }
  const accept = (revision: number, session: typeof before) => applySessionRevision(revision, applied, () =>
    initializeSessionChoice(initialized, session, next => { choice = next }))
  accept(2, after)
  accept(1, before)
  assert.equal(choice.modelId, "model-b")
  accept(3, { ...after, modelId: "model-c" })
  assert.equal(choice.modelId, "model-c")
})

test("session changes refresh full details without superseding a newer snapshot", async () => {
  const issued = { current: 0 }
  const applied = { current: 0 }
  let current = true
  const snapshots: { modelId: string; approvals: string[] }[] = []
  const before: (typeof snapshots)[number] = { modelId: "model-a", approvals: [] }
  const after = { modelId: "model-b", approvals: ["pending"] }
  const refresh = (load: () => Promise<typeof before>) =>
    refreshSessionSnapshot(load, issued, applied, () => current, detail => snapshots.push(detail))
  let resolveBefore!: (detail: typeof before) => void
  const earlier = refresh(() => new Promise(resolve => { resolveBefore = resolve }))
  await assert.rejects(refresh(() => Promise.reject(new Error("load failed"))), /load failed/)
  await refresh(async () => after)
  resolveBefore(before)
  await earlier
  assert.deepEqual(snapshots, [after])
  assert.equal(applied.current, 3)
  current = false
  await refresh(() => assert.fail("should not request a session after navigation"))
  assert.equal(issued.current, 3)
})

test("a pre-commit refresh cannot hide an active run or bring back a finished one", async () => {
  const run: Run = {
    id: "run-new", sessionId: "A", operationKey: "queued", status: "queued", prompt: "Follow-up",
    harnessId: "claude-code", modelId: "model", sandboxId: null, writerEpoch: 0, traceId: null,
    error: null, startedAt: new Date(0).toISOString(), finishedAt: null,
  }
  for (const current of [[run], []]) {
    const issued = { current: 0 }
    const applied = { current: 0 }
    let runs: Run[] = []
    let resolveSend!: (run: Run) => void
    const pending = applySubmittedRun(
      () => new Promise(resolve => { resolveSend = resolve }),
      issued,
      applied,
      () => true,
      stale => { assert.fail(`Unexpected stale send response: ${stale.id}`) },
      async () => { applySessionRevision(++issued.current, applied, () => { runs = current }) },
    )
    applySessionRevision(++issued.current, applied, () => { runs = [] })
    resolveSend(run)
    await pending
    assert.deepEqual(runs, current)
    assert.equal(applied.current, 3)
  }
})

test("a steering receipt without a run refreshes the transcript without adding a queued turn", async () => {
  let refreshed = false
  await applySubmittedRun(async () => undefined, { current: 0 }, { current: 0 }, () => true,
    () => assert.fail("a steering receipt is not a run"),
    async () => { refreshed = true })
  assert.equal(refreshed, true)
})

test("a slow full transcript on reopen applies events without replacing the newer run state", async () => {
  const server = { A: [message("A", 1)] }
  const h = harness(server)
  const cache = new SessionTranscriptCache()
  const run: Run = {
    id: "run-new", sessionId: "A", operationKey: "queued", status: "queued", prompt: "Follow-up",
    harnessId: "claude-code", modelId: "model", sandboxId: null, writerEpoch: 0, traceId: null,
    error: null, startedAt: new Date(0).toISOString(), finishedAt: null,
  }
  let runs: Run[] = []
  const first = h.open("A", cache)
  await settle()
  let resolveSend!: (run: Run) => void
  const pending = applySubmittedRun(
    () => new Promise(resolve => { resolveSend = resolve }),
    h.revision.issued,
    h.revision.applied,
    () => true,
    () => { assert.fail("the send must refresh after reopening") },
    async () => { applySessionRevision(++h.revision.issued.current, h.revision.applied, () => { runs = [run] }) },
  )

  first.close()
  cache.take("A")
  server.A.push(message("A", 2))
  const release = h.hold()
  h.revision.applied.current = ++h.revision.issued.current
  const reopened = h.open("A", cache, undefined, detail => { runs = detail.runs })
  assert.deepEqual(h.requests.at(-1), { id: "A", metadataOnly: false })
  resolveSend(run)
  await pending
  assert.deepEqual(runs, [run])

  release()
  await settle()
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "A-2"])
  assert.equal(h.subscriptions.at(-1)?.afterSeq, 2)
  assert.deepEqual(runs, [run])
  reopened.close()
})

test("a stale full transcript load requests one authoritative metadata refresh instead of applying", async () => {
  const queued: Run = {
    id: "A-run", sessionId: "A", operationKey: "queued", status: "queued", prompt: "Follow-up",
    harnessId: "claude-code", modelId: "model", sandboxId: null, writerEpoch: 0, traceId: null,
    error: null, startedAt: new Date(0).toISOString(), finishedAt: null,
  }
  const completed: Run = { ...queued, status: "completed", finishedAt: new Date(1).toISOString() }
  // The transcript carries the completion, and it names a run the load already
  // returns, so the missing-run fallback alone cannot recover the newer state.
  const server: Record<string, SessionEvent[]> = {
    A: [
      { ...message("A", 1), runId: queued.id },
      { ...message("A", 2, "Finished"), kind: "assistant_message", runId: queued.id },
    ],
    B: [{ ...message("B", 1), runId: "B-run" }],
  }
  let runs: Run[] = []
  let refreshes = 0
  let reconcile = () => {}
  const h = harness(server, undefined, () => { refreshes++; reconcile() })
  h.runs.A = [completed]
  const cache = new SessionTranscriptCache()

  const release = h.hold()
  const opened = h.open("A", cache, undefined, detail => { runs = detail.runs })
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: false }])
  // A refresh issued after the load reaches the server first and still sees the run unfinished.
  applySessionRevision(++h.revision.issued.current, h.revision.applied, () => { runs = [queued] })
  reconcile = () => { applySessionRevision(++h.revision.issued.current, h.revision.applied, () => { runs = [completed] }) }
  release()
  await settle()

  assert.deepEqual(h.loaded, [], "the stale load's metadata must not overwrite the newer state directly")
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "Finished"])
  assert.equal(h.subscriptions.at(-1)?.afterSeq, 2, "the stream resumes after the loaded events")
  assert.equal(refreshes, 1, "a stale load requests exactly one reconciliation")
  assert.deepEqual(runs, [completed], "the authoritative refresh reconciles the completed run")
  opened.close()

  // A stale load whose events also name a run it omitted still reconciles only once.
  reconcile = () => {}
  const holdB = h.hold()
  const openedB = h.open("B", new SessionTranscriptCache())
  applySessionRevision(++h.revision.issued.current, h.revision.applied, () => {})
  holdB()
  await settle()
  assert.equal(refreshes, 2, "one load dispatches one refresh even when runs are missing")
  openedB.close()
})

test("requests a metadata refresh when a full transcript already has a message for a missing run", async () => {
  const server = { A: [{ ...message("A", 1), runId: "A-run" }, { ...message("A", 2), runId: "A-run" }] }
  let refreshes = 0
  const h = harness(server, undefined, () => { refreshes++ })
  const cache = new SessionTranscriptCache()
  const opened = h.open("A", cache)
  await settle()
  assert.equal(refreshes, 1, "multiple messages need only one refresh")
  assert.equal(h.subscriptions[0].afterSeq, 2, "SSE cannot replay the missing-run messages")
  opened.close()
  const reopened = h.open("A", cache)
  await settle()
  assert.equal(refreshes, 1, "cached history is expected to include finished runs absent from metadata")
  reopened.close()
})

test("a replay burst triggers one immediate and at most one trailing refresh", async () => {
  const server = { A: [message("A", 1)] }
  const refreshes: (() => void)[] = []
  let closed = false
  const refresh = coalesceSessionRefresh(() => new Promise<void>(resolve => refreshes.push(resolve)), () => closed)
  const h = harness(server, () => { void refresh() })
  const cache = new SessionTranscriptCache()
  const first = h.open("A", cache)
  await settle()
  first.close()
  server.A.push(...Array.from({ length: 100 }, (_, i) => message("A", i + 2)))
  const reopened = h.open("A", cache)
  await settle()
  h.replay(h.subscriptions.at(-1)!)
  assert.equal(h.accepted.length, 100)
  assert.equal(refreshes.length, 1)
  refreshes[0]()
  await settle()
  assert.equal(refreshes.length, 2)
  refreshes[1]()
  await settle()
  assert.equal(refreshes.length, 2)

  void refresh()
  void refresh()
  assert.equal(refreshes.length, 3)
  closed = true
  reopened.close()
  refreshes[2]()
  await settle()
  assert.equal(refreshes.length, 3, "closing the session drops its queued refresh")
})

test("opens from the creation response without a GET and subscribes after the first message", async () => {
  const first = message("A", 1)
  const h = harness({ A: [first, message("A", 2)] })
  const opened = h.open("A", new SessionTranscriptCache(), {
    session: { id: "A" }, events: [first], runs: [], approvals: [],
  })
  await settle()
  assert.deepEqual(h.requests, [])
  assert.equal(h.subscriptions[0].afterSeq, 1)
  assert.deepEqual(texts(h.timelines[0]), ["A-1"])
  h.replay(h.subscriptions[0], first)
  h.flushFrames()
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "A-2"])
  opened.close()
})

test("sending a draft moves its applied profile to the created session only if it still matches", async () => {
  const profile = { harnessId: "codex", modelId: "test-model" }
  const profiles = { fast: profile, "quick-review": profile }
  const draftProfile: AppliedProfile = { accountId: "alex", sessionId: null, name: "quick-review" }
  for (const modelId of [profile.modelId, "other-model"]) {
    let applied: AppliedProfile | undefined = draftProfile
    const session = { id: "created", ...profile, modelId }
    await openCreatedSession(async () => ({ session, event: message(session.id, 1) }), () => null, detail => {
      applied = profileAfterDraftCreation(applied, "alex", profiles, detail.session)
    }, { current: 0 })
    assert.deepEqual(applied, modelId === profile.modelId ? { ...draftProfile, sessionId: session.id } : undefined)
  }
})

test("a failed first send keeps the draft’s applied profile", async () => {
  const draftProfile: AppliedProfile = { accountId: "alex", sessionId: null, name: "quick-review" }
  const profile = { harnessId: "codex", modelId: "test-model" }
  let applied: AppliedProfile | undefined = draftProfile
  await assert.rejects(openCreatedSession(
    async (): Promise<{ session: typeof profile & { id: string } }> => { throw new Error("Creation failed") },
    () => null,
    detail => { applied = profileAfterDraftCreation(applied, "alex", { "quick-review": profile }, detail.session) },
    { current: 0 },
  ), /Creation failed/)
  assert.equal(applied, draftProfile)
})

for (const selected of ["A", "B"]) {
  test(`a delayed creation response leaves the already-open transcript and stream for ${selected} intact`, async () => {
    const first = message(selected, 1)
    const h = harness({ [selected]: [first, { ...message(selected, 2, "Finished"), kind: "assistant_message" }] })
    const cache = new SessionTranscriptCache()
    let resolveCreation!: (response: { session: { id: string }; event: SessionEvent }) => void
    const response = new Promise<{ session: { id: string }; event: SessionEvent }>(resolve => { resolveCreation = resolve })
    let activeId: string | null = null
    const opening = openCreatedSession(() => response, () => activeId, () => {
      assert.fail("the creation response must not replace an already-open session")
    }, { current: 0 })
    activeId = selected
    const opened = h.open(activeId, cache)
    await settle()
    resolveCreation({ session: { id: "A" }, event: message("A", 1) })
    try {
      await opening
      assert.deepEqual(texts(h.timelines.at(-1)!), [`${selected}-1`, "Finished"])
      assert.equal(h.subscriptions.length, 1)
      assert.equal(h.subscriptions[0].afterSeq, 2)
      assert.equal(h.subscriptions[0].closed, false)
    } finally {
      opened.close()
    }
  })
}

test("after returning to the composer, only the newest pending creation opens", async () => {
  const generation = { current: 0 }
  let activeId: string | null = null
  const opened: string[] = []
  const submit = (id: string) => {
    let resolve!: (response: { session: { id: string }; event: SessionEvent }) => void
    const response = new Promise<{ session: { id: string }; event: SessionEvent }>(done => { resolve = done })
    const pending = openCreatedSession(() => response, () => activeId, ({ session }) => {
      activeId = session.id
      opened.push(session.id)
    }, generation)
    return async () => {
      resolve({ session: { id }, event: message(id, 1) })
      await pending
    }
  }

  const finishOld = submit("old")
  activeId = "existing"
  generation.current++
  activeId = null
  generation.current++
  const finishNew = submit("new")
  await finishOld()
  await finishNew()
  assert.deepEqual(opened, ["new"])
})

test("returning to the composer does not revive an abandoned creation", async () => {
  const generation = { current: 0 }
  let activeId: string | null = null
  const pending = openCreatedSession(async () => ({ session: { id: "abandoned" } }), () => activeId, () => {
    assert.fail("the abandoned creation must not open")
  }, generation)
  activeId = "existing"
  generation.current++
  activeId = null
  generation.current++
  await pending
})

test("reopening A after B resumes from A's last sequence without reloading its transcript", async () => {
  const server = { A: [message("A", 1)], B: [message("B", 1)] }
  const h = harness(server)
  const cache = new SessionTranscriptCache()

  const first = h.open("A", cache)
  await settle()
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: false }])
  assert.equal(h.subscriptions[0].afterSeq, 1)
  server.A.push(message("A", 2), message("A", 3))
  h.replay(h.subscriptions[0])
  assert.deepEqual(h.accepted, [2, 3])
  h.flushFrames()
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "A-2", "A-3"])

  first.close()
  assert.equal(h.subscriptions[0].closed, true)
  const second = h.open("B", cache)
  await settle()
  const bSub = h.subscriptions.at(-1)!
  assert.deepEqual(h.requests.at(-1), { id: "B", metadataOnly: false })
  assert.equal(bSub.id, "B")
  assert.equal(bSub.afterSeq, 1)
  assert.deepEqual(texts(h.timelines.at(-1)!), ["B-1"])

  // A moves on while the user is looking at B.
  server.A.push(message("A", 4), message("A", 5))
  const queued: Run = {
    id: "A-queued", sessionId: "A", operationKey: "queued", status: "queued", prompt: "A-5",
    harnessId: "claude-code", modelId: "model", sandboxId: null, writerEpoch: 0, traceId: null,
    error: null, startedAt: new Date(0).toISOString(), finishedAt: null,
  }
  h.runs.A = [queued]
  second.close()
  assert.equal(bSub.closed, true)
  h.requests.length = 0
  h.log.length = 0
  h.timelines.length = 0
  h.accepted.length = 0

  const reopened = h.open("A", cache)
  await settle()
  // Only the metadata refresh went out; the 3 cached events are on screen before any replay.
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }])
  assert.deepEqual(h.log, ["loaded:A", "timeline:3", "subscribe:A:3"])
  assert.deepEqual(texts(h.timelines[0]), ["A-1", "A-2", "A-3"])
  assert.deepEqual(h.loaded.at(-1)?.runs, [queued])
  const sub = h.subscriptions.at(-1)!
  assert.equal(sub.afterSeq, 3)

  // Overlap with what is already shown must not duplicate it.
  h.replay(sub, message("A", 3), message("A", 2))
  assert.deepEqual(h.accepted, [4, 5])
  assert.equal(h.timelines.length, 1)
  h.flushFrames()
  assert.equal(h.timelines.length, 2, "both replayed events share one frame")
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "A-2", "A-3", "A-4", "A-5"])

  // A manual reconnect picks up at the last accepted sequence, not at the cached one.
  server.A.push(message("A", 6))
  reopened.reconnect()
  const resumed = h.subscriptions.at(-1)!
  assert.equal(sub.closed, true)
  assert.equal(resumed.afterSeq, 5)
  assert.equal(h.log.at(-2), "reconnect")
  h.replay(resumed, message("A", 5))
  assert.deepEqual(h.accepted, [4, 5, 6])
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }])
  reopened.close()
  assert.equal(resumed.closed, true)
})

test("closing before the load finishes keeps the cached transcript and never subscribes", async () => {
  const h = harness({ A: [message("A", 1), message("A", 2)] })
  const cache = new SessionTranscriptCache()
  cache.remember("A", [message("A", 1), message("A", 2)])
  const release = h.hold()
  const view = h.open("A", cache)
  view.close()
  release()
  await settle()
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }])
  assert.deepEqual(h.log, [])
  assert.deepEqual(cache.take("A")?.map(e => e.seq), [1, 2])
})

test("closing cancels a pending frame, and a closed view ignores late events", async () => {
  const h = harness({ A: [message("A", 1)] })
  const cache = new SessionTranscriptCache()
  const view = h.open("A", cache)
  await settle()
  const sub = h.subscriptions[0]
  sub.emit(message("A", 2))
  assert.equal(h.frames.size, 1)
  const shown = h.timelines.length
  view.close()
  assert.equal(h.frames.size, 0)
  sub.emit(message("A", 3))
  assert.deepEqual(h.accepted, [2])
  assert.equal(h.timelines.length, shown)
  assert.deepEqual(cache.take("A")?.map(e => e.seq), [1, 2])
  view.reconnect()
  assert.equal(h.subscriptions.length, 1)
})

// One browser profile: its IndexedDB and the localStorage beside it.
const storage = new WeakMap<IDBFactory, Map<string, string>>()
function profile(indexedDB: IDBFactory) {
  const map = storage.get(indexedDB) ?? new Map<string, string>()
  storage.set(indexedDB, map)
  return {
    indexedDB,
    hints: { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value), removeItem: (key: string) => void map.delete(key) },
  }
}
// A reload: a new page has an empty cache and only what the device kept.
const reloaded = (indexedDB: IDBFactory, owner = "owner") => new SessionTranscriptCache(new DeviceSessions(owner, profile(indexedDB)))
const kept = async (indexedDB: IDBFactory, id: string, owner = "owner") => {
  const events = await new DeviceSessions(owner, profile(indexedDB)).readTranscript(id)
  return Array.isArray(events) ? events : undefined
}
const storedSeqs = async (indexedDB: IDBFactory, id: string) => (await kept(indexedDB, id))?.map(event => event.seq)
// Waits for the device reads and writes the page has asked for, and writes what is pending as a hidden tab does.
async function drain(cache: SessionTranscriptCache) {
  const device = cache.device as DeviceSessions
  for (let turn = 0; turn < 3; turn++) {
    await device.readTranscript("nothing stored under this name")
    await settle()
    await device.flush()
    await settle()
  }
}
async function visit(h: ReturnType<typeof harness>, indexedDB: IDBFactory, id: string, during?: (sub: Subscription) => void) {
  const cache = reloaded(indexedDB)
  h.open(id, cache)
  await drain(cache)
  during?.(h.subscriptions.at(-1)!)
  // The tab is discarded without closing the view; only what was flushed while it was hidden survives.
  await drain(cache)
}

test("after a reload a stored transcript opens from the device once it holds everything the server has", async () => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1), message("A", 2), message("A", 3)] }
  const first = harness(server)
  await visit(first, indexedDB, "A")
  assert.deepEqual(first.requests, [{ id: "A", metadataOnly: false }])
  assert.deepEqual(await storedSeqs(indexedDB, "A"), [1, 2, 3])

  // Nothing changed while the tab was gone: the copy is complete and draws on the server's answer.
  const same = harness(server)
  const unchanged = reloaded(indexedDB)
  // A press on its row need not start the full download either, as for a transcript remembered in the page.
  assert.equal(unchanged.keep("A"), true)
  assert.equal(unchanged.keep("never opened"), false)
  const idle = same.open("A", unchanged)
  await drain(unchanged)
  assert.deepEqual(same.requests, [{ id: "A", metadataOnly: true }], "the transcript is not downloaded again")
  assert.deepEqual(same.log, ["loaded:A", "timeline:3", "subscribe:A:3"])
  idle.close()

  // Two messages arrive while the tab is gone.
  server.A.push(message("A", 4), message("A", 5))
  const missing: string[] = []
  const h = harness(server, undefined, () => missing.push("refresh"))
  const cache = reloaded(indexedDB)
  const view = h.open("A", cache)
  await drain(cache)
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }])
  assert.deepEqual(h.log, ["subscribe:A:3"], "the copy is behind, so it is not drawn or reported as loaded yet")
  h.replay(h.subscriptions[0])
  await drain(cache)
  assert.equal(h.subscriptions[0].closed, true)
  assert.deepEqual(h.log, ["subscribe:A:3", "loaded:A", "timeline:5", "subscribe:A:5"])
  assert.deepEqual(texts(h.timelines[0]), ["A-1", "A-2", "A-3", "A-4", "A-5"], "the first thing drawn already has the newer messages")
  assert.deepEqual(h.accepted, [], "the replayed history is not reported as live events")
  assert.deepEqual(missing, [], "the metadata it just loaded is already current")
  assert.deepEqual(await storedSeqs(indexedDB, "A"), [1, 2, 3, 4, 5])
  // What arrives after the server's answer is live.
  h.subscriptions[1].emit(message("A", 6))
  assert.deepEqual(h.accepted, [6])
  view.close()
})

test("a stored transcript is shown only after the server answers, under the server's current runs", async () => {
  const indexedDB = new IDBFactory()
  const asked = { ...message("A", 1), runId: "run" }
  const approval: SessionEvent = { ...message("A", 2), runId: "run", kind: "approval_request", payload: { approvalId: "approval" } }
  const server = { A: [asked, approval] }
  const before = harness(server)
  // When the tab was discarded the run was waiting for an approval.
  before.runs.A = [{ id: "run", sessionId: "A", status: "waiting_approval", startedAt: asked.createdAt, finishedAt: null } as Run]
  await visit(before, indexedDB, "A")
  assert.equal(before.loaded[0].runs[0].status, "waiting_approval")

  // Since then the approval was decided on another device and the run finished.
  server.A.push(
    { ...message("A", 3), runId: "run", kind: "approval_decision", payload: { approvalId: "approval", approved: true } },
    { ...message("A", 4, "Done"), runId: "run", kind: "assistant_message" },
  )
  const h = harness(server)
  h.runs.A = [{ id: "run", sessionId: "A", status: "completed", startedAt: asked.createdAt, finishedAt: asked.createdAt } as Run]
  const release = h.hold()
  const cache = reloaded(indexedDB)
  const view = h.open("A", cache)
  await drain(cache)
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }])
  assert.equal(h.timelines.length, 0, "nothing from the device is drawn while the server has not answered")
  assert.equal(h.loaded.length, 0)
  release()
  await drain(cache)
  assert.deepEqual(h.log, ["subscribe:A:2"])
  assert.equal(h.timelines.length, 0, "nor while the copy is missing the decision and the reply")
  // An event from after the server's answer waits for the live stream, which reports it.
  h.replay(h.subscriptions[0], message("A", 9))
  await drain(cache)
  assert.deepEqual(h.log, ["subscribe:A:2", "loaded:A", "timeline:2", "subscribe:A:4"], "the server's state applies before anything draws")
  assert.deepEqual(h.loaded[0].runs, [], "the run the copy last saw waiting is not reported as running")
  assert.deepEqual(h.loaded[0].events.map(event => event.seq), [1, 2, 3, 4])
  assert.equal(texts(h.timelines[0]).at(-1), "Done", "the first thing drawn ends with the final reply")
  view.close()
})

test("a copy the stream cannot complete gives way to the full download", async t => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1)] }
  await visit(harness(server), indexedDB, "A")

  // Far behind: replaying hundreds of events one by one would be slower than downloading.
  for (let seq = 2; seq <= 700; seq++) server.A.push(message("A", seq))
  const far = harness(server)
  const farCache = reloaded(indexedDB)
  const farView = far.open("A", farCache)
  await drain(farCache)
  assert.deepEqual(far.requests, [{ id: "A", metadataOnly: true }, { id: "A", metadataOnly: false }])
  assert.deepEqual(far.log, ["loaded:A", "timeline:700", "subscribe:A:700"])
  farView.close()
  await drain(farCache)
  assert.equal((await kept(indexedDB, "A"))?.length, 700)

  // A stream that never delivers: after the deadline the transcript is downloaded, never drawn short.
  server.A.push(message("A", 701))
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const slow = harness(server)
  const slowCache = reloaded(indexedDB)
  const slowView = slow.open("A", slowCache)
  await drain(slowCache)
  assert.deepEqual(slow.log, ["subscribe:A:700"])
  t.mock.timers.tick(4_999)
  await drain(slowCache)
  assert.deepEqual(slow.requests, [{ id: "A", metadataOnly: true }])
  t.mock.timers.tick(1)
  await drain(slowCache)
  assert.equal(slow.subscriptions[0].closed, true)
  assert.deepEqual(slow.requests, [{ id: "A", metadataOnly: true }, { id: "A", metadataOnly: false }])
  assert.deepEqual(slow.log, ["subscribe:A:700", "loaded:A", "timeline:701", "subscribe:A:701"])
  slowView.close()

  // Leaving while the copy is catching up stops the stream and downloads nothing.
  server.A.push(message("A", 702))
  const left = harness(server)
  const leftCache = reloaded(indexedDB)
  const leftView = left.open("A", leftCache)
  await drain(leftCache)
  assert.deepEqual(left.log, ["subscribe:A:701"])
  leftView.close()
  await drain(leftCache)
  assert.equal(left.subscriptions[0].closed, true)
  assert.deepEqual(left.requests, [{ id: "A", metadataOnly: true }])
  assert.deepEqual(left.log, ["subscribe:A:701"])
})

test("a copy that cannot be read is removed and the transcript downloaded", async () => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1), message("A", 2)] }
  await visit(harness(server), indexedDB, "A")
  const h = harness(server)
  const cache = reloaded(indexedDB)
  const device = cache.device as DeviceSessions
  device.readTranscript = async () => undefined
  const removed: string[] = []
  const remove = device.removeTranscript.bind(device)
  device.removeTranscript = id => {
    removed.push(id)
    return remove(id)
  }
  const view = h.open("A", cache)
  await drain(cache)
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }, { id: "A", metadataOnly: false }])
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "A-2"])
  assert.deepEqual(removed, ["A"], "or every later reload would ask twice and read nothing")
  view.close()
  await drain(cache)
  // The full download stands in for the unreadable copy, so the next reload is spared again.
  const next = harness(server)
  await visit(next, indexedDB, "A")
  assert.deepEqual(next.requests, [{ id: "A", metadataOnly: true }])
})

test("a device that is only slow to answer keeps its copy for the next reload", async () => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1), message("A", 2)] }
  await visit(harness(server), indexedDB, "A")
  const h = harness(server)
  const cache = reloaded(indexedDB)
  const device = cache.device as DeviceSessions
  const read = device.readTranscript.bind(device)
  device.readTranscript = async () => "slow"
  const removed: string[] = []
  const remove = device.removeTranscript.bind(device)
  device.removeTranscript = id => {
    removed.push(id)
    return remove(id)
  }
  const view = h.open("A", cache)
  await drain(cache)
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }, { id: "A", metadataOnly: false }], "this once it downloads")
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "A-2"])
  assert.deepEqual(removed, [])
  view.close()
  await drain(cache)
  device.readTranscript = read
  assert.deepEqual(await storedSeqs(indexedDB, "A"), [1, 2])
  const next = harness(server)
  await visit(next, indexedDB, "A")
  assert.deepEqual(next.requests, [{ id: "A", metadataOnly: true }])
})

test("a copy the server no longer allows is removed even when the device is slow and the download fails", async () => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1, "private words")] }
  await visit(harness(server), indexedDB, "A")
  const h = harness(server)
  h.sessions.A = { incognito: true }
  const cache = reloaded(indexedDB)
  const device = cache.device as DeviceSessions
  // The device does not answer in time, and by then the connection is gone: the download that follows fails.
  device.readTranscript = async () => {
    await settle()
    h.refused.A = Object.assign(new Error("offline"), { status: 503 })
    return "slow"
  }
  const view = h.open("A", cache)
  await drain(cache)
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }, { id: "A", metadataOnly: false }])
  assert.equal(h.errors.length, 1)
  assert.equal(h.timelines.length, 0)
  view.close()
  await drain(cache)
  assert.equal(await kept(indexedDB, "A"), undefined, "the server had already said it may not be kept")
})

test("a stored transcript the server now refuses is removed without being shown", async () => {
  for (const status of [403, 404, 410]) {
    const indexedDB = new IDBFactory()
    const server = { A: [message("A", 1, "private words")] }
    await visit(harness(server), indexedDB, "A")
    assert.deepEqual(await storedSeqs(indexedDB, "A"), [1])

    const h = harness(server)
    h.refused.A = Object.assign(new Error("gone"), { status })
    const cache = reloaded(indexedDB)
    const view = h.open("A", cache)
    await drain(cache)
    assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }])
    assert.equal(h.errors.length, 1)
    assert.deepEqual(h.timelines, [], `a ${status} shows nothing from the device`)
    assert.deepEqual(h.subscriptions, [])
    view.close()
    await drain(cache)
    assert.equal(await kept(indexedDB, "A"), undefined, `a ${status} removes the copy`)
  }
})

test("a failed refresh that is not a refusal keeps the copy and shows nothing", async () => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1)] }
  await visit(harness(server), indexedDB, "A")
  const h = harness(server)
  h.refused.A = Object.assign(new Error("offline"), { status: 503 })
  const cache = reloaded(indexedDB)
  const view = h.open("A", cache)
  await drain(cache)
  assert.equal(h.errors.length, 1)
  assert.deepEqual(h.timelines, [])
  view.close()
  await drain(cache)
  assert.deepEqual(await storedSeqs(indexedDB, "A"), [1])
})

test("an incognito, unpersonalized or shared session is never written to the device", async () => {
  for (const flags of [{ incognito: true }, { incognito: true, unpersonalized: true }, { sharedBy: "Someone" }] as Partial<Session>[]) {
    const indexedDB = new IDBFactory()
    const server = { A: [message("A", 1, "private words")], B: [message("B", 1)] }
    const h = harness(server)
    h.sessions.A = flags
    const cache = reloaded(indexedDB)
    const view = h.open("A", cache)
    await drain(cache)
    h.subscriptions.at(-1)!.emit(message("A", 2, "more private words"))
    await drain(cache)
    view.close()
    await drain(cache)
    assert.equal(await kept(indexedDB, "A"), undefined, JSON.stringify(flags))

    // One created on this page opens from the creation response, and is not written either.
    const created = h.open("A", cache, { session: { id: "A", ...flags }, events: [message("A", 1, "private words")], runs: [], approvals: [] })
    await drain(cache)
    created.close()
    await drain(cache)
    assert.equal(await kept(indexedDB, "A"), undefined, JSON.stringify(flags))

    // The next reload downloads it as before, and an ordinary session is still kept.
    await visit(h, indexedDB, "B")
    const again = harness(server)
    again.sessions.A = flags
    const next = reloaded(indexedDB)
    again.open("A", next).close()
    await drain(next)
    assert.deepEqual(again.requests, [{ id: "A", metadataOnly: false }])
    assert.deepEqual(await storedSeqs(indexedDB, "B"), [1])
  }
})

test("a copy stored before a session stopped being keepable is removed when it opens", async () => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1, "private words")] }
  await visit(harness(server), indexedDB, "A")
  const h = harness(server)
  h.sessions.A = { sharedBy: "Someone" }
  const cache = reloaded(indexedDB)
  const view = h.open("A", cache)
  await drain(cache)
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }, { id: "A", metadataOnly: false }], "the copy is not used")
  view.close()
  await drain(cache)
  assert.equal(await kept(indexedDB, "A"), undefined)
})

test("a stored copy that runs past the server's log is discarded for a full load", async () => {
  const indexedDB = new IDBFactory()
  await visit(harness({ A: [message("A", 1, "old"), message("A", 2, "old"), message("A", 3, "old")] }), indexedDB, "A")
  const server = { A: [message("A", 1, "new"), message("A", 2, "new")] }
  const h = harness(server)
  h.sessions.A = { latestEventSeq: 2 }
  const cache = reloaded(indexedDB)
  const view = h.open("A", cache)
  await drain(cache)
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }, { id: "A", metadataOnly: false }])
  assert.deepEqual(texts(h.timelines.at(-1)!), ["new", "new"])
  assert.equal(h.subscriptions.at(-1)!.afterSeq, 2)
  view.close()
  await drain(cache)
  assert.deepEqual((await kept(indexedDB, "A"))?.map(event => event.payload.text), ["new", "new"])
})

test("events that arrive while a session is open are on the device before the tab is discarded", async () => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1)] }
  await visit(harness(server), indexedDB, "A", sub => {
    sub.emit(message("A", 2))
    sub.emit(message("A", 3))
  })
  assert.deepEqual(await storedSeqs(indexedDB, "A"), [1, 2, 3])
  // The next page continues from the copy, and what it receives extends the same copy.
  server.A.push(message("A", 2), message("A", 3))
  const h = harness(server)
  await visit(h, indexedDB, "A", sub => sub.emit(message("A", 4)))
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }])
  assert.deepEqual(h.accepted, [4])
  assert.deepEqual(await storedSeqs(indexedDB, "A"), [1, 2, 3, 4])
})

test("another account on the same device loads the transcript from the server", async () => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1)] }
  await visit(harness(server), indexedDB, "A")
  const h = harness(server)
  const cache = reloaded(indexedDB, "someone else")
  const view = h.open("A", cache)
  await drain(cache)
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: false }])
  // The first account's copy was removed, so what is stored now is only what the second account loaded.
  assert.deepEqual((await kept(indexedDB, "A", "someone else"))?.map(event => event.id), ["A-event-1"])
  view.close()
  await drain(cache)
  assert.equal(await kept(indexedDB, "A", "owner"), undefined)
})

test("a device that cannot store opens sessions as it did before", async () => {
  const broken = { open() { throw new DOMException("denied", "SecurityError") } } as unknown as IDBFactory
  const server = { A: [message("A", 1), message("A", 2)] }
  // A working store spares the second download; the loops below show what a broken or absent one does.
  const indexedDB = new IDBFactory()
  await visit(harness(server), indexedDB, "A")
  const spared = harness(server)
  await visit(spared, indexedDB, "A")
  assert.deepEqual(spared.requests, [{ id: "A", metadataOnly: true }])
  for (const cache of [new SessionTranscriptCache(new DeviceSessions("owner", { indexedDB: broken })), new SessionTranscriptCache()]) {
    const h = harness(server)
    const view = h.open("A", cache)
    await settle()
    await settle()
    assert.deepEqual(h.requests, [{ id: "A", metadataOnly: false }])
    assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "A-2"])
    assert.equal(h.subscriptions.at(-1)!.afterSeq, 2)
    view.close()
    // Within the page the in-memory cache still works.
    h.open("A", cache).close()
    await settle()
    assert.deepEqual(h.requests.at(-1), { id: "A", metadataOnly: true })
  }
})

test("forgetting a deleted session drops it from the page and the device", async () => {
  const indexedDB = new IDBFactory()
  const server = { A: [message("A", 1)] }
  const h = harness(server)
  const cache = reloaded(indexedDB)
  const view = h.open("A", cache)
  await drain(cache)
  assert.deepEqual(await storedSeqs(indexedDB, "A"), [1])
  cache.forget("A")
  // Deleting the open session closes its view, which would otherwise save it again.
  view.close()
  await drain(cache)
  assert.equal(await kept(indexedDB, "A"), undefined)
})

test("a remembered transcript draws before its metadata arrives and is not drawn again", async () => {
  const cache = new SessionTranscriptCache()
  const server = { A: [message("A", 1), message("A", 2)] }
  const h = harness(server)
  const first = h.open("A", cache)
  await settle()
  first.close()
  h.log.length = 0
  const release = h.hold()
  const asked: string[] = []
  const view = h.open("A", cache, undefined, undefined, () => { asked.push(h.log.join()); return true })
  // The caller's view of the events is handed over right after opening, as App's effect does.
  view.present(events => events.filter(event => event.seq > 1))
  await settle()
  assert.deepEqual(h.requests.at(-1), { id: "A", metadataOnly: true })
  assert.deepEqual(h.log, ["subscribe:A:2"], "the stream opens alongside the metadata request, and the frame that answers the tap comes first")
  h.flushFrames()
  assert.deepEqual(asked, ["subscribe:A:2"], "asked once, before anything was drawn")
  assert.deepEqual(h.log, ["subscribe:A:2", "timeline:1"], "drawn with the caller's view while the metadata request is still out")
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-2"])
  server.A.push(message("A", 3))
  h.replay(h.subscriptions.at(-1)!)
  h.flushFrames()
  assert.deepEqual(h.accepted, [], "what the stream delivers waits for the metadata")
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-2"])
  release()
  await settle()
  assert.deepEqual(h.log, ["subscribe:A:2", "timeline:1", "loaded:A"], "the metadata applies without a second draw or stream")
  assert.deepEqual(h.accepted, [3], "then the kept event arrives")
  h.flushFrames()
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-2", "A-3"], "the stream continues the transcript drawn early")
  view.reconnect()
  assert.deepEqual(h.log.slice(-2), ["reconnect", "subscribe:A:3"])
  view.present(undefined)
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "A-2", "A-3"], "a changed view still redraws it")
  view.close()
  assert.deepEqual(cache.take("A")?.map(event => event.seq), [1, 2, 3])
})

test("metadata that arrives during an early draw is kept back until the draw is on screen", async () => {
  const cache = new SessionTranscriptCache()
  const h = harness({ A: [message("A", 1)] })
  const first = h.open("A", cache)
  await settle()
  first.close()
  h.log.length = 0
  let painted!: () => void
  const view = h.open("A", cache, undefined, undefined, () => new Promise<void>(resolve => { painted = resolve }))
  h.flushFrames()
  await settle()
  assert.deepEqual(h.log, ["subscribe:A:1", "timeline:1"], "the answer is in, and the draw has not reached the screen yet")
  painted()
  await settle()
  assert.deepEqual(h.log, ["subscribe:A:1", "timeline:1", "loaded:A"])
  view.close()

  // Leaving before the draw reaches the screen applies nothing afterwards.
  h.log.length = 0
  const left = h.open("A", cache, undefined, undefined, () => new Promise<void>(resolve => { painted = resolve }))
  h.flushFrames()
  await settle()
  left.close()
  assert.equal(h.subscriptions.at(-1)!.closed, true)
  painted()
  await settle()
  assert.deepEqual(h.log, ["subscribe:A:1", "timeline:1"])
})

test("a remembered transcript waits for its metadata when the view cannot show the session yet", async () => {
  const cache = new SessionTranscriptCache()
  const h = harness({ A: [message("A", 1)] })
  const first = h.open("A", cache)
  await settle()
  first.close()
  h.log.length = 0
  const release = h.hold()
  let asked = 0
  const waiting = h.open("A", cache, undefined, undefined, () => { asked++; return false })
  h.flushFrames()
  await settle()
  assert.equal(asked, 1)
  assert.deepEqual(h.log, ["subscribe:A:1"], "nothing is drawn before the metadata")
  h.replay(h.subscriptions.at(-1)!, message("A", 2))
  assert.deepEqual(h.accepted, [], "and what the stream delivers waits for it too")
  release()
  await settle()
  assert.deepEqual(h.log, ["subscribe:A:1", "loaded:A", "timeline:1"])
  assert.deepEqual(h.accepted, [2])
  waiting.close()

  // Metadata that is back before the frame draws the transcript itself, and the frame then asks nothing.
  h.log.length = 0
  const quick = h.open("A", cache, undefined, undefined, () => { asked++; return true })
  await settle()
  h.flushFrames()
  assert.equal(asked, 1)
  assert.deepEqual(h.log, ["subscribe:A:2", "loaded:A", "timeline:2"])
  quick.close()

  // A view closed before its frame is never asked, and its stream closes with it.
  h.log.length = 0
  h.open("A", cache, undefined, undefined, () => { asked++; return true }).close()
  h.flushFrames()
  await settle()
  assert.equal(asked, 1)
  assert.deepEqual(h.log, ["subscribe:A:2"])
  assert.equal(h.subscriptions.at(-1)!.closed, true)

  // A first visit and a just-created session are never asked either, and their stream follows the load.
  h.log.length = 0
  h.open("B", new SessionTranscriptCache(), { session: { id: "B" }, events: [message("B", 1)], runs: [], approvals: [] }, undefined, () => { asked++; return true })
  h.flushFrames()
  await settle()
  assert.equal(asked, 1)
  assert.deepEqual(h.log, ["loaded:B", "timeline:1", "subscribe:B:1"])
})

test("a stream opened ahead of metadata that fails to load is closed", async () => {
  const cache = new SessionTranscriptCache()
  cache.remember("A", [message("A", 1)])
  const closed: boolean[] = []
  const errors: string[] = []
  openSessionTranscript<Detail>({
    id: "A", cache, revision: { issued: { current: 0 }, applied: { current: 0 } },
    getSession: async () => { throw new Error("offline") },
    subscribe: () => { closed.push(false); return () => { closed[closed.length - 1] = true } },
    requestFrame: () => 1, cancelFrame: () => {},
    onLoaded: () => {}, onRemembered: () => true, onTimeline: () => {}, onEvent: () => {},
    onError: error => { errors.push(error.message) },
  })
  await settle()
  assert.deepEqual(errors, ["offline"])
  assert.deepEqual(closed, [true])
})

test("a load that fails before the frame is not followed by an early draw", async () => {
  const cache = new SessionTranscriptCache()
  cache.remember("A", [message("A", 1)])
  const frames: (() => void)[] = []
  const log: string[] = []
  openSessionTranscript<Detail>({
    id: "A", cache, revision: { issued: { current: 0 }, applied: { current: 0 } },
    getSession: async () => { throw new Error("offline") },
    subscribe: () => () => {},
    requestFrame: callback => frames.push(callback), cancelFrame: () => {},
    onLoaded: () => {}, onRemembered: () => { log.push("asked"); return true }, onTimeline: () => { log.push("timeline") }, onEvent: () => {},
    onError: error => { log.push(error.message) },
  })
  await settle()
  for (const frame of frames) frame()
  assert.deepEqual(log, ["offline"])
})

test("a model picked on a session shown early survives its metadata, and the metadata otherwise makes the first choice", () => {
  const row = { id: "A", harnessId: "claude-code", modelId: "old" }
  const detail = { id: "A", harnessId: "claude-code", modelId: "current" }
  const choices: string[] = []
  const choose = (choice: { modelId: string }) => { choices.push(choice.modelId) }

  // Shown early from a row that is behind: the metadata corrects the model.
  const untouched = { current: null as string | null }
  initializeSessionChoice(untouched, detail, choose)
  assert.deepEqual(choices, ["current"])

  // A pick made before the metadata arrives stands, and later refreshes keep it too.
  const picked = { current: null as string | null }
  keepSessionChoice(picked, row)
  initializeSessionChoice(picked, detail, choose)
  assert.deepEqual(choices, ["current"])

  // The metadata still wins when the harness changed elsewhere, and a loaded session's marker is left alone.
  initializeSessionChoice(picked, { ...detail, harnessId: "codex", modelId: "other" }, choose)
  assert.deepEqual(choices, ["current", "other"])
  const loaded = { current: JSON.stringify(["A", "codex"]) }
  keepSessionChoice(loaded, row)
  assert.equal(loaded.current, JSON.stringify(["A", "codex"]))
  keepSessionChoice(untouched, null)
})

test("only a person's own listed session is shown from the menu's row", () => {
  const row = { id: "A", userId: "me", botId: null, isBotChat: false, status: "running" as const }
  assert.equal(rememberedSessionRow([row], "A", "me", false), row)
  assert.equal(rememberedSessionRow([row], "B", "me", false), undefined, "not listed")
  assert.equal(rememberedSessionRow([row], "A", undefined, false), undefined, "signed out")
  assert.equal(rememberedSessionRow([{ ...row, userId: "teammate" }], "A", "me", false), undefined, "shared by someone else")
  assert.equal(rememberedSessionRow([{ ...row, botId: "bot-1" }], "A", "me", false), undefined, "a bot's session")
  assert.equal(rememberedSessionRow([{ ...row, isBotChat: true }], "A", "me", false), undefined, "a bot chat")
  assert.equal(rememberedSessionRow([{ ...row, status: "waiting_approval" as const }], "A", "me", false), undefined, "waiting on an approval")
  assert.equal(rememberedSessionRow([row], "A", "me", true), undefined, "a Slack conversation")
})

test("remembered events say by themselves that a conversation is a Slack one", () => {
  assert.equal(fromSlack([message("A", 1)]), false)
  assert.equal(fromSlack([message("A", 1), { ...message("A", 2), payload: { text: "hi", source: { ts: "1.2" } } }]), true)
  assert.equal(fromSlack([message("A", 1), { ...message("A", 2), kind: "conversation_changed", payload: { ts: "1.2" } }]), true)
})

test("a message names no model until the session shown early has its metadata or a pick made by hand", () => {
  const shownEarly = { current: null as string | null }
  assert.equal(messageModel(shownEarly, false, "row-model"), undefined, "the server keeps the session's own model")
  keepSessionChoice(shownEarly, { id: "A", harnessId: "claude-code" })
  assert.equal(messageModel(shownEarly, false, "picked"), "picked")
  assert.equal(messageModel({ current: JSON.stringify(["A", "claude-code"]) }, undefined, "loaded"), "loaded")
  assert.equal(messageModel({ current: JSON.stringify(["A", "claude-code"]) }, true, "bot"), undefined, "a bot chat never names one")
})

test("a level saved at a newer revision is not put back by a snapshot requested before it", () => {
  const issued = { current: 3 }, applied = { current: 2 }
  const load = issued.current
  let effort = "low"
  assert.equal(applySavedChange(() => true, issued, applied, () => { effort = "high" }), true)
  applySessionRevision(load, applied, () => { effort = "low" })
  assert.equal(effort, "high")

  // A save that lands after its session was left does not make the open session's load stale.
  const next = { issued: { current: 7 }, applied: { current: 6 } }
  let loaded = false
  assert.equal(applySavedChange(() => false, next.issued, next.applied, () => { effort = "other session" }), false)
  applySessionRevision(7, next.applied, () => { loaded = true })
  assert.equal(effort, "high")
  assert.equal(loaded, true)
})
