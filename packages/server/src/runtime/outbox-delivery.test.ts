// Characterization tests written before the core/durable refactor (#2114).
// They pin what the session command outbox promises today: a queued command is sent,
// a failed send is tried again instead of being dropped, a session's commands keep their
// order, and a command that was acknowledged is never sent again. The relay is driven
// through startOutbox / startTurnReconciliation and the store's public methods only.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { describe, it, type TestContext } from "node:test"
import pg from "pg"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { PostgresStore, type SessionCommand } from "../db/store.js"
import { startOutbox, startTurnReconciliation } from "./outbox.js"

type Send = Parameters<typeof startOutbox>[1]

function command(sessionId: string, name: string, kind: SessionCommand["kind"] = "turn"): SessionCommand {
  return { id: `${sessionId}-${name}`, sessionId, runId: `${sessionId}-run`, kind }
}

// Lets already resolved promises and immediates run. The relay's own timers are mocked in
// the tests that call this, so nothing here waits on the clock.
async function settle() {
  for (let turn = 0; turn < 50; turn++) await new Promise<void>(resolve => setImmediate(resolve))
}

function gate() {
  let open!: () => void
  const opened = new Promise<void>(resolve => { open = resolve })
  return { opened, open }
}

// A queue with the store's rules: only the oldest unsent command of a session is offered,
// and a command leaves the queue only after its send returned.
function fakeQueue(options: { pushConnected?: boolean } = {}) {
  const queue: SessionCommand[] = []
  const claimedElsewhere = new Set<string>()
  let notify = () => {}
  let scans = 0
  let failNextScan = false
  const isHead = (candidate: SessionCommand) => queue.find(entry => entry.sessionId === candidate.sessionId) === candidate
  const store: Parameters<typeof startOutbox>[0] = {
    subscribeCommands: onNotify => {
      notify = onNotify
      return () => { notify = () => {} }
    },
    isEventPushConnected: () => options.pushConnected ?? false,
    pendingCommands: async () => {
      scans++
      // A real query gives the event loop a turn. Without one, a relay that retried in a
      // tight loop would hang these tests instead of failing them.
      await new Promise<void>(resolve => setImmediate(resolve))
      if (failNextScan) {
        failNextScan = false
        throw new Error("database unavailable")
      }
      return queue.filter(isHead)
    },
    dispatchCommand: async (candidate, send) => {
      if (!queue.includes(candidate) || !isHead(candidate) || claimedElsewhere.has(candidate.id)) return false
      await send(candidate, true, candidate.id)
      queue.splice(queue.indexOf(candidate), 1)
      return true
    },
  }
  return {
    store,
    queue,
    claimedElsewhere,
    get scans() { return scans },
    failNextScan() { failNextScan = true },
    /** Queues commands and tells the relay, as a committed enqueue does. */
    enqueue(...commands: SessionCommand[]) {
      queue.push(...commands)
      notify()
    },
    /** Queues commands as if their notification never arrived. */
    enqueueSilently(...commands: SessionCommand[]) {
      queue.push(...commands)
    },
  }
}

function relay(t: TestContext, fake: ReturnType<typeof fakeQueue>, send: Send) {
  // The relay polls on an interval and backs off by the clock. Owning both keeps these tests exact.
  t.mock.timers.enable({ apis: ["setInterval", "Date"] })
  t.mock.method(console, "warn", () => {})
  const stop = startOutbox(fake.store, send)
  let stopped: Promise<void> | undefined
  const stopOnce = () => stopped ??= stop()
  t.after(stopOnce)
  return { stop: stopOnce, tick: async (ms: number) => { t.mock.timers.tick(ms); await settle() } }
}

