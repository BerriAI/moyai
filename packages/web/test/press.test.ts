import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { installPressFeedback, OFF, PRESS_MIN_MS, PRESSABLE, SCROLL_WAIT_MS, type PressDeps, type PressElement } from "../src/press"

/** A stand-in element. `is` lists the simple selectors it matches, `pressable` is short for a button, `scrolls` makes it a
    scrolling box for its children and `overflow` is what its computed overflow reads on both axes. */
function element(options: { parent?: FakeElement; pressable?: boolean; is?: string[]; off?: boolean; scrolls?: "x" | "y"; overflows?: boolean; overflow?: string } = {}) {
  const is = [...(options.is ?? []), ...(options.pressable ? ["button"] : []), ...(options.off ? [":disabled"] : [])]
  const matches = (selector: string) => selector.split(", ").some(part => is.includes(part))
  const attributes = new Map<string, string>()
  const self: FakeElement = {
    attributes, scrolls: options.scrolls, overflow: options.overflow,
    parentElement: options.parent ?? null,
    scrollHeight: options.scrolls === "y" || options.overflows ? 900 : 300, clientHeight: 300,
    scrollWidth: options.scrolls === "x" ? 900 : 300, clientWidth: 300,
    closest: selector => { for (let at: FakeElement | null = self; at; at = at.parentElement) if (at.matches(selector)) return at; return null },
    matches,
    setAttribute: (name, value) => { attributes.set(name, value) },
    removeAttribute: name => { attributes.delete(name) },
  }
  return self
}
interface FakeElement extends PressElement { parentElement: FakeElement | null; attributes: Map<string, string>; scrolls?: "x" | "y"; overflow?: string }

/** The feedback installed on a fake window with a clock the test moves by hand. */
function harness() {
  const listeners = new Map<string, (event: Event) => void>()
  let now = 0
  let timers: { at: number; run: () => void }[] = []
  let frames: (() => void)[] = []
  const deps: PressDeps = {
    now: () => now,
    setTimeout: (run, ms) => { const timer = { at: now + ms, run }; timers.push(timer); return timer },
    clearTimeout: timer => { timers = timers.filter(each => each !== timer) },
    requestFrame: run => { frames.push(run); return run },
    cancelFrame: frame => { frames = frames.filter(each => each !== frame) },
    overflow: target => {
      const { scrolls, overflow = "visible" } = target as FakeElement
      return { x: scrolls === "x" ? "auto" : overflow, y: scrolls === "y" ? "auto" : overflow }
    },
  }
  const remove = installPressFeedback({
    addEventListener: (type: string, listener: (event: Event) => void) => { listeners.set(type, listener) },
    removeEventListener: (type: string) => { listeners.delete(type) },
  } as unknown as Window, deps)
  const fire = (type: string, target: FakeElement | null, more: Record<string, unknown> = {}) =>
    listeners.get(type)?.({ pointerType: "touch", isPrimary: true, pointerId: 1, target, ...more } as unknown as Event)
  const advance = (ms: number) => {
    now += ms
    // One frame per step: a frame asked for while this one runs belongs to the next step.
    for (const frame of frames.splice(0)) frame()
    for (const timer of timers.filter(each => each.at <= now)) { timers = timers.filter(each => each !== timer); timer.run() }
  }
  return { fire, advance, remove, listeners }
}
const pressed = (target: FakeElement) => target.attributes.has("data-pressed")

test("a finger landing on a control marks it pressed at once, from the icon inside it too", () => {
  const { fire } = harness()
  const button = element({ pressable: true })
  fire("pointerdown", element({ parent: button }))
  assert.ok(pressed(button), "the pressed look does not wait for the finger to lift or for the click")
})

test("a quick tap stays pressed long enough to be seen, then clears", () => {
  const { fire, advance } = harness()
  const button = element({ pressable: true })
  fire("pointerdown", button)
  advance(30)
  fire("pointerup", button)
  assert.ok(pressed(button), "lifting after 30 ms keeps the pressed look")
  advance(PRESS_MIN_MS - 31)
  assert.ok(pressed(button))
  advance(1)
  assert.ok(!pressed(button), `clears ${PRESS_MIN_MS} ms after it showed`)
})

