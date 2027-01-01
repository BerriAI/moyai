import React from "react"

/**
 * Times what a person feels on their own device: loading, opening a session, opening the menu and sending.
 * The last few dozen timings stay in this page's memory and are read under Settings, where they can be copied.
 * Nothing is sent anywhere. An entry holds numbers and fixed words only, never message text, titles, names or ids.
 */

/**
 * How many timings are kept of each sort: what the person did, and what was slow. Older ones make room for newer
 * ones, and on a slow device a burst of typing must not push out the sessions opened before it.
 */
export const KEPT = 40
/** An input or a task that holds the page longer than this is kept with what the person was doing. */
const SLOW_MS = 200
/** A tap explains a change on screen only when the change starts this soon after it. */
const INPUT_FRESH_MS = 5_000
/** A press can start a session's request this long before the tap it becomes. */
const PRESS_MS = 1_000
/** A sent message that has not appeared after this long is no longer waited for. */
const SEND_WAIT_MS = 30_000
/**
 * A loaded session that has drawn nothing after this long was left, or has nothing to draw yet. What follows is not
 * it opening, and neither is a conversation drawn later: the first message in an empty chat, or a return to a tab.
 */
const DRAW_WAIT_MS = 10_000

type Input = "tap" | "key" | "back"
export type Doing = "load" | "session_open" | "menu_open" | "send" | "typing" | "tap" | "back" | "idle"

export type TimingEntry =
  | {
    kind: "session_open"; at: number
    /** What started it: an input, a change of address with no input, or the page load itself. */
    from: Input | "route" | "load"
    /** The events were already in memory, so only the session's details were requested. */
    cached: boolean
    /** From the input to the request leaving. Missing, with the two below, when the session was drawn from memory without waiting for it. */
    request?: number
    /** The request, as the browser timed it. Without that, until the answer reached the app. */
    network?: number
    /** From the last byte to the answer reaching the app. Missing when the browser did not time the request. */
    parse?: number
    /** From the input until the latest messages were painted. */
    first: number
    /** From the input until the whole conversation was painted. Missing when the person left first. */
    full?: number
    kb?: number; wireKb?: number; events?: number; rows?: number
  }
  | { kind: "menu_open"; at: number; ms: number }
  | { kind: "send"; at: number; ms: number }
  | { kind: "slow_input"; at: number; ms: number; event: string; doing: Doing }
  | { kind: "long_task"; at: number; ms: number; doing: Doing }

export interface LoadTimes { paint?: number; content?: number; usable?: number }

export interface TimingSnapshot {
  load: LoadTimes
  sessions?: number
  worstInput: number
  slowInputs: number
  longTasks: number
  worstTask: number
  entries: TimingEntry[]
}

export interface Clock {
  /** Milliseconds since the page started loading. */
  now(): number
  /** Calls back once the frame holding the current changes has been painted. */
  afterPaint(done: (at: number) => void): void
  /** The browser's own timing of the request for `path` that ran between two moments, with sizes in bytes. */
  request?(path: string, after: number, before: number): Fetched | undefined
}

interface Opening {
  id: string; start: number; from: Input | "route" | "load"; cached: boolean; requested: number
  /** Asked for while its conversation was already on the page, which is a refresh unless a new one is drawn. */
  again: boolean
  loaded?: number; events?: number; first?: number; rows?: number; asked?: "first" | "full"
  /** Drawn from memory before the answer arrived, so the request was no part of the wait. */
  ahead?: boolean
}

export interface Fetched { start: number; end: number; bytes: number; wireBytes: number }

const whole = (ms: number) => Math.max(0, Math.round(ms))
const sessionPath = (id: string, metadataOnly: boolean) => `/api/sessions/${encodeURIComponent(id)}${metadataOnly ? "?metadataOnly=true" : ""}`

