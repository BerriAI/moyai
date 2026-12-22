import React from "react"
import { RotateCcw } from "lucide-react"
import { Popover } from "radix-ui"
import type { ReasoningEffort } from "@moyai/shared"
import { api } from "../v2-api"
import "./effort-select.css"

export function effortLabel(effort: ReasoningEffort) {
  return effort === "xhigh" ? "Extra high" : effort[0].toUpperCase() + effort.slice(1)
}

/** Fraction along the track for a stop, with the lone stop of a one-level model centered. */
function position(index: number, count: number) {
  return count > 1 ? index / (count - 1) : 0.5
}

/** Rising bars showing the chosen level against the model's range, like T3's effort glyph. */
function EffortGlyph({ selectedIndex, count }: { selectedIndex: number; count: number }) {
  const bars = [4, 7, 10, 13]
  // Map the model's levels onto four bars so the glyph reads the same for 2- and 5-level models.
  const lit = selectedIndex < 0 ? 0 : Math.max(1, Math.round(((selectedIndex + 1) / count) * bars.length))
  return <svg className="effort-glyph" width="14" height="14" viewBox="0 0 14 14" aria-hidden>
    {bars.map((height, index) => (
      <rect key={index} x={index * 3.5 + 0.5} y={13 - height} width="2.5" height={height} rx="1.25"
        className={index < lit ? "lit" : undefined} />
    ))}
  </svg>
}

interface EffortSelectProps {
  modelId: string
  revision?: string | number | null
  value: ReasoningEffort | null
  onChange: (value: ReasoningEffort | null) => void | Promise<void>
  onEffortsChange?: (efforts: ReasoningEffort[] | undefined) => void
  disabled?: boolean
}

/**
 * Reasoning-effort control: lazily loads the levels the selected model accepts
 * and renders nothing when it takes none. The picked level rides on the session
 * (or the new-session draft); "default" hands control back to the model.
 */
export function EffortSelect({ modelId, revision, value, onChange, onEffortsChange, disabled }: EffortSelectProps) {
  const [efforts, setEfforts] = React.useState<ReasoningEffort[]>()
  const [open, setOpen] = React.useState(false)
  // Shown while a change is in flight, so keyboard stepping on an active
  // session (where the new value lands only after the PATCH) stays responsive.
  const [pending, setPending] = React.useState<ReasoningEffort | null>()
  const stops = React.useRef<Array<HTMLButtonElement | null>>([])
  const request = React.useRef(0)
  const group = React.useId()
  const onEffortsChangeRef = React.useRef(onEffortsChange)
  onEffortsChangeRef.current = onEffortsChange

  React.useEffect(() => {
    setEfforts(undefined)
    setPending(undefined)
    onEffortsChangeRef.current?.(undefined)
    if (!modelId) return
    // The server caches metadata by gateway and account revision. Reopening the
    // composer after changing settings must consult that cache again.
    const controller = new AbortController()
    api.modelEfforts(modelId, controller.signal).then(
      result => {
        if (controller.signal.aborted) return
        setEfforts(result.efforts)
        onEffortsChangeRef.current?.(result.efforts)
      },
      () => {
        if (controller.signal.aborted) return
        setEfforts([])
        onEffortsChangeRef.current?.([])
      },
    )
    return () => controller.abort()
  }, [modelId, revision])

  if (!efforts?.length) return null
  const shown = pending !== undefined ? pending : value
  const selectedIndex = shown ? efforts.indexOf(shown) : -1
  const label = shown && selectedIndex >= 0 ? effortLabel(shown) : null
  const at = (index: number) => `calc(16px + (100% - 32px) * ${position(index, efforts.length)})`

  const select = (effort: ReasoningEffort | null) => {
    const token = ++request.current
    setPending(effort)
    // The composer resolves only once its PATCH settles, so `value` already
    // holds the outcome when pending clears: the new level, or — after a
    // failure — the old one, rolling the control back and allowing a retry.
    // Only the newest request may clear, so a slow early save cannot wipe a
    // newer selection.
    const settle = () => { if (request.current === token) setPending(undefined) }
    Promise.resolve(onChange(effort)).then(settle, settle)
  }
  const goTo = (index: number) => {
    // While disabled (the composer is saving) a change would be silently
    // dropped by the busy guard upstream, so refuse it instead of losing it.
    if (disabled || index === selectedIndex) return
    select(efforts[index])
    stops.current[index]?.focus()
  }
  const onTrackKeyDown = (event: React.KeyboardEvent) => {
    const step = (delta: number) =>
      goTo(selectedIndex < 0 ? (delta > 0 ? 0 : efforts.length - 1) : Math.min(efforts.length - 1, Math.max(0, selectedIndex + delta)))
    const moves: Record<string, () => void> = {
      ArrowRight: () => step(1), ArrowUp: () => step(1),
      ArrowLeft: () => step(-1), ArrowDown: () => step(-1),
      Home: () => goTo(0), End: () => goTo(efforts.length - 1),
    }
    const move = moves[event.key]
    if (move) { event.preventDefault(); move() }
  }

  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger type="button" className="search-select compact effort-trigger" disabled={disabled}
      aria-label={`Reasoning effort, ${label ?? "model default"}`}
      title={`Reasoning effort: ${label ?? "model default"}`}>
      <EffortGlyph selectedIndex={selectedIndex} count={efforts.length} />
      <span className="select-value">{label ?? "Effort"}</span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="menu effort-menu" aria-label="Reasoning effort" sideOffset={5} align="end" collisionPadding={10}>
        <div className="effort-head">
          <span className="effort-current">{label ?? "Default"}</span>
          <button type="button" className="effort-reset" aria-label="Use the model’s default effort"
            title="Use the model’s default effort" disabled={disabled || shown === null} onClick={() => select(null)}>
            <RotateCcw size={14} aria-hidden />
          </button>
        </div>
        <div className="effort-model" title={modelId}>{modelId}</div>
        <div className="effort-track" role="radiogroup" aria-label="Reasoning effort" id={group} onKeyDown={onTrackKeyDown}>
          <span className="effort-rail" aria-hidden />
          {selectedIndex >= 0 && <>
            <span className="effort-fill" aria-hidden style={{ width: at(selectedIndex) }} />
            <span className="effort-thumb" aria-hidden style={{ left: at(selectedIndex) }} />
          </>}
          {efforts.map((effort, index) => (
            <button key={effort} type="button" role="radio" aria-checked={effort === shown}
              ref={element => { stops.current[index] = element }}
              tabIndex={index === (selectedIndex >= 0 ? selectedIndex : 0) ? 0 : -1}
              aria-label={effortLabel(effort)} title={effortLabel(effort)}
              className={`effort-stop${selectedIndex >= 0 && index <= selectedIndex ? " reached" : ""}${effort === shown ? " selected" : ""}`}
              style={{ left: at(index) }}
              onClick={() => goTo(index)}>
              <span className="effort-dot" aria-hidden />
            </button>
          ))}
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}
