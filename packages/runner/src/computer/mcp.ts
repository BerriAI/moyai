import { addAbortListener } from "node:events"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { SpanStatusCode } from "@opentelemetry/api"
import { errors, type Frame, type Locator, type Page } from "playwright-core"
import { z } from "zod"
import { isNetworkError, isNetworkStatus, NetworkHttpError, retryNetworkRead } from "../network-errors.js"
import { getRunnerTracer } from "../telemetry.js"
import { noVoice, SpeechUnavailable, spokenText, type Speak } from "../voice.js"
import { failedTool, isBrowserFailureCause, type BrowserErrorClass, type BrowserOperation, type ComputerErrorClass } from "../tool-errors.js"
import { RecordingError, type Capture } from "./capture.js"
import { DesktopConflict, type Computer } from "./computer.js"
import type { Display } from "./display.js"

const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] })
// Capture paths sit outside the workspace and do not survive a sandbox restart. Say so with each path:
// a model that reuses one in a later turn fails send_file on a file that is gone.
const captureLifetime = "\nCapture paths are temporary and are lost when the sandbox restarts. Copy the file into the workspace to use it in a later turn."
const BROWSER_TIMEOUT_MS = 25_000
const BROWSER_TIMEOUT_MESSAGE = "Browser operation timed out."
const PASSWORD_CHECK_TIMEOUT_MS = 3_000
const SNAPSHOT_RECOVERY = "The browser action completed, but the snapshot could not be refreshed. Take a fresh snapshot without replaying the action."
const HANDOFF_TIMEOUT_MS = 240_000
const PRIVATE_SIGN_IN = "Request a private sign-in."

function handoffTimeoutMs() {
  const timeout = Number(process.env.MOYAI_HANDOFF_TIMEOUT_MS)
  return Number.isInteger(timeout) && timeout > 0 && timeout <= 0x7fffffff ? timeout : HANDOFF_TIMEOUT_MS
}

const browserInput = z.object({
  action: z.enum(["snapshot", "navigate", "new_tab", "switch_tab", "close_tab", "back", "click", "fill", "select", "press", "scroll"]),
  url: z.string().optional().describe("Web address with http:// or https:// scheme, or about:blank"),
  ref: z.string().regex(/^(f\d+)?e\d+$/).optional().describe("Element ref from the latest snapshot"),
  value: z.string().optional().describe("Text, option label, key chord, or scroll direction (up/down)"),
  tab: z.number().int().positive().optional(),
})

class BrowserActionError extends Error {
  override readonly name = "BrowserActionError"
}
class BrowserHandoffRequired extends Error {}
class TestPasswordRequest extends Error {
  constructor(readonly site: string, readonly password: string) { super("This test password needs approval.") }
}
class BrowserDeadlineError extends Error {}
class PasswordCheckTimeoutError extends Error {}

export interface TestPasswords {
  /** Whether this is, or is part of, one of the session's current secrets. */
  isSecret(password: string): boolean
  /** Asks the session owner whether this is fake and may be typed on this site. */
  ask(site: string, password: string, signal: AbortSignal, timeoutMs: number): Promise<"approved" | "denied" | "expired">
}

type BrowserStep = <T>(name: BrowserOperation, work: () => Promise<T>) => Promise<T>
type BrowserInput = z.infer<typeof browserInput>

function validateBrowserInput({ action, url, ref }: BrowserInput) {
  if (action === "navigate" || action === "new_tab") {
    const target = new URL(url ?? "about:blank")
    if (target.href !== "about:blank" && !["https:", "http:"].includes(target.protocol)) {
      throw new BrowserActionError("Use an http:// or https:// web address (or about:blank).")
    }
    if (target.username || target.password) throw new BrowserHandoffRequired("Ask the user to sign in.")
    return target
  }
  if ((action === "click" || action === "fill" || action === "select") && !ref) {
    throw new BrowserActionError("Use a ref from the current browser snapshot.")
  }
}

// Only an app inside this sandbox can take a test password. Read the frame's own
// address, so a real sign-in page framed by a local app stays private.
function sandboxSite(frame: Frame) {
  if (!URL.canParse(frame.url())) return
  const { protocol, hostname, origin } = new URL(frame.url())
  if (/^https?:$/.test(protocol) && /^(?:(?:[\w-]+\.)*localhost|127(?:\.\d+){3}|\[::1\])$/.test(hostname)) return origin
}

