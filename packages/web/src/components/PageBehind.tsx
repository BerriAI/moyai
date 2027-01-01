import React from "react"

/** How many modal layers are open, so the page is unmarked only when the last one has gone. */
let open = 0

/**
 * Keeps the page out of a modal layer's way without restyling it. A modal dialog or menu turns pointer events off on
 * body, and every element inherits that, so opening one over a long conversation restyled all of it, and closing it
 * did so again. Rendered inside the layer's content, this marks the page so it keeps its own value while the layer is
 * open. Something must then lie over the page to take every press: a dialog has its overlay, and a menu asks for a
 * `scrim`. Alerts are the one part of the page stacked above an overlay, so the stylesheet turns them off by name.
 */
export function PageBehind({ scrim = false }: { scrim?: boolean }) {
  const cover = React.useRef<HTMLElement | null>(null)
  // Before paint and before the layer's own effect changes body, so the page never inherits the change.
  React.useLayoutEffect(() => {
    if (open++ === 0) document.getElementById("root")?.classList.add("behind-modal")
    if (!scrim) return
    // Made by hand and put on body: as a child of the menu it would count as inside it, and a press on it would
    // not close the menu.
    cover.current = document.createElement("div")
    cover.current.className = "page-scrim"
    cover.current.setAttribute("aria-hidden", "true")
    document.body.append(cover.current)
  }, [scrim])
  // A passive cleanup runs after the layer's own, which puts body back first, so the page does not inherit the change on the way out.
  React.useEffect(() => () => {
    if (--open === 0) document.getElementById("root")?.classList.remove("behind-modal")
    cover.current?.remove()
    cover.current = null
  }, [scrim])
  return null
}
