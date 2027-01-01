import assert from "node:assert/strict"
import test from "node:test"
import type { Run, SessionEvent } from "@moyai/shared"
import { applySessionRevision, applySubmittedRun, coalesceSessionRefresh, initializeSessionChoice, openCreatedSession, openSessionTranscript, refreshSessionSnapshot, SessionTranscriptCache } from "../src/sessionTranscript"
import { slackTimeline } from "../src/components/slackTimeline"
import { selectCompactionStartedAt, type SessionTimeline } from "../src/components/sessionTimeline"
import { computeFollowUpRuns } from "../src/sessionQueue"
import { profileAfterDraftCreation, type AppliedProfile } from "../src/modelSelection"

interface Detail { session: { id: string }; events: SessionEvent[]; runs: Run[]; approvals: never[] }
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
  const revision = { issued: { current: 0 }, applied: { current: 0 } }
  let nextFrame = 1
  let gate: Promise<void> | undefined

  const open = (id: string, cache: SessionTranscriptCache, initial?: Detail, onLoaded?: (detail: Detail) => void, onRemembered?: () => boolean) => openSessionTranscript<Detail>({
    id, cache, initial, revision,
    onRemembered: onRemembered && (() => { log.push("remembered"); return onRemembered() }),
    getSession: async (sessionId, metadataOnly) => {
      requests.push({ id: sessionId, metadataOnly })
      await gate
      const sessionRuns = runs[sessionId] ?? []
      return {
        session: { id: sessionId }, events: metadataOnly ? [] : [...server[sessionId]],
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
    onError: error => { throw error },
  })
  // The server replays everything after the cursor, as GET /events?afterSeq= does.
  const replay = (sub: Subscription, ...extra: SessionEvent[]) => {
    for (const evt of [...extra, ...server[sub.id].filter(e => e.seq > sub.afterSeq)]) sub.emit(evt)
  }
  const flushFrames = () => {
    for (const [handle, callback] of [...frames]) { frames.delete(handle); callback() }
  }
  return {
    open, replay, flushFrames, requests, subscriptions, log, timelines, loaded, accepted, frames, runs, revision,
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

test("a kept transcript draws before the request answers when the session is already shown", async () => {
  const server = { A: [message("A", 1), message("A", 2)] }
  const h = harness(server)
  const cache = new SessionTranscriptCache()
  cache.remember("A", [...server.A])
  const release = h.hold()
  const view = h.open("A", cache, undefined, undefined, () => true)
  // The tap paints first: nothing is drawn in its frame, only in the one after.
  h.flushFrames()
  assert.deepEqual(h.log, [])
  h.flushFrames()
  // The request is out and unanswered, and the two kept messages are already drawn.
  assert.deepEqual(h.requests, [{ id: "A", metadataOnly: true }])
  assert.deepEqual(h.log, ["remembered", "timeline:2"])
  assert.deepEqual(texts(h.timelines[0]), ["A-1", "A-2"])
  assert.equal(h.subscriptions.length, 0)

  release()
  await settle()
  // The answer applies its metadata and opens the stream after the kept events, without drawing them again.
  assert.deepEqual(h.log, ["remembered", "timeline:2", "loaded:A", "subscribe:A:2"])
  assert.equal(h.timelines.length, 1)
  server.A.push(message("A", 3))
  h.replay(h.subscriptions[0], message("A", 2))
  h.flushFrames()
  assert.deepEqual(h.accepted, [3])
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-1", "A-2", "A-3"])
  view.close()
  assert.deepEqual(cache.take("A")?.map(e => e.seq), [1, 2, 3])
})

test("a change made while a kept transcript waits for its answer keeps that answer from applying over it", async () => {
  const server = { A: [message("A", 1)] }
  let refreshes = 0
  const h = harness(server, undefined, () => { refreshes++ })
  const cache = new SessionTranscriptCache()
  cache.remember("A", [...server.A])
  const release = h.hold()
  const view = h.open("A", cache, undefined, undefined, () => true)
  h.flushFrames()
  h.flushFrames()
  // The person changes the session, which the app applies as a revision newer than the request still out.
  h.revision.applied.current = ++h.revision.issued.current
  release()
  await settle()
  // The older answer is not applied. A fresh one is asked for, and the stream still opens after the kept events.
  assert.deepEqual(h.log, ["remembered", "timeline:1", "subscribe:A:1"])
  assert.equal(h.loaded.length, 0)
  assert.equal(refreshes, 1)
  view.close()
})

test("a kept transcript waits for the request when the caller cannot show the session yet", async () => {
  const server = { A: [message("A", 1)], B: [message("B", 1)] }
  const h = harness(server)
  const cache = new SessionTranscriptCache()
  cache.remember("A", [...server.A])
  const release = h.hold()
  const view = h.open("A", cache, undefined, undefined, () => false)
  h.flushFrames()
  h.flushFrames()
  assert.deepEqual(h.log, ["remembered"])
  release()
  await settle()
  assert.deepEqual(h.log, ["remembered", "loaded:A", "timeline:1", "subscribe:A:1"])
  view.close()

  // An answer that lands between the two frames draws as before, and the second frame is withdrawn.
  h.log.length = 0
  const fast = h.open("A", cache, undefined, undefined, () => true)
  h.flushFrames()
  assert.equal(h.frames.size, 1)
  await settle()
  assert.equal(h.frames.size, 0)
  assert.deepEqual(h.log, ["loaded:A", "timeline:1", "subscribe:A:1"])
  fast.close()

  // So is the frame of a view that closes first.
  h.log.length = 0
  h.open("A", cache, undefined, undefined, () => true).close()
  assert.equal(h.frames.size, 0)
  await settle()
  assert.deepEqual(h.log, [])

  // Nothing is kept for B, and a created session brings its own detail, so neither asks.
  h.log.length = 0
  h.open("B", cache, undefined, undefined, () => true)
  h.open("A", cache, { session: { id: "A" }, events: [message("A", 1)], runs: [], approvals: [] }, undefined, () => true)
  assert.equal(h.frames.size, 0)
})

test("an empty kept transcript and a failed request draw nothing early", async () => {
  const h = harness({ A: [] })
  const cache = new SessionTranscriptCache()
  cache.remember("A", [])
  h.open("A", cache, undefined, undefined, () => true)
  assert.equal(h.frames.size, 0, "there is nothing to draw, and the session may be a draft only the answer describes")

  // A request that fails between the two frames withdraws the second, so the error is not followed by the session.
  const frames = new Map<number, () => void>()
  const seen: string[] = []
  let next = 1
  cache.remember("B", [message("B", 1)])
  openSessionTranscript<Detail>({
    id: "B", cache, revision: { issued: { current: 0 }, applied: { current: 0 } },
    getSession: async () => { throw new Error("offline") },
    subscribe: () => () => {},
    requestFrame: callback => { frames.set(next, callback); return next++ },
    cancelFrame: handle => { frames.delete(handle) },
    onRemembered: () => { seen.push("remembered"); return true },
    onLoaded: () => { seen.push("loaded") },
    onTimeline: () => { seen.push("timeline") },
    onEvent: () => {},
    onError: error => { seen.push(`error:${error.message}`) },
  })
  for (const [handle, callback] of [...frames]) { frames.delete(handle); callback() }
  assert.equal(frames.size, 1)
  await settle()
  assert.equal(frames.size, 0)
  assert.deepEqual(seen, ["error:offline"])
})

test("a kept transcript drawn early is redrawn when shared history is presented", async () => {
  const server = { A: [message("A", 1), message("A", 2)] }
  const h = harness(server)
  const cache = new SessionTranscriptCache()
  cache.remember("A", [...server.A])
  const release = h.hold()
  const view = h.open("A", cache, undefined, undefined, () => true)
  h.flushFrames()
  h.flushFrames()
  view.present(events => events.slice(1))
  assert.deepEqual(texts(h.timelines.at(-1)!), ["A-2"])
  release()
  await settle()
  assert.equal(h.timelines.length, 2)
  assert.equal(h.subscriptions[0].afterSeq, 2, "the cursor stays on the kept event log")
  view.close()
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