async function fillPassword(computer: Computer, passwords: TestPasswords | undefined, element: Locator, password: string, signal: AbortSignal) {
  // Keep the element that was checked. A handle cannot follow the frame to another site.
  const field = await element.elementHandle({ signal })
  const frame = await field.ownerFrame()
  const site = frame ? sandboxSite(frame) : undefined
  if (!passwords || !site || !password) throw new BrowserHandoffRequired(PRIVATE_SIGN_IN)
  // Check on every fill. A value approved earlier can be saved as a secret since.
  if (passwords.isSecret(password)) {
    throw new BrowserHandoffRequired("That matches a saved secret, so nothing was typed. Use a made-up password instead. For a real one: " + PRIVATE_SIGN_IN)
  }
  if (!computer.testPasswordsFor(site).includes(password)) throw new TestPasswordRequest(site, password)
  await field.fill(password, { signal })
}

async function checkPasswordFields(page: Page, computer: Computer, passwords?: TestPasswords) {
  const checked = new Set<Frame>()
  const detachedSubframe = (frame: Frame) => frame.isDetached() && frame !== page.mainFrame()
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PasswordCheckTimeoutError()), PASSWORD_CHECK_TIMEOUT_MS)
  })
  // Checks a frame again once its new document has finished parsing: a field further down a slow page would go unseen.
  const recheck = async (frame: Frame) => {
    try {
      await frame.waitForFunction('document.readyState !== "loading"', undefined, { timeout: PASSWORD_CHECK_TIMEOUT_MS })
    } catch (error) {
      if (detachedSubframe(frame)) return
      throw error
    }
    checked.delete(frame)
  }
  const checkFrame = async (frame: Frame) => {
    let hasPassword: boolean
    // An approved value stops counting as a test password once it is saved as a secret.
    const site = sandboxSite(frame)
    const approved = computer.testPasswordsFor(site).filter(password => passwords && !passwords.isSecret(password))
    try {
      hasPassword = await frame.locator('input[type="password" i]').evaluateAll((fields, approved) =>
        fields.some(field => {
          const { value } = field as { value?: string }
          return !!value && !approved.includes(value)
        }), approved)
    } catch (error) {
      if (detachedSubframe(frame)) return
      // A page that redirects as it loads replaces the document under this check. Check the new one.
      if (error instanceof Error && /Execution context was destroyed/.test(error.message)) return recheck(frame)
      throw error
    }
    // The answer only holds for the site whose approved passwords it was checked against.
    if (sandboxSite(frame) !== site) return recheck(frame)
    if (hasPassword) {
      throw new BrowserHandoffRequired("Sign-in is still open. Request a handoff and ask the user to finish or dismiss it.")
    }
  }
  const checkFrames = async () => {
    while (!finished) {
      const frames = page.frames().filter(frame => !checked.has(frame) && !detachedSubframe(frame))
      if (!frames.length) return
      for (const frame of frames) checked.add(frame)
      await Promise.all(frames.map(checkFrame))
    }
  }
  try {
    await Promise.race([checkFrames(), timeout])
  } finally {
    finished = true
    clearTimeout(timer)
  }
}