test("a long press clears as soon as the finger lifts", () => {
  const { fire, advance } = harness()
  const button = element({ pressable: true })
  fire("pointerdown", button)
  advance(400)
  assert.ok(pressed(button), "stays pressed for as long as the finger is down")
  fire("pointerup", button)
  advance(0)
  assert.ok(!pressed(button))
})

test("inside a scrolling list the pressed look waits, so the start of a scroll does not flash a row", () => {
  for (const axis of ["y", "x"] as const) {
    const { fire, advance } = harness()
    const row = element({ pressable: true, parent: element({ parent: element({ scrolls: axis }) }) })
    fire("pointerdown", row)
    assert.ok(!pressed(row), "not yet: this may be a scroll")
    advance(SCROLL_WAIT_MS - 1)
    fire("pointercancel", row)
    advance(SCROLL_WAIT_MS)
    assert.ok(!pressed(row), "a touch the browser turned into a scroll never shows")

    fire("pointerdown", row)
    advance(SCROLL_WAIT_MS)
    assert.ok(pressed(row), `a finger still resting after ${SCROLL_WAIT_MS} ms is a press`)
    fire("pointercancel", row)
    assert.ok(!pressed(row), "a scroll that starts late clears it at once")
  }
})

test("a tap inside a scrolling list shows when the finger lifts before the wait is over", () => {
  const { fire, advance } = harness()
  const row = element({ pressable: true, parent: element({ scrolls: "y" }) })
  fire("pointerdown", row)
  advance(20)
  fire("pointerup", row)
  assert.ok(pressed(row))
  advance(PRESS_MIN_MS)
  assert.ok(!pressed(row))
  advance(SCROLL_WAIT_MS)
  assert.ok(!pressed(row), "the wait it skipped does not light the row again")
})

test("content that overflows a box which cannot scroll does not delay the press", () => {
  const { fire } = harness()
  const button = element({ pressable: true, parent: element({ overflows: true, parent: element() }) })
  fire("pointerdown", button)
  assert.ok(pressed(button))
})

test("the page itself counts as a scrolling list unless its root clips", () => {
  const { fire } = harness()
  const inPage = element({ pressable: true, parent: element({ parent: element({ overflows: true }) }) })
  fire("pointerdown", inPage)
  assert.ok(!pressed(inPage), "a root with overflow left at visible scrolls the viewport")
  const inApp = element({ pressable: true, parent: element({ parent: element({ overflows: true, overflow: "hidden" }) }) })
  fire("pointerdown", inApp)
  assert.ok(pressed(inApp))
})

test("every kind of control that opens on a tap is pressable, and the innermost one wins", () => {
  for (const kind of ["button", "a[href]", "summary", "[role=button]", "[role=menuitem]", "[role=menuitemradio]", "[role=menuitemcheckbox]", "[role=option]", "[role=tab]", "[role=radio]", "[data-pressable]"]) {
    const { fire } = harness()
    const control = element({ is: [kind] })
    fire("pointerdown", element({ parent: control }))
    assert.ok(pressed(control), kind)
  }
  assert.equal(PRESSABLE.split(", ").length, 11)
  for (const kind of [":disabled", "[aria-disabled=true]", "[data-disabled]"]) {
    const { fire } = harness()
    const control = element({ is: ["button", kind] })
    fire("pointerdown", control)
    assert.ok(!pressed(control), kind)
  }
  assert.equal(OFF.split(", ").length, 4)
  const { fire } = harness()
  const card = element({ is: ["[data-pressable]"] }), menu = element({ pressable: true, parent: card })
  fire("pointerdown", menu)
  assert.ok(pressed(menu) && !pressed(card), "a button inside a card takes the press")
  fire("pointercancel", menu)
  const title = element({ is: ["button", "[data-press-parent]"], parent: element({ parent: card }) })
  fire("pointerdown", title)
  assert.ok(pressed(card) && !pressed(title), "a card's title lights the card it opens")
  fire("pointercancel", title)
  // A disabled button that lets touches through hands them to the wrapper that swallows its click, so the card must not light.
  const swallowed = element({ is: ["[data-press-none]"], parent: card })
  fire("pointerdown", swallowed)
  assert.ok(!pressed(card) && !pressed(swallowed), "a wrapper that swallows the tap lights nothing")
  const live = element({ pressable: true, parent: swallowed })
  fire("pointerdown", live)
  assert.ok(pressed(live) && !pressed(card), "an enabled button inside that wrapper still lights")
  fire("pointercancel", live)
  const alone = element({ is: ["button", "[data-press-parent]"] })
  fire("pointerdown", alone)
  assert.ok(pressed(alone), "with no container to light, the control lights itself")
})