export function createTiming(clock: Clock) {
  const done: TimingEntry[] = []
  const slow: TimingEntry[] = []
  const load: LoadTimes = {}
  let sessions: number | undefined
  let worstInput = 0, slowInputs = 0, longTasks = 0, worstTask = 0
  let lastInput: { type: Input; at: number; used: boolean } | undefined
  /** The last few stretches the page spent in the background. The newest has no end while the page is still there. */
  const hiddenSpans: Array<{ from: number; until?: number }> = []
  let usableAt: number | undefined
  let shell = false, opened = false
  let opening: Opening | undefined
  let drawnId: string | undefined
  let pendingMenu: number | undefined
  let pendingSend: number | undefined
  let othersWrite = false
  let slowest: { id: number; entry: Extract<TimingEntry, { kind: "slow_input" }> } | undefined

  function keep(entry: TimingEntry) {
    const kept = entry.kind === "slow_input" || entry.kind === "long_task" ? slow : done
    kept.push(entry)
    if (kept.length > KEPT) kept.shift()
  }

  // A page in the background is not painted and its work is held back, so a timing that touches a time it was
  // there says nothing about speed. That covers what starts while the page is hidden, too.
  const hiddenDuring = (start: number, end: number) => hiddenSpans.some(span => end >= span.from && start <= (span.until ?? Infinity))
  const hiddenSince = (start: number) => hiddenDuring(start, Infinity)

  /** The input that caused what is starting now, used once. Without a recent one the change starts now. */
  function cause(): { at: number; from: Input | "route" } {
    const now = clock.now()
    // Some browsers stamp events on another clock. Such a stamp cannot be compared, so it explains nothing.
    if (lastInput && !lastInput.used && lastInput.at > 0 && lastInput.at <= now && now - lastInput.at <= INPUT_FRESH_MS) {
      lastInput.used = true
      return { at: lastInput.at, from: lastInput.type }
    }
    return { at: now, from: "route" }
  }

  function doing(start: number, end: number): Doing {
    if (usableAt === undefined || start < usableAt) return "load"
    if (opening && opening.start <= end && (opening.asked || (!opening.again && (opening.loaded === undefined || start - opening.loaded < DRAW_WAIT_MS)))) return "session_open"
    if (pendingMenu !== undefined && pendingMenu <= end) return "menu_open"
    if (pendingSend !== undefined && pendingSend <= end && start - pendingSend <= SEND_WAIT_MS) return "send"
    for (let index = done.length - 1; index >= 0; index--) {
      const entry = done[index]
      if (entry.kind === "slow_input" || entry.kind === "long_task") continue
      const took = entry.kind === "session_open" ? entry.full ?? entry.first : entry.ms
      if (entry.at <= end && entry.at + took >= start) return entry.kind
    }
    if (lastInput && lastInput.at <= end && start - lastInput.at <= 500) {
      return lastInput.type === "key" ? "typing" : lastInput.type
    }
    return "idle"
  }

  function finishOpening(span: Opening, fullAt?: number) {
    if (opening === span) opening = undefined
    if (span.first === undefined || hiddenSince(span.start)) return
    const waited = !span.ahead && span.loaded !== undefined ? { loaded: span.loaded } : undefined
    if (!waited && !span.ahead) return
    // Every refresh asks for the same address, so the request is picked by when it ran. It is looked up here, after
    // the conversation is on screen, to keep the lookup out of the time being measured. A session opened by a link
    // may have been asked for while the app's script was still downloading, at any time since the page started,
    // and one opened by a tap as the finger came down, a moment before the tap.
    const request = waited && clock.request?.(sessionPath(span.id, span.cached), span.from === "load" ? 0 : span.start - PRESS_MS, waited.loaded + 5)
    keep({
      kind: "session_open", at: whole(span.start), from: span.from, cached: span.cached,
      ...(waited && {
        request: whole((request ? request.start : span.requested) - span.start),
        network: whole(request ? request.end - request.start : waited.loaded - span.requested),
      }),
      ...(waited && request && { parse: whole(waited.loaded - request.end), kb: whole(request.bytes / 1024), wireKb: whole(request.wireBytes / 1024) }),
      first: whole(span.first),
      ...(fullAt !== undefined && { full: whole(fullAt - span.start) }),
      ...(span.cached ? {} : { events: span.events }),
      ...(span.rows !== undefined && { rows: span.rows }),
    })
  }

  return {
    /** A tap, a key or a step through history. */
    input(type: Input, at: number) {
      lastInput = { type, at, used: false }
    },

    /**
     * A message was accepted for sending. It counts from the tap or the key that sent it. Enter in the composer can
     * also pick a skill or be refused, so the input alone does not say a message is on its way.
     */
    sending() {
      if (othersWrite) return
      const now = clock.now()
      pendingSend = lastInput && lastInput.at > 0 && lastInput.at <= now && now - lastInput.at <= 1000 ? lastInput.at : now
    },

    /** The page went to the background, or came back from it. */
    visibilityChanged(hidden: boolean) {
      const last = hiddenSpans.at(-1)
      if (!hidden) { if (last && last.until === undefined) last.until = clock.now() }
      else if (!last || last.until !== undefined) {
        hiddenSpans.push({ from: clock.now() })
        // The browser reports slow work late, but not this many trips to the background late.
        if (hiddenSpans.length > 8) hiddenSpans.shift()
      }
    },

    paint(name: string, at: number) {
      // A page opened in the background paints when it is first looked at, which is not how long it took to load.
      if (hiddenSince(0)) return
      if (name === "first-paint") load.paint = whole(at)
      else if (name === "first-contentful-paint") load.content = whole(at)
    },

    /** The app's own frame is on screen: the menu button, and a place to type. */
    shellDrawn() {
      if (shell) return
      shell = true
      clock.afterPaint(at => {
        usableAt = at
        if (!hiddenSince(0)) load.usable = whole(at)
      })
    },

    /** How many sessions the list holds, which explains a slow menu. None until the list arrives. */
    sessionsListed(count: number) {
      if (count || sessions !== undefined) sessions = count
    },

    menuOpened() {
      const { at: start } = cause()
      pendingMenu = start
      clock.afterPaint(at => {
        if (pendingMenu === start) pendingMenu = undefined
        if (hiddenSince(start)) return
        keep({ kind: "menu_open", at: whole(start), ms: whole(at - start) })
      })
    },

    /** A session's transcript was asked for. `cached` when its events are already in memory. */
    sessionOpening(id: string, cached: boolean) {
      // Leaving before the whole conversation was drawn still says how long its latest messages took.
      if (opening) finishOpening(opening)
      // A message sent in one session must not be found in another the person went to. A session asked for with
      // nothing done since the send is the one that send created, and the message is about to show in it.
      if (pendingSend !== undefined && lastInput && lastInput.at > pendingSend) pendingSend = undefined
      const now = clock.now()
      // The first session of a page opened from a link has no input behind it: it has been loading since the page did.
      const started = !opened && !lastInput && (usableAt === undefined || now - usableAt < 1000) ? { at: 0, from: "load" as const } : cause()
      opened = true
      const span: Opening = opening = { id, cached, again: id === drawnId, start: started.at, from: started.from, requested: now }
      return {
        loaded(events: number) {
          if (opening !== span) return
          span.loaded = clock.now()
          span.events = events
        },
        failed() { if (opening === span) opening = undefined },
      }
    },

    /**
     * A conversation's rows were put on the page: `mounted` the first time it draws, `full` once none are left to add.
     * Switching tabs asks for the open session again without drawing it anew, and only a newly drawn one was opened.
     */
    transcriptDrawn(id: string, rows: number, full: boolean, mounted: boolean) {
      if (mounted) drawnId = id
      const span = opening
      // Only a remembered session can be drawn before its answer arrives.
      if (!span || span.id !== id || (span.loaded === undefined && !span.cached)) return
      if (mounted) {
        // With nothing to draw, a row that arrives later is a reply and not the session opening. Neither is a
        // conversation drawn after the person did something else: an empty chat shows a welcome and no conversation
        // until its first message is sent, and a session that loaded behind another tab is drawn on coming back.
        // A remembered session is drawn at once, without waiting. Then the bound counts from the asking.
        const since = span.loaded ?? span.requested
        const acted = lastInput !== undefined && lastInput.at > since
        if (!rows || acted || clock.now() - since > DRAW_WAIT_MS) { opening = undefined; return }
        span.ahead = span.loaded === undefined
        span.asked = "first"
        clock.afterPaint(at => { span.first = at - span.start })
      }
      if (full && span.asked !== "full") {
        span.asked = "full"
        span.rows = rows
        clock.afterPaint(at => { if (opening === span) finishOpening(span, at) })
      }
    },

    /**
     * Whether the conversation on the page is one other people write in. A send there is not timed: someone else's
     * message could arrive first and be taken for the one sent.
     */
    sharedConversation(shared: boolean) {
      othersWrite = shared
      if (shared) pendingSend = undefined
    },

    /** The conversation left the page. One still being drawn is kept with the part that was timed. */
    transcriptLeft(id: string) {
      if (opening?.id === id && opening.asked) finishOpening(opening)
    },

    /** A new message from a person is on the page. Counted when this browser sent one just before. */
    messageShown() {
      const start = pendingSend
      pendingSend = undefined
      const waited = start === undefined ? -1 : clock.now() - start
      if (start === undefined || waited > SEND_WAIT_MS) return
      clock.afterPaint(at => {
        if (hiddenSince(start)) return
        keep({ kind: "send", at: whole(start), ms: whole(at - start) })
      })
    },

    /** An input and the time until the page next painted. The events of one interaction share an id. */
    slowInput(id: number, event: string, start: number, ms: number) {
      if (ms < SLOW_MS || hiddenDuring(start, start + ms)) return
      worstInput = Math.max(worstInput, whole(ms))
      if (id && slowest?.id === id) {
        if (ms > slowest.entry.ms) { slowest.entry.ms = whole(ms); slowest.entry.event = event }
        return
      }
      slowInputs++
      const entry = { kind: "slow_input" as const, at: whole(start), ms: whole(ms), event, doing: doing(start, start + ms) }
      slowest = { id, entry }
      keep(entry)
    },

    longTask(start: number, ms: number) {
      if (ms < SLOW_MS || hiddenDuring(start, start + ms)) return
      longTasks++
      worstTask = Math.max(worstTask, whole(ms))
      keep({ kind: "long_task", at: whole(start), ms: whole(ms), doing: doing(start, start + ms) })
    },

    /** Everything timed so far, in the order it started. */
    snapshot(): TimingSnapshot {
      return {
        load: { ...load }, sessions, worstInput, slowInputs, longTasks, worstTask,
        entries: [...done, ...slow].map(entry => ({ ...entry })).sort((a, b) => a.at - b.at),
      }
    },
  }
}

