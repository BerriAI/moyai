import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import type { Bot, Outcome, OutcomePost, Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { outcomeStore } from "../plugins/outcomes/store.js"

// Shared by the goal and outcome characterization tests. Everything here goes
// through the server's public surfaces: HTTP routes and the orchestration MCP
// endpoint, on a server built by createServer. That is what lets the tests keep
// passing when goals and outcomes move to their own storage slices.
//
// Five helpers reach past those surfaces, because nothing public does what they
// need. They are the only lines to repoint if the code they call moves:
//  - testServer keeps the wake poller and the goal watchdog off their timers,
//    and deliverDueWakes and sweepGoals run them at a chosen time instead;
//  - seedFeedPost and seedOwnSchedule write the two kinds of outcome row that
//    no route or tool creates any more.

export const OWNER = "user-dev"

type ServerDeps = NonNullable<Parameters<typeof createServer>[0]>
export type TestServer = Awaited<ReturnType<typeof createServer>>

/**
 * A dev-auth server whose every request is the owner's. Pass `localDataDir` or
 * `databaseUrl` to pick the backend.
 *
 * Its wake poller and goal watchdog never start on their own timers, and the
 * turns it queues are never started in a sandbox. A test delivers checks, runs
 * the watchdog and plays turns itself, at the time it chooses, so nothing moves
 * behind its back and a server on a shared test database touches only its own
 * sessions.
 */
export async function testServer(deps: Pick<ServerDeps, "localDataDir"> & { databaseUrl?: string; secret?: string } = {}) {
  const server = await createServer({
    config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "dev",
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: "https://moyai.example.test",
      MOYAI_SESSION_SECRET: deps.secret ?? randomBytes(24).toString("hex"),
      ...(deps.databaseUrl && { DATABASE_URL: deps.databaseUrl }),
    }),
    ...(deps.localDataDir && { localDataDir: deps.localDataDir }),
    sandboxes: new WarmEndpointPoolProvider([]),
  })
  // The server arms both timers when it takes its first request, which has not happened yet.
  Object.assign(server.orchestrator.wakes, { start() {} })
  Object.assign(server.orchestrator.goals, { start() {} })
  Object.assign(server.orchestrator, { dispatchTaskFollowup() {} })
  return server
}

export function bot(patch: Partial<Bot> = {}): Bot {
  const now = new Date().toISOString()
  return {
    id: "bot-growth", name: "oss-growth", description: "", ownerId: OWNER, avatarIcon: "moyai", avatarColor: "original",
    harnessId: "claude-code", blueprintId: "portable-default", modelId: "example", systemPrompt: "",
    maxChildSessions: 4, enabled: true, createdAt: now, updatedAt: now, ...patch,
  }
}

/**
 * A running turn the session's owner started in the web app, which is the turn
 * the orchestration tools are mounted on. Returns the run id.
 */
export async function ownerTurn({ store }: Pick<TestServer, "store">, session: Pick<Session, "id">, prompt = "work") {
  return turn(store, session, prompt, true)
}

/** A running automation turn: started for the owner, but nobody typed it, so it carries no owner authority. */
export async function unattendedTurn({ store }: Pick<TestServer, "store">, session: Pick<Session, "id">, prompt = "work") {
  return turn(store, session, prompt, false)
}

