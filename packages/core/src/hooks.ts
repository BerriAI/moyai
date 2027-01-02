/** The two points in a turn where hooks run. */
export type HookPoint = "turn" | "tool";

/** Payload type per hook point. The turn loop supplies the real shapes. */
export type HookPayloads = Record<HookPoint, unknown>;

export interface HookContext {
  /** Aborted when this hook runs past its timeout. */
  signal: AbortSignal;
}

/**
 * Runs before a turn or a tool call. Return a value to replace the payload for
 * later hooks and the caller, or nothing to leave it as is. A throw or a
 * timeout blocks the turn or tool call.
 */
export type BeforeHook<T> = (payload: T, context: HookContext) => T | void | Promise<T | void>;

/** Runs after a turn or a tool call. Observes only: its result is ignored. */
export type AfterHook<T> = (payload: T, context: HookContext) => unknown;

export interface HookOptions {
  /** Name used in block results and logs. Defaults to the function name. */
  name?: string;
  /** Lower runs first. Hooks with the same order run in registration order. Default 0. */
  order?: number;
  /** Overrides the runner's timeout for this hook. */
  timeoutMs?: number;
}

export type HookFailure = "threw" | "timeout";

export type BeforeResult<T> =
  | { blocked: false; payload: T }
  | { blocked: true; hook: string; reason: HookFailure; error: unknown };

export interface AfterHookError {
  point: HookPoint;
  hook: string;
  reason: HookFailure;
  error: unknown;
}

export interface HookRunnerOptions {
  /** Timeout for a hook that sets none. Default 30 seconds. */
  timeoutMs?: number;
  /** Receives after-hook failures. Defaults to console.warn. */
  onAfterError?: (failure: AfterHookError) => void;
}

export class HookTimeoutError extends Error {
  constructor(hook: string, timeoutMs: number) {
    super(`hook "${hook}" timed out after ${timeoutMs}ms`);
    this.name = "HookTimeoutError";
  }
}

export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
// setTimeout fires at once for a longer delay, which would time every hook out.
const MAX_TIMEOUT_MS = 2_147_483_647;

interface Entry<F> {
  fn: F;
  name: string;
  order: number;
  seq: number;
  timeoutMs: number;
}

type Lists<P extends HookPayloads, K extends "before" | "after"> = {
  [Point in HookPoint]: Entry<K extends "before" ? BeforeHook<P[Point]> : AfterHook<P[Point]>>[];
};

export class HookRunner<P extends HookPayloads = HookPayloads> {
  private readonly timeoutMs: number;
  private readonly onAfterError: (failure: AfterHookError) => void;
  private readonly beforeHooks: Lists<P, "before"> = { turn: [], tool: [] };
  private readonly afterHooks: Lists<P, "after"> = { turn: [], tool: [] };
  private seq = 0;

  constructor(options: HookRunnerOptions = {}) {
    this.timeoutMs = checkTimeout(options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS);
    this.onAfterError = options.onAfterError ?? logAfterError;
  }

  /** Registers a before hook. Returns a function that removes it. */
  before<K extends HookPoint>(point: K, fn: BeforeHook<P[K]>, options?: HookOptions): () => void {
    return this.add(this.beforeHooks[checkPoint(point)], fn, options);
  }

  /** Registers an after hook. Returns a function that removes it. */
  after<K extends HookPoint>(point: K, fn: AfterHook<P[K]>, options?: HookOptions): () => void {
    return this.add(this.afterHooks[checkPoint(point)], fn, options);
  }

  /**
   * Runs the before hooks one at a time, in order. Fails closed: the first
   * throw or timeout stops the chain and returns a blocked result. Never rejects.
   * Pass `signal` to stop waiting when the caller no longer needs the answer: the
   * running hook's `context.signal` aborts and the result is blocked.
   */
  async runBefore<K extends HookPoint>(point: K, payload: P[K], signal?: AbortSignal): Promise<BeforeResult<P[K]>> {
    let current = payload;
    for (const entry of [...this.beforeHooks[checkPoint(point)]]) {
      const outcome = await settle(entry, current, signal);
      if (!outcome.ok) {
        return { blocked: true, hook: entry.name, reason: outcome.reason, error: outcome.error };
      }
      if (outcome.value !== undefined) current = outcome.value as P[K];
    }
    return { blocked: false, payload: current };
  }

