import React from "react"
import { DropdownMenu, Slot } from "radix-ui"

/**
 * A menu's button that waits for a finger to lift. The menu library opens a menu as the pointer goes down, which is
 * right for a mouse. A finger that lands on the button may be starting a scroll, and the menu then opened under it,
 * stopped the scroll and kept the page out of reach. A touch or pen opens the menu on the tap instead, which the
 * browser only sends when the gesture was not a scroll. A mouse and the keyboard are left as they are.
 */
export function MenuTrigger({ asChild, children, ...props }: React.ComponentProps<typeof DropdownMenu.Trigger>) {
  return <DropdownMenu.Trigger asChild {...props}>
    <OnRelease>{asChild ? children : <button type="button">{children}</button>}</OnRelease>
  </DropdownMenu.Trigger>
}

/** Holds back the press the trigger hands down, and gives it to the trigger again when the tap arrives. */
function OnRelease({ onPointerDown, onPointerCancel, onClick, ...props }: React.ComponentProps<typeof Slot.Root>) {
  const waiting = React.useRef(false)
  return <Slot.Root {...props}
    onPointerDown={event => {
      // An open menu closes as before, on the press. Holding that back would let the tap open it again, since a press
      // outside an open menu's list has already closed it by the time the tap arrives.
      const open = event.currentTarget.getAttribute("aria-expanded") === "true"
      waiting.current = event.pointerType !== "mouse" && !open
      if (!waiting.current) onPointerDown?.(event)
    }}
    // A press the browser took over for a scroll is over, so a later click that has no press of its own opens nothing.
    onPointerCancel={event => {
      waiting.current = false
      onPointerCancel?.(event)
    }}
    onClick={event => {
      onClick?.(event)
      if (!waiting.current) return
      waiting.current = false
      // The trigger reads only the button and the control key, which a tap carries as a press does.
      onPointerDown?.(event as React.PointerEvent<HTMLElement>)
    }} />
}