describe("session command outbox", { timeout: 20_000 }, () => {
  it("sends every command that was queued before it started, once, keeping each session's order", async t => {
    const fake = fakeQueue()
    const sessions = ["a", "b", "c"]
    for (const name of ["1", "2", "3", "4"]) fake.enqueueSilently(...sessions.map(session => command(session, name)))
    const sent: SessionCommand[] = []
    const { stop } = relay(t, fake, async queued => { sent.push(queued) })
    await settle()
    await stop()
    assert.equal(sent.length, 12)
    assert.equal(new Set(sent.map(queued => queued.id)).size, 12)
    for (const session of sessions) {
      assert.deepEqual(sent.filter(queued => queued.sessionId === session).map(queued => queued.id),
        ["1", "2", "3", "4"].map(name => `${session}-${name}`))
    }
    assert.deepEqual(fake.queue, [])
  })

  it("sends a command as soon as the store announces it, without waiting for a poll", async t => {
    const fake = fakeQueue({ pushConnected: true })
    const sent: string[] = []
    relay(t, fake, async queued => { sent.push(queued.id) })
    await settle()
    assert.deepEqual(sent, [])
    fake.enqueue(command("a", "1"), command("a", "2"))
    await settle()
    assert.deepEqual(sent, ["a-1", "a-2"])
  })

  it("passes the send the command as queued, with its kind", async t => {
    const fake = fakeQueue()
    const queued = [command("a", "turn", "turn"), command("a", "approval", "approval"), command("a", "interrupt", "interrupt")]
    fake.enqueueSilently(...queued)
    const sent: SessionCommand[] = []
    relay(t, fake, async received => { sent.push(received) })
    await settle()
    assert.deepEqual(sent, queued)
  })

  it("finds a command whose notification was lost on its next poll", async t => {
    const fake = fakeQueue({ pushConnected: false })
    const sent: string[] = []
    const { tick } = relay(t, fake, async queued => { sent.push(queued.id) })
    await settle()
    fake.enqueueSilently(command("a", "1"))
    await settle()
    assert.deepEqual(sent, [], "nothing told the relay yet")
    await tick(500)
    assert.deepEqual(sent, ["a-1"])
  })

  it("still finds a lost notification while push is connected, on a slower poll that spares the store", async t => {
    const fake = fakeQueue({ pushConnected: true })
    const sent: string[] = []
    const { tick } = relay(t, fake, async queued => { sent.push(queued.id) })
    for (let elapsed = 0; elapsed < 5000; elapsed += 500) await tick(500)
    assert.ok(fake.scans <= 3, `an idle relay with push connected scanned ${fake.scans} times in 5 seconds`)
    fake.enqueueSilently(command("a", "1"))
    for (let elapsed = 0; elapsed < 6000 && !sent.length; elapsed += 500) await tick(500)
    assert.deepEqual(sent, ["a-1"])
  })

  it("polls the store about every half second while push is disconnected", async t => {
    const fake = fakeQueue({ pushConnected: false })
    const { tick } = relay(t, fake, async () => {})
    for (let elapsed = 0; elapsed < 5000; elapsed += 500) await tick(500)
    assert.ok(fake.scans >= 8, `expected frequent polling without push, saw ${fake.scans} scans in 5 seconds`)
  })

  it("tries a failed send again instead of dropping the command, and holds back that session's later commands", async t => {
    const fake = fakeQueue()
    fake.enqueueSilently(command("a", "1"), command("a", "2"), command("b", "1"))
    const attempts: string[] = []
    const acknowledged: string[] = []
    let failures = 1
    const { tick } = relay(t, fake, async queued => {
      attempts.push(queued.id)
      if (queued.id === "a-1" && failures-- > 0) throw new Error("Temporal unavailable")
      acknowledged.push(queued.id)
    })
    await settle()
    assert.deepEqual(attempts, ["a-1", "b-1"], "the other session is not blocked, the later command waits")
    assert.deepEqual(acknowledged, ["b-1"])
    assert.deepEqual(fake.queue.map(queued => queued.id), ["a-1", "a-2"])
    await tick(500)
    assert.deepEqual(acknowledged, ["b-1", "a-1", "a-2"])
    assert.deepEqual(attempts.filter(id => id === "a-1").length, 2)
    assert.deepEqual(attempts.filter(id => id !== "a-1"), ["b-1", "a-2"], "commands that were acknowledged are not sent again")
    assert.deepEqual(fake.queue, [])
  })

  it("keeps retrying a command for as long as its send fails, without sending it twice once it succeeds", async t => {
    const fake = fakeQueue()
    fake.enqueueSilently(command("a", "1"))
    let attempts = 0
    let healthy = false
    const { tick } = relay(t, fake, async () => {
      attempts++
      if (!healthy) throw new Error("Temporal unavailable")
    })
    await settle()
    for (let round = 0; round < 6; round++) await tick(500)
    assert.ok(attempts >= 4, `expected repeated attempts, saw ${attempts}`)
    assert.equal(fake.queue.length, 1, "the command is still queued")
    healthy = true
    const before = attempts
    for (let round = 0; round < 6; round++) await tick(500)
    assert.equal(attempts, before + 1)
    assert.deepEqual(fake.queue, [])
  })

  it("waits before retrying a failed send instead of retrying in a tight loop", async t => {
    const fake = fakeQueue()
    fake.enqueueSilently(command("a", "1"))
    let attempts = 0
    const { tick } = relay(t, fake, async () => {
      attempts++
      throw new Error("Temporal unavailable")
    })
    await settle()
    assert.equal(attempts, 1)
    // New work arriving does not cut the backoff short.
    fake.enqueue(command("b", "1"))
    await settle()
    assert.equal(attempts, 1)
    await tick(499)
    assert.equal(attempts, 1)
  })

  it("recovers when reading the queue fails", async t => {
    const fake = fakeQueue()
    fake.enqueueSilently(command("a", "1"))
    fake.failNextScan()
    const sent: string[] = []
    const { tick } = relay(t, fake, async queued => { sent.push(queued.id) })
    await settle()
    assert.deepEqual(sent, [])
    await tick(500)
    assert.deepEqual(sent, ["a-1"])
  })

  it("does not send a command another replica holds, and does not spin on it", async t => {
    const fake = fakeQueue({ pushConnected: true })
    fake.claimedElsewhere.add("a-1")
    fake.enqueueSilently(command("a", "1"), command("a", "2"))
    const sent: string[] = []
    relay(t, fake, async queued => { sent.push(queued.id) })
    await settle()
    assert.deepEqual(sent, [])
    assert.ok(fake.scans <= 2, `scanned ${fake.scans} times for a command it could not claim`)
    // The other replica finishes and commits, which notifies every relay.
    fake.queue.shift()
    fake.enqueue()
    await settle()
    assert.deepEqual(sent, ["a-2"])
  })

  it("sends to several sessions at once, but to no more than four", async t => {
    const fake = fakeQueue()
    const sessions = Array.from({ length: 10 }, (_, index) => `s${index}`)
    fake.enqueueSilently(...sessions.map(session => command(session, "1")))
    const release = gate()
    let inFlight = 0
    let most = 0
    const sent: string[] = []
    relay(t, fake, async queued => {
      most = Math.max(most, ++inFlight)
      await release.opened
      inFlight--
      sent.push(queued.id)
    })
    try {
      await settle()
      assert.equal(inFlight, 4)
    } finally {
      release.open()
    }
    await settle()
    assert.equal(most, 4)
    assert.deepEqual(sent.toSorted(), sessions.map(session => `${session}-1`).toSorted())
  })

  it("never sends two commands of one session at the same time", async t => {
    const fake = fakeQueue()
    fake.enqueueSilently(...["1", "2", "3"].flatMap(name => [command("a", name), command("b", name)]))
    const inFlight = new Set<string>()
    const sent: string[] = []
    // Recorded, not thrown: the relay would take a throw here for a failed send and retry it.
    const overlapped: string[] = []
    relay(t, fake, async queued => {
      if (inFlight.has(queued.sessionId)) overlapped.push(queued.id)
      inFlight.add(queued.sessionId)
      await settle()
      inFlight.delete(queued.sessionId)
      sent.push(queued.id)
    })
    for (let round = 0; round < 10 && sent.length < 6; round++) await settle()
    assert.deepEqual(overlapped, [], "a command started while an earlier one of its session was still being sent")
    assert.deepEqual(sent.filter(id => id.startsWith("a-")), ["a-1", "a-2", "a-3"])
    assert.deepEqual(sent.filter(id => id.startsWith("b-")), ["b-1", "b-2", "b-3"])
  })

  it("waits for the send in flight when it stops, and sends nothing afterwards", async t => {
    const fake = fakeQueue()
    fake.enqueueSilently(command("a", "1"), command("a", "2"))
    const release = gate()
    const started: string[] = []
    const { stop, tick } = relay(t, fake, async queued => {
      started.push(queued.id)
      await release.opened
    })
    let stopped = false
    let stopping: Promise<void> | undefined
    try {
      await settle()
      assert.deepEqual(started, ["a-1"])
      stopping = stop().then(() => { stopped = true })
      await settle()
      assert.equal(stopped, false, "stop waits for the send that already started")
    } finally {
      release.open()
    }
    await stopping
    assert.deepEqual(fake.queue.map(queued => queued.id), ["a-2"], "the finished send was acknowledged")
    fake.enqueue(command("b", "1"))
    for (let round = 0; round < 12; round++) await tick(500)
    assert.deepEqual(started, ["a-1"])
  })
})

