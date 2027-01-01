import assert from "node:assert/strict";
import { test } from "node:test";
import { type AfterHookError, HookRunner, HookTimeoutError } from "./hooks.js";

type Payloads = { turn: { prompt: string }; tool: { name: string; args: string[] } };
const never = () => new Promise<never>(() => {});

function collect() {
  const errors: AfterHookError[] = [];
  return { errors, runner: new HookRunner<Payloads>({ onAfterError: (e) => errors.push(e) }) };
}

for (const point of ["turn", "tool"] as const) {
  const payload = (point === "turn" ? { prompt: "hi" } : { name: "bash", args: ["ls"] }) as Payloads[typeof point];

  test(`before ${point}: a throw blocks and later hooks do not run`, async () => {
    const { runner } = collect();
    const boom = new Error("denied");
    let laterRan = false;
    runner.before(point, () => { throw boom; }, { name: "policy" });
    runner.before(point, () => { laterRan = true; });
    assert.deepEqual(await runner.runBefore(point, payload), { blocked: true, hook: "policy", reason: "threw", error: boom });
    assert.equal(laterRan, false);
  });

  test(`before ${point}: a rejection blocks`, async () => {
    const { runner } = collect();
    runner.before(point, async () => { throw new Error("denied"); });
    const result = await runner.runBefore(point, payload);
    assert.equal(result.blocked && result.reason, "threw");
  });

  test(`before ${point}: a timeout blocks, aborts the hook, and later hooks do not run`, async () => {
    const { runner } = collect();
    let signal: AbortSignal | undefined;
    let laterRan = false;
    runner.before(point, (_p, ctx) => { signal = ctx.signal; return never(); }, { name: "slow", timeoutMs: 10 });
    runner.before(point, () => { laterRan = true; });
    const result = await runner.runBefore(point, payload);
    assert.ok(result.blocked);
    assert.equal(result.hook, "slow");
    assert.equal(result.reason, "timeout");
    assert.ok(result.error instanceof HookTimeoutError);
    assert.equal(signal?.aborted, true);
    assert.equal(laterRan, false);
  });

  test(`after ${point}: a throw is reported and the next hook still runs`, async () => {
    const { runner, errors } = collect();
    const boom = new Error("broken observer");
    const seen: unknown[] = [];
    runner.after(point, () => { throw boom; }, { name: "bad" });
    runner.after(point, (p) => { seen.push(p); });
    await runner.runAfter(point, payload);
    assert.deepEqual(errors, [{ point, hook: "bad", reason: "threw", error: boom }]);
    assert.deepEqual(seen, [payload]);
  });

  test(`after ${point}: a timeout is reported and the next hook still runs`, async () => {
    const { runner, errors } = collect();
    let nextRan = false;
    runner.after(point, never, { name: "slow", timeoutMs: 10 });
    runner.after(point, () => { nextRan = true; });
    await runner.runAfter(point, payload);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.hook, "slow");
    assert.equal(errors[0]?.reason, "timeout");
    assert.ok(errors[0]?.error instanceof HookTimeoutError);
    assert.equal(nextRan, true);
  });
}

test("hooks run by order, then by registration order", async () => {
  const { runner } = collect();
  const calls: string[] = [];
  runner.before("turn", () => { calls.push("b"); });
  runner.before("turn", async () => { await new Promise((r) => setTimeout(r, 5)); calls.push("a"); }, { order: -1 });
  runner.before("turn", () => { calls.push("c"); });
  runner.before("turn", () => { calls.push("z"); }, { order: 10 });
  runner.before("turn", () => { calls.push("d"); });
  runner.after("turn", () => { calls.push("after-2"); }, { order: 2 });
  runner.after("turn", () => { calls.push("after-1"); }, { order: 1 });
  await runner.runBefore("turn", { prompt: "hi" });
  await runner.runAfter("turn", { prompt: "hi" });
  assert.deepEqual(calls, ["a", "b", "c", "d", "z", "after-1", "after-2"]);
});

test("before hooks can change the payload; returning nothing keeps it", async () => {
  const { runner } = collect();
  runner.before("tool", (p) => ({ ...p, args: [...p.args, "-l"] }));
  runner.before("tool", () => {});
  runner.before("tool", async (p) => ({ ...p, args: [...p.args, "-a"] }));
  assert.deepEqual(await runner.runBefore("tool", { name: "bash", args: ["ls"] }), {
    blocked: false,
    payload: { name: "bash", args: ["ls", "-l", "-a"] },
  });
});

test("after hooks cannot change the payload and points are kept apart", async () => {
  const { runner, errors } = collect();
  const payload = { prompt: "hi" };
  let toolRan = false;
  runner.after("turn", () => ({ prompt: "changed" }));
  runner.after("tool", () => { toolRan = true; });
  await runner.runAfter("turn", payload);
  assert.deepEqual(payload, { prompt: "hi" });
  assert.equal(toolRan, false);
  assert.deepEqual(errors, []);
});