async function browser(
  computer: Computer, display: Display, input: BrowserInput, target: URL | undefined, signal: AbortSignal, step: BrowserStep,
  completeAction: () => void, passwords?: TestPasswords,
) {
  let page = await step("display.page", () => display.page(signal))
  const ctx = page.context()
  const { action, ref, value } = input
  if (action === "switch_tab") {
    const target = input.tab && ctx.pages()[input.tab - 1]
    if (!target) throw new BrowserActionError("Inspect the open tabs first.")
    page = target
    await step("page.bringToFront", () => page.bringToFront())
  } else if (target) {
    if (action === "new_tab") page = await step("context.newPage", () => ctx.newPage())
    await step("page.bringToFront", () => page.bringToFront())
    await step("page.goto", async () => {
      const response = await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 15_000, signal })
      const status = response?.status()
      if (status !== undefined && isNetworkStatus(status)) throw new NetworkHttpError(status)
    })
  } else if (action === "close_tab") {
    if (ctx.pages().length === 1) await step("context.newPage", () => ctx.newPage())
    await step("page.close", () => page.close())
  } else if (action === "back") {
    await step("page.goBack", () => page.goBack({ waitUntil: "domcontentloaded", signal }))
  } else if (action === "scroll") {
    await step("mouse.wheel", () => page.mouse.wheel(0, value === "up" ? -600 : 600))
  } else if (action === "press") {
    await step("keyboard.press", () => page.keyboard.press(value ?? "Enter"))
  } else if (action !== "snapshot" && ref) {
    const element = page.getByRef(ref)
    if (action === "click") await step("locator.click", () => element.click({ signal }))
    if (action === "fill") {
      const type = await step("locator.getAttribute", () => element.getAttribute("type", { signal }))
      await step("locator.fill", () => type?.toLowerCase() === "password"
        ? fillPassword(computer, passwords, element, value ?? "", signal) : element.fill(value ?? "", { signal }))
    }
    if (action === "select") await step("locator.selectOption", () => element.selectOption({ label: value ?? "" }, { signal }))
  }
  if (action !== "snapshot") completeAction()
  if (action === "close_tab") page = await step("display.page", () => display.page(signal))
  await step("locator.evaluateAll", () => checkPasswordFields(page, computer, passwords))
  const tabs = await step("page.title", () => Promise.all(ctx.pages().map(async (p, i) =>
    `${i + 1}${page === p ? "*" : ""} ${await p.title()}`)))
  const tree = await step("page.ariaSnapshot", () => page.ariaSnapshot({ mode: "ai", signal }))
  return text(`Tabs: ${tabs.join(" | ")}\n${tree}`)
}

function isDesktopControlError(error: unknown): error is Error & { statusCode: 409 } {
  return error instanceof Error && "statusCode" in error && error.statusCode === 409
}

function isBrowserTimeout(error: unknown): boolean {
  return error instanceof errors.TimeoutError || error instanceof BrowserDeadlineError || error instanceof PasswordCheckTimeoutError
}

function browserFailureReason(error: unknown, signal: AbortSignal, started: boolean) {
  // Playwright messages and stacks can include browser inputs and process logs.
  if (error instanceof BrowserActionError) return error.message
  if (signal.aborted && error === signal.reason) return "Browser call cancelled."
  if (error instanceof PasswordCheckTimeoutError) return "The page did not respond, so it could not be checked for private sign-in fields. Take a fresh snapshot, or navigate away if it stays unresponsive."
  if (isBrowserTimeout(error)) return BROWSER_TIMEOUT_MESSAGE
  if (error instanceof Error && "code" in error && error.code === "ERR_INVALID_URL") {
    return "Invalid browser URL. Use a full http:// or https:// web address (or about:blank)."
  }
  if (error instanceof DesktopConflict) return error.message
  if (isDesktopControlError(error)) return "Desktop control unavailable."
  return started ? "Browser operation failed." : "Could not prepare the desktop."
}

// Only identifier-like tokens (Chromium net error codes, Node error codes, error class
// names), never raw messages: Playwright messages and stacks can include browser inputs.
function browserFailureCause(error: unknown) {
  if (error instanceof NetworkHttpError) return `HTTP ${error.status}`
  let name: string | undefined
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    const net = /^(?:[\w.]+: )?(?:Error: )?net::(ERR_[A-Z0-9_]{1,64})\b/.exec(error.message)?.[1]
    if (net) return "net::" + net
    const code = field(error, "code")
    if (typeof code === "string" && isBrowserFailureCause(code)) return code
    if (!name && error.name !== "Error" && isBrowserFailureCause(error.name)) name = error.name
  }
  return name
}

function field(value: unknown, key: string): unknown {
  if (value && typeof value === "object" && key in value) return (value as Record<string, unknown>)[key]
}

function browserNavigationFailure(error: unknown, operation: string) {
  if (operation !== "page.goto") return
  if (error instanceof errors.TimeoutError || error instanceof BrowserDeadlineError) return "computer.browser_navigation_timeout"
  if (isNetworkError(error) || (error instanceof Error && /^(?:page\.goto: )?net::ERR_[A-Z0-9_]+\b/.test(error.message))) {
    return "computer.browser_navigation_network_error"
  }
  return "computer.browser_navigation_failed"
}