  /**
   * Runs the after hooks one at a time, in order. Fails open: a throw or
   * timeout is reported and the next hook still runs. Never rejects.
   */
  async runAfter<K extends HookPoint>(point: K, payload: P[K]): Promise<void> {
    for (const entry of [...this.afterHooks[checkPoint(point)]]) {
      const outcome = await settle(entry, payload);
      if (outcome.ok) continue;
      // A broken reporter must not fail the turn either, whether it throws or
      // returns a promise that rejects.
      try {
        const reported: unknown = this.onAfterError({ point, hook: entry.name, reason: outcome.reason, error: outcome.error });
        void Promise.resolve(reported).catch(() => {});
      } catch {}
    }
  }

  private add<F extends (...args: never[]) => unknown>(list: Entry<F>[], fn: F, options: HookOptions = {}): () => void {
    if (typeof fn !== "function") throw new TypeError("hook must be a function");
    const order = options.order ?? 0;
    if (!Number.isFinite(order)) throw new RangeError("hook order must be a finite number");
    const entry: Entry<F> = {
      fn,
      name: options.name || fn.name || "anonymous",
      order,
      seq: this.seq++,
      timeoutMs: checkTimeout(options.timeoutMs ?? this.timeoutMs),
    };
    list.push(entry);
    list.sort((a, b) => a.order - b.order || a.seq - b.seq);
    return () => {
      const index = list.indexOf(entry);
      if (index !== -1) list.splice(index, 1);
    };
  }
}

function checkPoint<K extends HookPoint>(point: K): K {
  if (point !== "turn" && point !== "tool") throw new TypeError(`unknown hook point "${String(point)}"`);
  return point;
}

function checkTimeout(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`hook timeoutMs must be above 0 and at most ${MAX_TIMEOUT_MS}`);
  }
  return timeoutMs;
}

type Outcome = { ok: true; value: unknown } | { ok: false; reason: HookFailure; error: unknown };

async function settle<T>(entry: Entry<(payload: T, context: HookContext) => unknown>, payload: T, stop?: AbortSignal): Promise<Outcome> {
  // Already given up: block without starting the hook, so it opens no prompt and does no work.
  if (stop?.aborted) return { ok: false, reason: "threw", error: stop.reason };
  const controller = new AbortController();
  // The caller gave up. The hook is told through its signal, and the chain counts as blocked.
  let give = () => {};
  const stopped = new Promise<Outcome>((resolve) => {
    give = () => {
      controller.abort(stop?.reason);
      resolve({ ok: false, reason: "threw", error: stop?.reason });
    };
    stop?.addEventListener("abort", give, { once: true });
  });
  const timeout = (): Outcome => {
    const error = new HookTimeoutError(entry.name, entry.timeoutMs);
    controller.abort(error);
    return { ok: false, reason: "timeout", error };
  };
  const startedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => resolve(timeout()), entry.timeoutMs);
  });
  // A hook that blocks the event loop past its deadline keeps the timer from
  // firing, so the deadline is checked again when the hook returns or throws.
  const late = () => performance.now() - startedAt >= entry.timeoutMs;
  // The async wrapper turns a synchronous throw into a rejection, and the
  // handlers here also absorb a rejection that lands after the timeout.
  const ran = (async () => entry.fn(payload, { signal: controller.signal }))().then(
    (value): Outcome => (late() ? timeout() : { ok: true, value }),
    (error: unknown): Outcome => (late() ? timeout() : { ok: false, reason: "threw", error }),
  );
  try {
    return await Promise.race([stopped, ran, timedOut]);
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", give);
  }
}

function logAfterError({ point, hook, reason, error }: AfterHookError): void {
  console.warn(`[moyai] after ${point} hook "${hook}" ${reason === "timeout" ? "timed out" : "threw"}, skipped:`, error);
}