/** What explains a slow or fast device without saying whose it is. */
export interface Device {
  cores?: number
  memoryGb?: number
  connection?: string
  phone: boolean
  /** What this browser cannot measure, so a missing number is not read as a good one. */
  unmeasured: string[]
}

const SLOW_INPUTS = "slow inputs", LONG_TASKS = "long tasks"

const doingWords: Record<Doing, string> = {
  load: "while loading", session_open: "while opening a session", menu_open: "while opening the menu", send: "while sending",
  typing: "while typing", tap: "after a tap", back: "after going back", idle: "with no input",
}

/** The timings as plain text, to read on the device or copy to someone else. */
export function timingReport({ load, sessions, worstInput, slowInputs, longTasks, worstTask, entries }: TimingSnapshot, device: Device): string {
  const lines = ["Moyai speed on this device"]
  lines.push([
    device.cores && `${device.cores} cores`, device.memoryGb && `${device.memoryGb} GB memory`, device.connection,
    device.phone ? "phone layout" : "wide layout", sessions !== undefined && `${sessions} sessions`,
  ].filter(Boolean).join(", "))
  if (device.unmeasured.length) lines.push(`Not measured by this browser: ${device.unmeasured.join(", ")}`)
  const loaded = [
    load.paint !== undefined && `first paint ${load.paint} ms`, load.content !== undefined && `content ${load.content} ms`,
    load.usable !== undefined && `usable ${load.usable} ms`,
  ].filter(Boolean)
  lines.push(loaded.length ? `Load: ${loaded.join(", ")}` : "Load: not measured")
  // A browser that cannot measure inputs or tasks has none to report, which must not read as having had none.
  const inputs = !device.unmeasured.includes(SLOW_INPUTS), tasks = !device.unmeasured.includes(LONG_TASKS)
  if (inputs) lines.push(`Slowest input ${worstInput ? `${worstInput} ms` : `under ${SLOW_MS} ms`}.`)
  if (inputs || tasks) lines.push(`Over ${SLOW_MS} ms: ${[
    inputs && `${slowInputs} inputs`, tasks && `${longTasks} long tasks${worstTask ? `, longest ${worstTask} ms` : ""}`,
  ].filter(Boolean).join(", ")}.`)
  if (entries.length) lines.push("")
  for (const entry of entries) {
    const at = `+${(entry.at / 1000).toFixed(1)}s`
    if (entry.kind === "session_open") {
      const waited = entry.request !== undefined && entry.network !== undefined
        ? `: request ${entry.request}, network ${entry.network}${entry.parse === undefined ? "" : `, parse ${entry.parse}`}, `
          + `draw ${Math.max(0, entry.first - entry.request - entry.network - (entry.parse ?? 0))}`
        : ""
      lines.push(`${at} open session (${entry.from}${entry.cached ? ", cached" : ""}) first message ${entry.first} ms, `
        + `${entry.full === undefined ? "left before all was drawn" : `all ${entry.full} ms`}${waited}`
        + [
          entry.kb !== undefined && `${entry.kb} KB (${entry.wireKb} KB sent)`,
          entry.events !== undefined && `${entry.events} events`, entry.rows !== undefined && `${entry.rows} rows`,
        ].filter(Boolean).map(part => `; ${part}`).join(""))
    } else if (entry.kind === "menu_open" || entry.kind === "send") lines.push(`${at} ${entry.kind === "send" ? "send" : "open menu"} ${entry.ms} ms`)
    else if (entry.kind === "slow_input") lines.push(`${at} slow input ${entry.ms} ms (${entry.event}) ${doingWords[entry.doing]}`)
    else lines.push(`${at} long task ${entry.ms} ms ${doingWords[entry.doing]}`)
  }
  return lines.join("\n")
}

