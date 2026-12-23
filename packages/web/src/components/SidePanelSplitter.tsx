import * as React from "react"

const widthKey = "moyai.side-panel-width"
const minWidth = 20
const maxWidth = 75

function clampWidth(width: number) {
  return Math.round(Math.max(minWidth, Math.min(maxWidth, width)))
}

/** The width of the panel beside the chat, as a percentage of the workspace, or null for each panel's default. */
export function useSidePanelWidth() {
  const [width, setWidth] = React.useState<number | null>(() => {
    try {
      const saved = Number(localStorage.getItem(widthKey))
      return saved > 0 ? clampWidth(saved) : null
    } catch { return null }
  })
  const resize = React.useCallback((next: number | null) => {
    const value = next === null ? null : clampWidth(next)
    setWidth(value)
    try {
      if (value === null) localStorage.removeItem(widthKey)
      else localStorage.setItem(widthKey, String(value))
    } catch { /* Storage can be unavailable; the width still applies to this page. */ }
  }, [])
  return [width, resize] as const
}

/** Sits on the left edge of whichever panel is open beside the chat. */
export function SidePanelSplitter({ width, onResize }: { width: number | null; onResize: (width: number | null) => void }) {
  const [dragging, setDragging] = React.useState(false)

  React.useEffect(() => {
    if (!dragging) return
    const { cursor, userSelect } = document.body.style
    document.body.style.cursor = "col-resize"
    document.body.style.userSelect = "none"
    return () => {
      document.body.style.cursor = cursor
      document.body.style.userSelect = userSelect
    }
  }, [dragging])

  function widthAt(handle: HTMLElement, clientX: number) {
    const bounds = handle.parentElement?.getBoundingClientRect()
    return bounds?.width ? (bounds.right - clientX) / bounds.width * 100 : null
  }
  function release(event: React.PointerEvent) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    event.currentTarget.releasePointerCapture(event.pointerId)
    setDragging(false)
  }
  return <div className="side-splitter" role="separator" aria-orientation="vertical" aria-label="Resize side panel"
    aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width ?? undefined}
    tabIndex={0} data-dragging={dragging || undefined} title="Drag to resize. Double-click to reset."
    onPointerDown={event => {
      if (event.button !== 0) return
      event.currentTarget.setPointerCapture(event.pointerId)
      setDragging(true)
    }}
    onPointerMove={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
      const next = widthAt(event.currentTarget, event.clientX)
      if (next !== null) onResize(next)
    }}
    onPointerUp={release}
    onPointerCancel={release}
    onLostPointerCapture={() => setDragging(false)}
    onDoubleClick={() => onResize(null)}
    onKeyDown={event => {
      // Step from the rendered width, since the chat's minimum can hold the panel narrower than the saved width.
      const handle = event.currentTarget.getBoundingClientRect()
      const current = widthAt(event.currentTarget, handle.left + handle.width / 2) ?? width ?? 50
      const next = { ArrowLeft: current + 2, ArrowRight: current - 2, Home: maxWidth, End: minWidth }[event.key]
      if (next === undefined) return
      event.preventDefault()
      onResize(next)
    }} />
}
