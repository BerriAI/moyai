// Chrome gives a finger `:active` only once it is sure the touch is a press: about 100 ms into a hold, or as the finger
// lifts, in the same step as the click. A tap's pressed look was therefore never drawn before the tap's own work, and
// the first thing to change on screen was the result. This marks the control when the finger lands instead.

export const PRESSABLE = "button, a[href], summary, [role=button], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option], [role=tab], [role=radio], [data-pressable]"
/** `data-press-none` marks a wrapper that swallows the tap, such as the one around a disabled button that lets touches through. */
export const OFF = ":disabled, [aria-disabled=true], [data-disabled], [data-press-none]"
/** A finger that means to scroll has usually moved by now, so a control inside a scrolling list waits this long before it
    lights up. Longer would hide more scroll starts, but a tap is over in about 80 ms and has to show before it ends. */
export const SCROLL_WAIT_MS = 40
/** The shortest time the pressed look stays once shown, so a quick tap is still seen. */
export const PRESS_MIN_MS = 100

export interface PressElement {
  parentElement: PressElement | null
  scrollHeight: number; clientHeight: number; scrollWidth: number; clientWidth: number
  closest(selector: string): PressElement | null
  matches(selector: string): boolean
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
}
interface PressEvent { pointerType: string; isPrimary: boolean; pointerId: number; target: unknown }
export interface PressDeps {
  now(): number
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
  requestFrame(run: () => void): unknown
  cancelFrame(frame: unknown): void
  /** The computed `overflow-x` and `overflow-y` of an element. */
  overflow(element: PressElement): { x: string; y: string }
}

const scrolling = (value: string) => value === "auto" || value === "scroll"

/** Whether a finger landing on this control might be the start of a scroll. */
function insideScroller(element: PressElement, overflow: PressDeps["overflow"]) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const tall = parent.scrollHeight > parent.clientHeight, wide = parent.scrollWidth > parent.clientWidth
    if (!tall && !wide) continue
    const { x, y } = overflow(parent)
    // The page itself scrolls unless its root says otherwise.
    const scrolls = parent.parentElement ? scrolling : (value: string) => value === "visible" || scrolling(value)
    if ((tall && scrolls(y)) || (wide && scrolls(x))) return true
  }
  return false
}

/** Marks the control under a finger with `data-pressed` from touch down until the finger lifts. Returns a function that removes the listeners. */
export function installPressFeedback(
  root: Pick<Window, "addEventListener" | "removeEventListener">,
  deps: PressDeps = {
    now: () => performance.now(),
    setTimeout: (run, ms) => window.setTimeout(run, ms),
    clearTimeout: timer => window.clearTimeout(timer as number),
    requestFrame: run => window.requestAnimationFrame(run),
    cancelFrame: frame => window.cancelAnimationFrame(frame as number),
    overflow: element => { const style = getComputedStyle(element as unknown as Element); return { x: style.overflowX, y: style.overflowY } },
  },
) {
  let press: { element: PressElement; pointerId: number; downAt: number; shownAt?: number; wait?: unknown; fade?: unknown } | undefined
  const show = () => {
    if (!press || press.shownAt !== undefined) return
    deps.cancelFrame(press.wait)
    press.element.setAttribute("data-pressed", "")
    press.shownAt = deps.now()
  }
  // Counted in frames: Chrome holds timers back for about 100 ms after a finger lands, and frames keep running.
  const waited = () => {
    if (!press || press.shownAt !== undefined) return
    if (deps.now() - press.downAt >= SCROLL_WAIT_MS) show()
    else press.wait = deps.requestFrame(waited)
  }
  const clear = () => {
    if (!press) return
    deps.cancelFrame(press.wait)
    deps.clearTimeout(press.fade)
    press.element.removeAttribute("data-pressed")
    press = undefined
  }
  const down = (event: Event) => {
    const { pointerType, isPrimary, pointerId, target } = event as unknown as PressEvent
    // A mouse already has hover and `:active`, which the browser applies on the button going down.
    if (pointerType === "mouse" || !isPrimary) return
    // A press whose end never arrived, or one still showing its last moment, gives way to the new one.
    clear()
    const control = (target as Partial<PressElement> | null)?.closest?.(`${PRESSABLE}, [data-press-none]`)
    if (!control || control.matches(OFF)) return
    // A control that only repeats what its container does, such as a card's title, lights the container.
    const element = (control.matches("[data-press-parent]") && control.parentElement?.closest("[data-pressable]")) || control
    press = { element, pointerId, downAt: deps.now() }
    if (insideScroller(element, deps.overflow)) press.wait = deps.requestFrame(waited)
    else show()
  }
  const up = (event: Event) => {
    if (!press || (event as unknown as PressEvent).pointerId !== press.pointerId || press.fade !== undefined) return
    // Lifting without having scrolled is a tap, so a control that was still waiting shows now.
    show()
    press.fade = deps.setTimeout(clear, Math.max(0, PRESS_MIN_MS - (deps.now() - press.shownAt!)))
  }
  // The browser cancels the pointer when the touch turns into a scroll, a drag or a system gesture.
  const cancel = (event: Event) => { if (press && (event as unknown as PressEvent).pointerId === press.pointerId) clear() }
  // Capture, so a control that stops the event still shows the press.
  root.addEventListener("pointerdown", down, true)
  root.addEventListener("pointerup", up, true)
  root.addEventListener("pointercancel", cancel, true)
  return () => {
    clear()
    root.removeEventListener("pointerdown", down, true)
    root.removeEventListener("pointerup", up, true)
    root.removeEventListener("pointercancel", cancel, true)
  }
}