let waiting: Array<(at: number) => void> = []

const urgent = { priority: "user-blocking" } as const
const ignore = () => {}

// A frame callback runs before the frame is painted, and a task posted from it runs after. Work the app had already
// queued would run first and be counted as painting, so the task is posted ahead of it where the browser allows.
function afterPaint(done: (at: number) => void) {
  if (waiting.push(done) > 1) return
  requestAnimationFrame(() => {
    // Taken now: what asks after this frame has started is painted by the next one.
    const ready = waiting
    waiting = []
    const painted = () => {
      const at = performance.now()
      for (const call of ready) call(at)
    }
    const ahead = (globalThis as { scheduler?: { postTask?(task: () => void, options: { priority: "user-blocking" }): Promise<unknown> } }).scheduler
    if (ahead?.postTask) return void ahead.postTask(painted, urgent).catch(ignore)
    // Closed once it has fired: an open port would keep a test process from exiting.
    const channel = new MessageChannel()
    channel.port1.onmessage = () => { channel.port1.close(); painted() }
    channel.port2.postMessage(0)
  })
}

export const timing = createTiming({
  now: () => performance.now(),
  afterPaint,
  request(path, after, before) {
    try {
      const url = location.origin + path
      // The last one in the window is the one whose answer was used: an earlier one failed or was asked again.
      const timed = (performance.getEntriesByName(url, "resource") as PerformanceResourceTiming[])
        .filter(entry => entry.fetchStart >= after && entry.responseEnd <= before).at(-1)
      return timed && { start: timed.fetchStart, end: timed.responseEnd, bytes: timed.decodedBodySize, wireBytes: timed.transferSize }
    } catch { /* A browser that does not time requests still times the wait for the answer. */ }
  },
})