describe("lost turn reconciliation", { timeout: 20_000 }, () => {
  type Candidate = Awaited<ReturnType<Parameters<typeof startTurnReconciliation>[0]["turnRecoveryCandidates"]>>[number]

  function candidates(count: number): Candidate[] {
    return Array.from({ length: count }, (_, index) => ({ id: `command-${index + 1}`, sessionId: `session-${index + 1}`, seq: String(index + 1) }))
  }

  function reconciler(t: TestContext, all: Candidate[], requeue: (candidate: Candidate) => Promise<void> = async () => {}) {
    t.mock.timers.enable({ apis: ["setInterval"] })
    t.mock.method(console, "warn", () => {})
    const pages: string[] = []
    const requeued: string[] = []
    // Recorded, not asserted in place: the loop under test swallows what a requeue throws.
    const workflowChecks = new Set<unknown>()
    const needsRestart = async () => true
    const stop = startTurnReconciliation({
      turnRecoveryCandidates: async (afterSeq, limit) => {
        pages.push(afterSeq)
        await new Promise<void>(resolve => setImmediate(resolve))
        return all.filter(candidate => Number(candidate.seq) > Number(afterSeq)).slice(0, limit)
      },
      requeueLostTurns: async (candidate, workflowNeedsRestart) => {
        workflowChecks.add(workflowNeedsRestart)
        requeued.push(candidate.id)
        await requeue(candidate)
      },
    }, needsRestart)
    let stopped: Promise<void> | undefined
    const stopOnce = () => stopped ??= stop()
    t.after(stopOnce)
    return { pages, requeued, workflowChecks, needsRestart, stop: stopOnce, poll: async () => { t.mock.timers.tick(5000); await settle() } }
  }

  it("checks for lost turns as soon as it starts", async t => {
    const { pages, requeued, workflowChecks, needsRestart } = reconciler(t, candidates(3))
    await settle()
    assert.deepEqual(pages, ["0"])
    assert.deepEqual(requeued, ["command-1", "command-2", "command-3"])
    assert.deepEqual([...workflowChecks], [needsRestart], "the caller's workflow check is what reaches the store")
  })

  it("works through a long list page by page without skipping a turn, then starts over", async t => {
    const all = candidates(40)
    const { pages, requeued, poll } = reconciler(t, all)
    await settle()
    for (let round = 0; round < 40 && new Set(requeued).size < all.length; round++) await poll()
    assert.deepEqual(requeued.slice(0, all.length), all.map(candidate => candidate.id), "every turn once, oldest first")
    assert.ok(pages.length > 2, "the list did not fit in one page")
    // After the last page the next pass begins again from the start.
    const seen = requeued.length
    for (let round = 0; round < 4 && requeued.length === seen; round++) await poll()
    assert.equal(pages.at(-1), "0")
    assert.equal(requeued[seen], "command-1")
  })

  it("keeps checking the other turns when one cannot be requeued, and tries it again on a later pass", async t => {
    let failures = 1
    const { requeued, poll } = reconciler(t, candidates(5), async candidate => {
      if (candidate.id === "command-2" && failures-- > 0) throw new Error("database unavailable")
    })
    await settle()
    assert.deepEqual(requeued.toSorted(), ["command-1", "command-2", "command-3", "command-4", "command-5"])
    await poll()
    assert.equal(requeued.filter(id => id === "command-2").length, 2)
  })

  it("waits for the pass in flight when it stops, and checks nothing afterwards", async t => {
    const release = gate()
    const { requeued, stop, poll } = reconciler(t, candidates(2), () => release.opened)
    let stopped = false
    let stopping: Promise<void> | undefined
    try {
      await settle()
      stopping = stop().then(() => { stopped = true })
      await settle()
      assert.equal(stopped, false)
    } finally {
      release.open()
    }
    await stopping
    const seen = requeued.length
    await poll()
    await poll()
    assert.equal(requeued.length, seen)
  })
})

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