async function turn(store: TestServer["store"], session: Pick<Session, "id">, prompt: string, owner: boolean) {
  const current = (await store.updateSession(session.id, { sandboxId: `sbx-${session.id}`, writerEpoch: 1 }))!
  const id = `run-${randomUUID()}`
  await store.createRun({
    id, sessionId: session.id, operationKey: `op-${id}`, status: "running", prompt,
    harnessId: current.harnessId, modelId: current.modelId, sandboxId: current.sandboxId, writerEpoch: 1,
    initiatorUserId: current.userId, initiatorSource: owner ? "web" : "automation",
    traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  await store.appendEvent(session.id, id, "user_message", { text: prompt, ...(!owner && { background: true }) })
  return id
}

/** The turn ended: the harness exited and the run is no longer unfinished. */
export async function endTurn({ store }: Pick<TestServer, "store">, runId: string) {
  await store.updateRun(runId, { status: "completed", finishedAt: new Date().toISOString() })
}

/**
 * Delivers every timer due at `at` the way the wake poller does, and returns
 * the turns that were queued, oldest first, now running. `first` is the step
 * that makes a check deliverable, such as ending the turn in front of it or
 * the owner's resume; it runs after the existing turns are noted.
 */
export async function deliverDueWakes(
  { orchestrator, store }: Pick<TestServer, "orchestrator" | "store">, sessionId: string, at: Date, first?: () => Promise<unknown>,
) {
  const before = new Set((await store.listRuns(sessionId)).map(run => run.id))
  await first?.()
  await orchestrator.wakes.tick(at)
  const queued = (await store.listRuns(sessionId)).filter(run => !before.has(run.id)).reverse()
  for (const run of queued) assert.equal(run.status, "queued")
  // What the dispatcher does next: the turn starts running in the session's sandbox.
  return Promise.all(queued.map(async run => (await store.updateRun(run.id, { status: "running" }))!))
}

export type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> }

/** Calls the orchestration MCP endpoint the way a sandbox does for the given run. */
export function orchestrationMcp({ app, config, store }: Pick<TestServer, "app" | "config" | "store">) {
  const request = async (runId: string, method: string, params: Record<string, unknown> = {}) => {
    const run = (await store.getRun(runId))!
    const session = (await store.getSession(run.sessionId))!
    const { token } = internalMcpAccess(config, "orchestration", {
      runId, sessionId: run.sessionId, userId: run.initiatorUserId ?? session.userId, writerEpoch: run.writerEpoch, sandboxId: run.sandboxId!,
    })
    const response = await app.inject({
      method: "POST", url: `/api/internal/orchestration/${runId}`,
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method, params },
    })
    assert.equal(response.statusCode, 200, response.body)
    return JSON.parse(response.body) as { result?: { tools?: Array<{ name: string }> } & ToolResult; error?: unknown }
  }
  const raw = async (runId: string, name: string, args: Record<string, unknown> = {}) => {
    const { result } = await request(runId, "tools/call", { name, arguments: args })
    assert.ok(result, `expected a result from ${name}`)
    return result
  }
  return {
    tools: async (runId: string) => (await request(runId, "tools/list")).result!.tools!.map(tool => tool.name),
    raw,
    /** The parsed body of a successful call. */
    async ok(runId: string, name: string, args: Record<string, unknown> = {}) {
      const result = await raw(runId, name, args)
      assert.notEqual(result.isError, true, `${name} failed: ${result.content.map(part => part.text).join("\n")}`)
      return JSON.parse(result.content.at(-1)!.text)
    },
    /** The parsed body of a refused call: the JSON a harness reads after the error line. */
    async refused(runId: string, name: string, args: Record<string, unknown> = {}) {
      const result = await raw(runId, name, args)
      assert.equal(result.isError, true, `${name} should have been refused: ${result.content.map(part => part.text).join("\n")}`)
      const body = result.content.at(-1)!.text
      try { return JSON.parse(body) as { error: string; [key: string]: unknown } }
      catch { return { error: body } }
    },
  }
}

/** Runs the goal watchdog as if the server's clock read `at`. */
export async function sweepGoals({ orchestrator }: Pick<TestServer, "orchestrator">, at: Date) {
  await orchestrator.goals.sweep(at)
}

/** Milliseconds between two ISO timestamps. */
export const between = (from: string, to: string) => Date.parse(to) - Date.parse(from)

// Neither of these rows can be made through a public entry point today: nothing
// writes feed posts any more, and only outcomes from before bots' schedules
// became ordinary automations have a schedule of their own.

/** A feed post from before posts stopped being written; people can still read the ones they have. */
export async function seedFeedPost({ store }: Pick<TestServer, "store">, post: OutcomePost) {
  return outcomeStore(store).addOutcomePost(post)
}

/** Gives an outcome its own check-in automation, as outcomes created with a schedule used to have. */
export async function seedOwnSchedule({ store }: Pick<TestServer, "store">, outcome: Outcome, automationId: string, cronExpression: string) {
  return outcomeStore(store).upsertOutcome({ ...outcome, automationId, cronExpression })
}