const unmeasured: string[] = []

function observe(type: string, label: string, options: PerformanceObserverInit, each: (entry: PerformanceEntry) => void) {
  try {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) throw new Error(type)
    new PerformanceObserver(list => { for (const entry of list.getEntries()) each(entry) }).observe({ type, ...options })
  } catch {
    unmeasured.push(label)
  }
}

/** Starts listening, once, when the page starts. */
export function startTiming(): void {
  if (document.visibilityState === "hidden") timing.visibilityChanged(true)
  document.addEventListener("visibilitychange", () => timing.visibilityChanged(document.visibilityState === "hidden"))
  const passive = { capture: true, passive: true }
  document.addEventListener("click", event => timing.input("tap", event.timeStamp), passive)
  document.addEventListener("keydown", event => timing.input("key", event.timeStamp), passive)
  window.addEventListener("popstate", event => timing.input("back", event.timeStamp))
  try {
    // The browser stops timing requests once it holds 250 of them. Nothing else here reads them, so they make room.
    performance.addEventListener("resourcetimingbufferfull", () => performance.clearResourceTimings())
  } catch { /* Without it the request sizes stop being filled in, and the timings go on. */ }
  observe("paint", "first paint", { buffered: true }, entry => timing.paint(entry.name, entry.startTime))
  observe("longtask", LONG_TASKS, { buffered: true }, entry => timing.longTask(entry.startTime, entry.duration))
  observe("event", SLOW_INPUTS, { buffered: true, durationThreshold: SLOW_MS } as PerformanceObserverInit, entry => {
    const id = (entry as PerformanceEntry & { interactionId?: number }).interactionId
    // Hovering and scrolling also report here. Only a tap or a key is an input someone waits on.
    if (id || (id === undefined && /^(click|keydown)$/.test(entry.name))) timing.slowInput(id ?? 0, entry.name, entry.startTime, entry.duration)
  })
}