function browserLocatorFailure(error: unknown, operation: string) {
  if (!operation.startsWith("locator.")) return
  if (error instanceof errors.TimeoutError) {
    // Playwright's call log says why the wait ran out. Read only its fixed phrases: it also quotes page markup.
    const log = error.message
    if (/^\s*- waiting for locator\(/m.test(log) && !/^\s*- locator resolved to /m.test(log)) {
      return { errorClass: "computer.browser_locator_not_found",
        reason: "No element on the active tab matches that ref. A ref only works on the tab and snapshot that returned it. Take a fresh snapshot and use a ref from it." } as const
    }
    // Playwright retries until the deadline, so only the last reason it logged is why the wait ran out.
    const last = log.match(/^\s*- (?:.* intercepts pointer events|element is not (?:enabled|visible|stable))$/gm)?.at(-1)
    const blocker = !last ? undefined
      : last.endsWith("intercepts pointer events") ? "Another element covers it and takes the click. Take a fresh snapshot and dismiss or use that element first."
      : last.endsWith("not enabled") ? "It is disabled. Take a fresh snapshot and check what enables it."
      : last.endsWith("not visible") ? "It is not visible. Take a fresh snapshot and reveal it first."
      : undefined
    if (blocker) return { errorClass: "computer.browser_element_not_actionable", reason: "The element was found but stayed unready for that action. " + blocker } as const
    return { errorClass: "computer.browser_locator_timeout",
      reason: "Browser operation timed out waiting for the element. Take a fresh snapshot before retrying." } as const
  }
  if (!(error instanceof Error) || error instanceof BrowserActionError ||
    isBrowserTimeout(error) || isDesktopControlError(error)) return
  const firstLine = error.message.split("\n", 1)[0]
  const withoutOperation = firstLine.startsWith(operation + ": ") ? firstLine.slice(operation.length + 2) : firstLine
  const message = withoutOperation.replace(/^Error:\s*/, "")
  if (error.name === "TargetClosedError" || /^Target page, context or browser has been closed\b/i.test(message)) {
    return { errorClass: "computer.browser_target_closed",
      reason: "The browser target closed. Take a fresh snapshot to inspect the open tabs before retrying." } as const
  }
  if (/^strict mode violation:/i.test(message)) {
    return { errorClass: "computer.browser_locator_ambiguous",
      reason: "The element reference matched more than one element. Take a fresh snapshot before retrying." } as const
  }
  if (/^Element (?:is not attached to the DOM|was detached|is detached)\b/i.test(message)) {
    return { errorClass: "computer.browser_element_detached",
      reason: "The element detached from the page. Take a fresh snapshot before retrying." } as const
  }
  if (/^(?:Frame (?:was|is) detached|Execution context was destroyed)\b/i.test(message)) {
    return { errorClass: "computer.browser_frame_unavailable",
      reason: "The browser frame changed or closed. Take a fresh snapshot before retrying." } as const
  }
  if (/^Element (?:is not (?:actionable|enabled|visible|stable|editable|receiving pointer events)|is (?:disabled|obscured|outside (?:of )?the viewport)|does not receive pointer events)\b/i.test(message)) {
    return { errorClass: "computer.browser_element_not_actionable",
      reason: "The element is not ready for that action. Take a fresh snapshot and inspect the page before retrying." } as const
  }
}

function computerFailureType(error: unknown, signal: AbortSignal, errorClass?: BrowserErrorClass) {
  if (signal.aborted && error === signal.reason) return "AbortError"
  if (errorClass) return errorClass
  if (error instanceof PasswordCheckTimeoutError) return "PasswordCheckTimeoutError"
  if (error instanceof BrowserDeadlineError) return "BrowserDeadlineError"
  if (error instanceof errors.TimeoutError) return "TimeoutError"
  if (error instanceof BrowserActionError) return "BrowserActionError"
  if (error instanceof TypeError) return "TypeError"
  if (error instanceof Error) {
    if (error.name === "TargetClosedError" || /^(?:[\w.]+: )?Target page, context or browser has been closed\b/.test(error.message)) {
      return "TargetClosedError"
    }
    return "Error"
  }
  return "UnknownError"
}

async function traceComputerCall<T>(
  tool: "capture" | "handoff", action: string, signal: AbortSignal, run: () => Promise<T>,
  outcome: (result: T) => string = () => "completed",
) {
  const span = getRunnerTracer().startSpan(`moyai.runner.computer.${tool}`, {
    attributes: { "moyai.tool.name": tool === "handoff" ? "request_handoff" : tool, "moyai.tool.action": action },
  })
  try {
    const result = await run()
    span.setAttribute("moyai.tool.outcome", outcome(result))
    span.setStatus({ code: SpanStatusCode.OK })
    return result
  } catch (error) {
    const type = tool === "capture" && !signal.aborted && isNetworkError(error)
      ? "computer.capture_network_error" : computerFailureType(error, signal)
    span.setAttributes({
      "moyai.tool.outcome": type === "AbortError" ? "cancelled" : "failed",
      "moyai.tool.error.type": type,
    })
    span.setStatus({ code: SpanStatusCode.ERROR })
    throw error
  } finally {
    span.end()
  }
}

function computerFailure(error: unknown, signal: AbortSignal, fallback: ComputerErrorClass, message: string) {
  if (signal.aborted && error === signal.reason) return failedTool("computer.cancelled", "Computer call cancelled.")
  if (error instanceof DesktopConflict) return failedTool(error.errorClass, error.message)
  return failedTool(fallback, message)
}

async function callDesktop(
  computer: Computer, observe: boolean, signal: AbortSignal, action: Parameters<Computer["agent"]>[2],
  errorClass: "computer.desktop_action_failed" | "computer.capture_failed", message: string, captureAction?: string,
) {
  let started = false
  try {
    const run = () => computer.agent(observe, signal, (display, capture) => {
      started = true
      return action(display, capture)
    })
    return await (captureAction ? traceComputerCall("capture", captureAction, signal,
      // A retried screenshot could save the same capture twice.
      () => captureAction === "inspect" ? retryNetworkRead(signal, run) : run()) : run())
  } catch (error) {
    if (captureAction && !signal.aborted && isNetworkError(error)) {
      return failedTool("computer.capture_network_error", "Could not capture the desktop due to a network error.")
    }
    return computerFailure(error, signal, started ? errorClass : "computer.desktop_acquire_failed",
      !started ? "Could not prepare the desktop."
        : errorClass === "computer.capture_failed" && error instanceof RecordingError ? error.message : message)
  }
}

async function callBrowser(computer: Computer, signal: AbortSignal, input: BrowserInput, passwords?: TestPasswords) {
  const span = getRunnerTracer().startSpan("moyai.runner.computer.browser", {
    attributes: { "moyai.tool.name": "browser", "moyai.tool.action": input.action },
  })
  const deadline = new AbortController()
  const active = AbortSignal.any([signal, deadline.signal])
  const timer = setTimeout(() => deadline.abort(new BrowserDeadlineError(BROWSER_TIMEOUT_MESSAGE)), BROWSER_TIMEOUT_MS)
  let started = false
  let actionCompleted = false
  const stage: { operation: BrowserOperation } = { operation: "input.validate" }
  let target: URL | undefined
  let listener: ReturnType<typeof addAbortListener> | undefined
  const step: BrowserStep = async (name, work) => {
    active.throwIfAborted()
    stage.operation = name
    const result = await work()
    active.throwIfAborted()
    return result
  }
  try {
    active.throwIfAborted()
    target = validateBrowserInput(input)
    const aborted = new Promise<never>((_, reject) => {
      listener = addAbortListener(active, () => reject(active.reason))
    })
    // Bound the reply, but keep desktop control until any in-flight command settles.
    const run = () => {
      started = false
      stage.operation = "desktop.acquire"
      return computer.agent(input.action === "snapshot", active, display => {
        started = true
        return browser(computer, display, input, target, active, step, () => { actionCompleted = true }, passwords)
      })
    }
    const task = input.action === "snapshot"
      ? retryNetworkRead(active, run, error => isNetworkError(error) ||
        (started && stage.operation !== "display.page" && error instanceof errors.TimeoutError))
      : run()
    const result = await Promise.race([task, aborted])
    span.setStatus({ code: SpanStatusCode.OK })
    return result
  } catch (error) {
    const { operation } = stage
    const cancelled = signal.aborted && error === signal.reason
    if (!cancelled && error instanceof TestPasswordRequest) {
      span.setAttribute("moyai.tool.outcome", "approval_required")
      span.setStatus({ code: SpanStatusCode.OK })
      return error
    }
    if (!cancelled && error instanceof BrowserHandoffRequired) {
      span.setAttribute("moyai.tool.outcome", "handoff_required")
      span.setStatus({ code: SpanStatusCode.OK })
      return text(error.message)
    }
    const snapshotFailure = !cancelled && actionCompleted && !(error instanceof BrowserActionError)
    const locator = !cancelled && !snapshotFailure ? browserLocatorFailure(error, operation) : undefined
    const network = !cancelled && !(locator && error instanceof errors.TimeoutError) && isNetworkError(error)
    const classified = network
      ? operation === "page.goto" ? "computer.browser_navigation_network_error" : "computer.browser_network_error"
      : snapshotFailure
      ? isBrowserTimeout(error) ? "computer.browser_snapshot_timeout" : "computer.browser_snapshot_failed"
      : locator?.errorClass ?? (cancelled ? undefined : browserNavigationFailure(error, operation))
    const cause = cancelled ? undefined : browserFailureCause(error)
    const safeCause = cause ?? computerFailureType(error, signal)
    let reason = snapshotFailure ? SNAPSHOT_RECOVERY
      : error instanceof NetworkHttpError ? `Browser network error (HTTP ${error.status}).`
      : network && operation !== "page.goto" ? "Browser operation failed due to a network error."
      : locator?.reason ?? browserFailureReason(error, signal, started)
    if (cause && (reason === "Browser operation failed." || reason === "Could not prepare the desktop.")) {
      reason = `${reason.slice(0, -1)} (${cause}).`
    }
    span.setAttributes({
      "moyai.tool.error.type": computerFailureType(error, signal, classified),
      "moyai.tool.error.operation": operation,
      "moyai.tool.error.reason": safeCause,
      ...(target && target.href !== "about:blank" && { "moyai.tool.route": target.host }),
    })
    if (error instanceof NetworkHttpError) span.setAttribute("http.response.status_code", error.status)
    span.setStatus({ code: SpanStatusCode.ERROR, message: reason })
    span.recordException({ message: reason })
    const errorClass = classified ?? (cancelled ? "computer.cancelled"
      : isBrowserTimeout(error) ? "computer.browser_timeout"
      : error instanceof DesktopConflict ? error.errorClass
      : started || operation === "input.validate" ? "computer.browser_action_failed" : "computer.desktop_acquire_failed")
    const message = cancelled ? "Computer call cancelled." : !classified && isDesktopControlError(error) ? error.message : reason
    return failedTool(errorClass, `${message}\nBrowser failure: ${operation} (${safeCause})`)
  } finally {
    clearTimeout(timer)
    listener?.[Symbol.dispose]()
    span.end()
  }
}

// Never hold the desktop while waiting for a person. Ask between two attempts at the same fill.
async function browserWithApproval(computer: Computer, signal: AbortSignal, input: BrowserInput, passwords?: TestPasswords) {
  for (;;) {
    const result = await callBrowser(computer, signal, input, passwords)
    if (!(result instanceof TestPasswordRequest)) return result
    const answer = await passwords!.ask(result.site, result.password, signal, handoffTimeoutMs())
    if (answer === "expired") {
      return text("Nobody answered the approval request, so nothing was typed. Tell the user what you need, then try again when they reply.")
    }
    if (answer === "denied") {
      return failedTool("computer.cancelled", "The user did not approve this password, so nothing was typed. Do not enter it another way.")
    }
    computer.allowTestPassword(result.site, result.password)
  }
}

const desktopInput = z.object({
  action: z.enum(["open_editor", "list_apps", "get_app_state", "click", "drag", "type_text", "press_key", "scroll"]),
  app: z.string().optional().describe("Application name from list_apps, e.g. mousepad"),
  text: z.string().optional(),
  key: z.string().optional(),
  element_index: z.string().optional(),
  x: z.number().int().nonnegative().optional().describe("Window coordinate from the element frames in get_app_state. Same for y and the drag points"),
  y: z.number().int().nonnegative().optional(),
  from_x: z.number().int().nonnegative().optional(), from_y: z.number().int().nonnegative().optional(),
  to_x: z.number().int().nonnegative().optional(), to_y: z.number().int().nonnegative().optional(),
  direction: z.enum(["up", "down"]).optional(),
})

// OCU answers these before it touches the app. Its own text follows in the result.
function desktopRejection(reply: string) {
  if (/^appNotFound\(|\bnot on the accessibility bus\b/.test(reply)) {
    return failedTool("computer.desktop_app_unavailable", "That app is not available to the desktop tool. Use a name from list_apps. Drive the browser with the browser tool.")
  }
  if (/^(?:No app state is available\b|unknown element_index\b|Screenshot omitted\b)/.test(reply)) {
    return failedTool("computer.desktop_state_required", "Run get_app_state for this app, then act on what it returns.")
  }
  if (/^Missing required argument: /.test(reply)) {
    return failedTool("computer.desktop_invalid_arguments", "The desktop action is missing an argument.")
  }
  return failedTool("computer.desktop_action_failed", "Desktop operation failed.")
}

async function native(display: Display, { action, ...args }: z.infer<typeof desktopInput>) {
  if (action === "open_editor") {
    await display.launchAgentApp("mousepad", ["--disable-server"])
    return text("Opened Mousepad. Inspect it with get_app_state before editing.")
  }
  // OCU refuses every x/y click and drag until it has taken its own window screenshot.
  const result = await display.native(action, action === "get_app_state" ? { ...args, include_screenshot: true } : args)
  // OCU can attach a screenshot to every tree. Keep screen capture explicit.
  const content = (result.content as CallToolResult["content"]).filter(item => item.type === "text")
  if (result.isError) {
    const failure = desktopRejection(content[0]?.type === "text" ? content[0].text : "")
    return { ...failure, content: [...failure.content, ...content] }
  }
  return { content, isError: !!result.isError }
}

// Said with every result that leaves a video silent, so the agent never claims narration it does not have.
const silentVideo = " Tell the user the video has no narration, and never say it has narration or audio."

export function computerMcp(computer: Computer, signal: AbortSignal, passwords?: TestPasswords, speak?: Speak) {
  const server = new McpServer({ name: "computer", version: "1.0.0" }, {
    instructions: "For a screen recording or demo video, use the computer browser or desktop with capture " +
      "(start_recording before the steps, stop_recording when finished). This publishes a downloadable MP4 " +
      "in Moyai’s Computer panel. Recordings made with shell commands stay in the workspace. " +
      "Narrate every demo video: while recording, call capture narrate with one short spoken line before each step. " +
      "Moyai speaks it in the Moyai voice and puts it on the video’s audio track at that moment.",
  })
  const active = (request: AbortSignal) => AbortSignal.any([signal, request])
  server.registerTool("browser", {
    description: "Use Playwright in the shared visible Chromium. Returns tabs and a fresh snapshot with refs. Work directly in the browser; use request_handoff only for private sign-in or a step that requires the user. " +
      "On an app running in this sandbox (localhost), you can fill a password field with a made-up test password. " +
      "The user is asked to approve it first. Never do this with a real credential.",
    inputSchema: browserInput.shape,
  }, (input, extra) => browserWithApproval(computer, active(extra.signal), input, passwords))

  server.registerTool("desktop", {
    description: "Operate a native Linux app using Open Computer Use on the shared desktop. Open the editor or list apps, then get_app_state and use the app name for actions.",
    inputSchema: desktopInput.shape,
  }, (input, extra) => callDesktop(computer, input.action === "get_app_state", active(extra.signal), display => native(display, input),
    "computer.desktop_action_failed", "Desktop operation failed."))

  server.registerTool("capture", {
    description: "Inspect the screen, save a screenshot or record a demo video. Saved captures appear in Computer. " +
      "Use the returned sandbox path to copy files into the workspace for later use. Never capture private data. " +
      "While recording, narrate speaks text in the Moyai voice on the video’s audio track, starting at the moment you call it: " +
      "say what the viewer is about to see, do the step, then say the next line. Write lines the way you would say them to a teammate.",
    inputSchema: {
      action: z.enum(["inspect", "screenshot", "start_recording", "narrate", "stop_recording"]),
      text: z.string().optional().describe("For narrate: one or two short spoken sentences, up to 600 characters."),
    },
  }, async ({ action, text: spoken }, extra) => {
    const signal = active(extra.signal)
    const call = (run: (capture: Capture) => Promise<CallToolResult>) => callDesktop(computer, action === "inspect" || action === "screenshot",
      signal, (_, capture) => run(capture), "computer.capture_failed", "Could not capture the desktop.", action)
    if (action !== "narrate") {
      // A stop that finished has saved its video. Report it even if the call was cancelled meanwhile.
      let finished: CallToolResult | undefined
      const result = await call(async capture => {
        const done = await captured(capture, action, signal)
        if (action === "stop_recording") finished = done
        return done
      })
      return finished ?? result
    }
    const words = spokenText.safeParse(spoken)
    if (!words.success) return failedTool("computer.capture_failed", "Pass the words to speak in text, up to 600 characters.")
    // Hold the desktop only to mark the moment, never while the gateway speaks.
    let marked: { capture: Capture; line: ReturnType<Capture["mark"]> } | undefined
    const refused = await call(async capture => {
      marked = { capture, line: capture.mark() }
      return text("")
    })
    if (!marked) return refused
    if (!speak) return failedTool("computer.narration_unavailable", noVoice + " Keep recording: this video will have no narration." + silentVideo)
    try {
      const { at, seconds } = await marked.capture.voice(marked.line, speak(words.data, signal))
      return text(`Narration starts at ${at.toFixed(1)}s and takes ${seconds.toFixed(1)}s to say. Do the step it describes now.`)
    } catch (error) {
      if (signal.aborted) return failedTool("computer.cancelled", "Computer call cancelled.")
      if (error instanceof RecordingError) return failedTool("computer.capture_failed", error.message)
      return failedTool("computer.narration_unavailable", (error instanceof SpeechUnavailable ? error.message : "Moyai could not speak this line.") +
        " Keep recording: this line is not on the video. stop_recording will say whether the video has any narration.")
    }
  })

  async function captured(capture: Capture, action: "inspect" | "screenshot" | "start_recording" | "stop_recording", signal: AbortSignal) {
    if (action === "start_recording") {
      await capture.start("agent")
      return text("Recording the visible desktop. Call narrate with a spoken line before each step.")
    }
    if (action === "stop_recording") {
      const paths = await capture.stop(signal)
      const message = capture.recordingError ?? (capture.narrated ? "Video with narration ready in Computer." : "Video ready in Computer.")
      return text(message + (paths.length === 1 ? " Saved in the sandbox at " + paths[0] : "\nClips in order:\n" + paths.join("\n")) + captureLifetime +
        (capture.narrated ? capture.recordingError ? "\nThis video has narration." : "" : "\nThis video has no narration or audio." + silentVideo))
    }
    const { data, path } = await capture.screenshot(action === "screenshot")
    const result: CallToolResult = { content: [{ type: "image", data: data.toString("base64"), mimeType: "image/png" }] }
    if (path) result.content.push({ type: "text", text: "Screenshot ready in Computer. Saved in the sandbox at " + path + captureLifetime })
    return result
  }

  server.registerTool("request_handoff", {
    description: "Pause for private sign-in or another necessary step that only the user can perform. Explain what they should do in reason. For login, set signIn to true. " +
      "Waits for confirmation or cancellation. Inspect the screen again before continuing.",
    inputSchema: {
      reason: z.string().min(1).max(300).default("Complete the step that requires your input.").describe("Short instructions, no sensitive data"),
      signIn: z.boolean().default(false),
    },
  }, async ({ reason, signIn }, extra) => {
    const request = active(extra.signal)
    let outcome: Awaited<ReturnType<Computer["request"]>>
    try {
      outcome = await traceComputerCall("handoff", "request_handoff", request,
        () => computer.request(reason, signIn, request, handoffTimeoutMs()), result => result)
    } catch (error) {
      return computerFailure(error, request, "computer.handoff_failed", "Could not start the computer handoff.")
    }
    if (outcome === "timed_out") {
      if (signIn) return text("The handoff timed out. Private sign-in is still active, so the computer is unavailable until the user finishes or dismisses it in Moyai. " +
        "Do not poll the screen or request another handoff. Tell the user what is needed, then continue without the computer or end the turn.")
      return text(computer.hasHumanControl
        ? "The handoff timed out. A person still controls the desktop. Wait for control to return, then inspect the screen before acting."
        : "The handoff timed out. Desktop control returned. Inspect the screen before acting.")
    }
    if (outcome === "cancelled") {
      return failedTool("computer.cancelled", "The user cancelled. Do not assume success or repeat the action.")
    }
    const button = signIn ? "I’m signed in" : "Done, continue"
    return text(`The user explicitly confirmed this handoff by clicking “${button}” in Moyai. ` +
      "No further chat confirmation is needed. Inspect the current screen now to verify the outcome before acting.")
  })
  return server
}