test("a scroll that starts in a tap's last moment clears it", () => {
  const { fire, advance } = harness()
  const button = element({ pressable: true })
  fire("pointerdown", button)
  fire("pointerup", button)
  fire("pointercancel", button)
  assert.ok(!pressed(button))
  assert.doesNotThrow(() => advance(PRESS_MIN_MS))
})

test("a mouse, a second finger, a disabled control and plain text are left alone", () => {
  const { fire } = harness()
  const button = element({ pressable: true })
  fire("pointerdown", button, { pointerType: "mouse" })
  assert.ok(!pressed(button), "a mouse keeps hover and :active")
  fire("pointerdown", button, { isPrimary: false, pointerId: 2 })
  assert.ok(!pressed(button))
  const disabled = element({ pressable: true, off: true })
  fire("pointerdown", disabled)
  assert.ok(!pressed(disabled))
  assert.doesNotThrow(() => fire("pointerdown", element()))
  assert.doesNotThrow(() => fire("pointerdown", null))
})

test("only the finger that pressed releases it, and a new press replaces one whose end never arrived", () => {
  const { fire, advance } = harness()
  const first = element({ pressable: true }), second = element({ pressable: true })
  fire("pointerdown", first)
  fire("pointerup", first, { pointerId: 7 })
  fire("pointercancel", first, { pointerId: 7 })
  advance(PRESS_MIN_MS)
  assert.ok(pressed(first), "another pointer ending does not clear it")
  fire("pointerdown", second, { pointerId: 2 })
  assert.ok(!pressed(first) && pressed(second))
  fire("pointerup", second, { pointerId: 2 })
  fire("pointerdown", first, { pointerId: 3 })
  advance(PRESS_MIN_MS)
  assert.ok(!pressed(second) && pressed(first), "the earlier tap's timer does not clear the newer press")
})

test("removing the feedback clears the mark and the listeners", () => {
  const { fire, remove, listeners } = harness()
  const button = element({ pressable: true })
  fire("pointerdown", button)
  remove()
  assert.ok(!pressed(button))
  assert.equal(listeners.size, 0)
})

test("the pressed look is one tint drawn over any fill, and the app installs it", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
  const base = read("../src/style.css")
  assert.match(base, /\[data-pressed\] \{ background-image: linear-gradient\(var\(--press-tint\), var\(--press-tint\)\) !important; \}/)
  assert.match(base, /--press-tint: color-mix\(in srgb, var\(--ui-foreground\) \d+%, transparent\);/, "the tint is see-through and follows the theme's text color")
  assert.match(read("../src/main.tsx"), /^installPressFeedback\(window\)$/m)
  // The round composer and call buttons shrink under a finger as they do under a mouse.
  for (const sheet of ["session", "speech", "talk"]) assert.match(read(`../src/components/${sheet}.css`), /:is\(:active, \[data-pressed\]\) \{ transform: scale\(\.93\); \}/, sheet)
  assert.match(read("../src/components/KanbanBoard.tsx"), /<span data-press-none="" onClick=\{event => event\.stopPropagation\(\)\}>/)
  // A finger would otherwise get both tints once the browser's own `:active` catches up.
  const phone = read("../src/mobile.css")
  assert.match(phone, /\.kanban-tabs button\[data-pressed\]::before \{[^}]*background-image: linear-gradient\(var\(--press-tint\), var\(--press-tint\)\); \}/, "every board tab shows a press, the chosen one too")
  // An attribute inside :has() made every press restyle far more of the page, so the card's title hands its press up in press.ts.
  assert.doesNotMatch(read("../src/style.css") + phone, /:has\([^)]*data-pressed/)
  const forMouse = phone.match(/@media \(hover: hover\) \{\n[^\n]*:active[^\n]*\n\s*\}/)?.[0] ?? ""
  assert.equal(phone.replace(forMouse, "").match(/:active \{ background/g), null, "phone :active fills apply to a mouse only")
  assert.ok(forMouse.includes(".mobile-sidebar .sidebar-session:active"))
})