export function deviceNow(): Device {
  const device = navigator as Navigator & { deviceMemory?: number; connection?: { effectiveType?: string } }
  return {
    cores: device.hardwareConcurrency, memoryGb: device.deviceMemory, connection: device.connection?.effectiveType,
    phone: window.matchMedia?.("(max-width: 720px)").matches ?? false, unmeasured,
  }
}

/** Times opening a session around the request for it, and passes the request's answer through untouched. */
export function timedSessionLoad<D extends { events: unknown[] }>(load: (id: string, metadataOnly?: boolean) => Promise<D>, on = timing): typeof load {
  return (id, metadataOnly = false) => {
    const opening = on.sessionOpening(id, metadataOnly)
    const answer = load(id, metadataOnly)
    answer.then(detail => opening.loaded(detail.events.length), () => opening.failed())
    return answer
  }
}

type Told = "first" | "full" | undefined

/**
 * What a conversation on the page has reported once it reports now, or nothing when it has no news: its first rows
 * once, and the whole of it once. An empty one has nothing more to report, so a reply arriving later is not its opening.
 */
export function transcriptStep(told: Told, rows: number, full: boolean): Told {
  if (told === "full" || (told && !full)) return
  return full || !rows ? "full" : "first"
}

/** Reports when a conversation's rows reach the page, and when a message this browser sent appears in it. */
export function useTranscriptTiming(sessionId: string, rows: number, skipped: number, lastUserMessageId: string | undefined, shared: boolean): void {
  const full = skipped === 0
  // Kept with the conversation on the page, so one that is hidden and shown again is not taken for a new one.
  const told = React.useRef<Told>(undefined)
  React.useLayoutEffect(() => {
    const next = transcriptStep(told.current, rows, full)
    if (!next) return
    timing.transcriptDrawn(sessionId, rows, full, !told.current)
    told.current = next
  }, [sessionId, full])
  React.useLayoutEffect(() => () => timing.transcriptLeft(sessionId), [sessionId])
  React.useLayoutEffect(() => {
    timing.sharedConversation(shared)
    return () => timing.sharedConversation(false)
  }, [shared])
  // Also kept with the conversation: shown again after being hidden, its last message is not a new one.
  const shown = React.useRef<string>(undefined)
  React.useLayoutEffect(() => {
    if (!lastUserMessageId || shown.current === lastUserMessageId) return
    shown.current = lastUserMessageId
    timing.messageShown()
  }, [lastUserMessageId])
}

/** Reports when the app's frame and the phone menu reach the page, and how many sessions the list holds. */
export function useShellTiming(menuOpen: boolean, sessions: number): void {
  React.useLayoutEffect(() => { timing.shellDrawn() }, [])
  React.useLayoutEffect(() => { if (menuOpen) timing.menuOpened() }, [menuOpen])
  React.useEffect(() => { timing.sessionsListed(sessions) }, [sessions])
}