// A relay claims every pending command in its database, so it must never run against the
// database other test files share. Each test gets its own.
async function isolatedStores(t: TestContext) {
  const database = `moyai_outbox_delivery_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl })
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
  } catch (error) {
    await admin.end()
    throw error
  }
  const url = new URL(databaseUrl!)
  if (url.protocol === "socket:") url.searchParams.set("db", database)
  else url.pathname = `/${database}`
  const stores: PostgresStore[] = []
  const stops: Array<() => Promise<void>> = []
  t.after(async () => {
    try {
      await Promise.all(stops.map(stop => stop()))
      await Promise.all(stores.map(store => store.close()))
      // Closed sockets can take a moment to disappear server-side.
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rows } = await admin.query("SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = $1", [database])
        if (rows[0].open === 0) break
        await delay(50)
      }
      await admin.query(`DROP DATABASE "${database}"`)
    } finally {
      await admin.end()
    }
  })
  function connect() {
    const store = new PostgresStore(new pg.Pool({ connectionString: url.toString(), max: 6 }))
    stores.push(store)
    return store
  }
  const store = connect()
  await store.init()
  /** A session with one unfinished run that its commands belong to. */
  async function session() {
    const id = randomUUID()
    const now = new Date().toISOString()
    await store.createSession(SessionSchema.parse({
      id, title: "Outbox", userId: "outbox-user", harnessId: "h", blueprintId: "b", modelId: "m",
      createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
    await store.createRun(RunSchema.parse({
      id: `${id}-run`, sessionId: id, operationKey: id, status: "queued", prompt: "", harnessId: "h", modelId: "m",
      writerEpoch: 0, startedAt: now,
    }))
    return id
  }
  const enqueue = (queued: SessionCommand) => store.enqueue(queued, "outbox-user", null)
  return { store, connect, session, enqueue, stops }
}

describe("session command outbox on Postgres", { skip: !databaseUrl }, () => {
  it("stores a command enqueued twice under one id once, and sends it once", { timeout: 20_000 }, async t => {
    const { store, session, enqueue } = await isolatedStores(t)
    const id = await session()
    const queued = command(id, "1")
    await enqueue(queued)
    await enqueue(queued)
    assert.deepEqual(await store.pendingCommands(), [queued])
    const sent: string[] = []
    assert.equal(await store.dispatchCommand(queued, async received => { sent.push(received.id) }), true)
    assert.equal(await store.dispatchCommand(queued, async received => { sent.push(received.id) }), false)
    await enqueue(queued)
    assert.deepEqual(await store.pendingCommands(), [], "enqueueing an acknowledged command again does not revive it")
    assert.deepEqual(sent, [queued.id])
  })

  it("offers only each session's oldest unsent command, oldest first, and the next one once it is acknowledged", { timeout: 20_000 }, async t => {
    const { store, session, enqueue } = await isolatedStores(t)
    const [first, second] = [await session(), await session()]
    const queued = [command(first, "1"), command(second, "1", "interrupt"), command(first, "2", "approval"), command(second, "2")]
    for (const entry of queued) await enqueue(entry)
    assert.deepEqual(await store.pendingCommands(), [queued[0], queued[1]])
    assert.equal(await store.dispatchCommand(queued[2], async () => assert.fail("a later command jumped the queue")), false)
    assert.equal(await store.dispatchCommand(queued[0], async () => {}), true)
    assert.deepEqual(await store.pendingCommands(), [queued[1], queued[2]])
  })

  it("keeps a command whose send threw, and offers it again", { timeout: 20_000 }, async t => {
    const { store, session, enqueue } = await isolatedStores(t)
    const id = await session()
    const [first, second] = [command(id, "1"), command(id, "2", "interrupt")]
    await enqueue(first)
    await enqueue(second)
    await assert.rejects(store.dispatchCommand(first, async () => { throw new Error("Temporal unavailable") }), /Temporal unavailable/)
    assert.deepEqual(await store.pendingCommands(), [first], "still the session's oldest unsent command")
    const sent: string[] = []
    assert.equal(await store.dispatchCommand(first, async received => { sent.push(received.id) }), true)
    assert.equal(await store.dispatchCommand(second, async received => { sent.push(received.id) }), true)
    assert.deepEqual(sent, [first.id, second.id])
    assert.deepEqual(await store.pendingCommands(), [])
  })

  it("tells the send each command's place in the queue and whether it may start the session's workflow", { timeout: 20_000 }, async t => {
    const { store, session, enqueue } = await isolatedStores(t)
    const id = await session()
    const queued = [command(id, "1"), command(id, "2", "interrupt"), command(id, "3")]
    for (const entry of queued) await enqueue(entry)
    const calls: Array<{ id: string; allowWorkflowStart: boolean; seq: string }> = []
    for (const entry of queued) {
      await store.dispatchCommand(entry, async (received, allowWorkflowStart, seq) => {
        calls.push({ id: received.id, allowWorkflowStart, seq })
      })
    }
    assert.deepEqual(calls.map(call => call.id), queued.map(entry => entry.id))
    assert.ok(calls.every(call => /^\d+$/.test(call.seq)))
    assert.ok(BigInt(calls[0].seq) < BigInt(calls[1].seq) && BigInt(calls[1].seq) < BigInt(calls[2].seq))
    // The first turn may start the workflow. While that turn is delivered but its run has neither
    // been picked up nor finished, later commands may only signal the workflow that is there.
    assert.deepEqual(calls.map(call => call.allowWorkflowStart), [true, false, false])
  })

  it("delivers every command once and in session order with two relays on one database and failing sends", { timeout: 30_000 }, async t => {
    const { store, connect, session, enqueue, stops } = await isolatedStores(t)
    t.mock.method(console, "warn", () => {})
    const sessions = [await session(), await session(), await session(), await session()]
    const expected = new Map(sessions.map(id => [id, ["1", "2", "3", "4", "5"].map(name => `${id}-${name}`)]))
    const failOnce = new Set([`${sessions[0]}-1`, `${sessions[1]}-3`, `${sessions[2]}-5`])
    const attempts: string[] = []
    const acknowledged: string[] = []
    const total = sessions.length * 5
    const done = gate()
    const send: Send = async queued => {
      attempts.push(queued.id)
      await delay(2)
      if (failOnce.delete(queued.id)) throw new Error("Temporal unavailable")
      acknowledged.push(queued.id)
      if (acknowledged.length === total) done.open()
    }
    stops.push(startOutbox(store, send), startOutbox(connect(), send))
    // Interleave the sessions and keep enqueueing while both relays are already draining.
    for (const name of ["1", "2", "3", "4", "5"]) {
      for (const id of sessions) await enqueue(command(id, name, name === "4" ? "interrupt" : "turn"))
    }
    const deadline = new AbortController()
    try {
      await Promise.race([
        done.opened,
        delay(20_000, undefined, { signal: deadline.signal }).then(() => assert.fail(`only ${acknowledged.length} of ${total} commands were delivered`)),
      ])
    } finally {
      deadline.abort()
    }
    await Promise.all(stops.splice(0).map(stop => stop()))
    assert.equal(acknowledged.length, total, "no command was acknowledged twice")
    for (const [id, ids] of expected) {
      assert.deepEqual(acknowledged.filter(sent => sent.startsWith(id)), ids)
    }
    assert.equal(attempts.length, total + 3, "only the three failed sends were attempted again")
    assert.deepEqual(await store.pendingCommands(), [])
  })
})