test("no hooks: before passes the payload through and after resolves", async () => {
  const { runner } = collect();
  const payload = { prompt: "hi" };
  assert.deepEqual(await runner.runBefore("turn", payload), { blocked: false, payload });
  await runner.runAfter("turn", payload);
});

test("the returned function removes the hook", async () => {
  const { runner } = collect();
  const remove = runner.before("turn", () => { throw new Error("denied"); });
  remove();
  remove();
  assert.equal((await runner.runBefore("turn", { prompt: "hi" })).blocked, false);
});

test("the runner timeout applies when a hook sets none", async () => {
  const runner = new HookRunner<Payloads>({ timeoutMs: 10 });
  runner.before("turn", never);
  const result = await runner.runBefore("turn", { prompt: "hi" });
  assert.equal(result.blocked && result.reason, "timeout");
});

test("a synchronous hook that overruns its timeout blocks", async () => {
  const { runner } = collect();
  let signal: AbortSignal | undefined;
  runner.before("turn", (_p, ctx) => {
    signal = ctx.signal;
    const until = performance.now() + 30;
    while (performance.now() < until);
  }, { name: "busy", timeoutMs: 5 });
  const result = await runner.runBefore("turn", { prompt: "hi" });
  assert.ok(result.blocked);
  assert.equal(result.hook, "busy");
  assert.equal(result.reason, "timeout");
  assert.equal(signal?.aborted, true);
});

test("a synchronous hook that overruns its timeout and then throws is a timeout", async () => {
  const { runner } = collect();
  let signal: AbortSignal | undefined;
  runner.before("turn", (_p, ctx) => {
    signal = ctx.signal;
    const until = performance.now() + 30;
    while (performance.now() < until);
    throw new Error("late");
  }, { timeoutMs: 5 });
  const result = await runner.runBefore("turn", { prompt: "hi" });
  assert.equal(result.blocked && result.reason, "timeout");
  assert.equal(signal?.aborted, true);
});

test("a hook that rejects after its timeout leaves no unhandled rejection", async () => {
  const { runner } = collect();
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    runner.before("turn", () => new Promise((_r, reject) => setTimeout(() => reject(new Error("late")), 20)), { timeoutMs: 5 });
    assert.equal((await runner.runBefore("turn", { prompt: "hi" })).blocked, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a throwing error reporter does not fail runAfter", async () => {
  const runner = new HookRunner<Payloads>({ onAfterError: () => { throw new Error("reporter down"); } });
  let nextRan = false;
  runner.after("turn", () => { throw new Error("bad"); });
  runner.after("turn", () => { nextRan = true; });
  await runner.runAfter("turn", { prompt: "hi" });
  assert.equal(nextRan, true);
});

test("an async error reporter that rejects leaves no unhandled rejection", async () => {
  const runner = new HookRunner<Payloads>({ onAfterError: async () => { throw new Error("reporter down"); } });
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    let nextRan = false;
    runner.after("turn", () => { throw new Error("bad"); });
    runner.after("turn", () => { nextRan = true; });
    await runner.runAfter("turn", { prompt: "hi" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(nextRan, true);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a caller's signal stops a running before hook: its own signal aborts and the chain is blocked", async () => {
  const runner = new HookRunner<Payloads>();
  const stop = new AbortController();
  let told: unknown;
  let laterRan = false;
  runner.before("tool", (_payload, { signal }) => new Promise(() => {
    signal.addEventListener("abort", () => { told = signal.reason; });
    queueMicrotask(() => stop.abort(new Error("caller left")));
  }), { name: "slow" });
  runner.before("tool", () => { laterRan = true; });

  const result = await runner.runBefore("tool", { name: "bash", args: [] }, stop.signal);

  assert.equal(result.blocked, true);
  assert.equal(result.blocked && result.hook, "slow");
  assert.equal((told as Error).message, "caller left");
  assert.equal(laterRan, false);
  // A signal that is already aborted blocks without starting any hook.
  let started = 0;
  runner.before("tool", () => { started++; }, { order: -1 });
  assert.equal((await runner.runBefore("tool", { name: "bash", args: [] }, stop.signal)).blocked, true);
  assert.equal(started, 0);
});

test("bad registrations are rejected", () => {
  const { runner } = collect();
  assert.throws(() => runner.before("turn", () => {}, { timeoutMs: 0 }), RangeError);
  assert.throws(() => runner.after("tool", () => {}, { timeoutMs: Number.POSITIVE_INFINITY }), RangeError);
  assert.throws(() => runner.before("turn", () => {}, { order: Number.NaN }), RangeError);
  assert.throws(() => runner.before("session" as "turn", () => {}), TypeError);
  assert.throws(() => new HookRunner({ timeoutMs: -1 }), RangeError);
});
