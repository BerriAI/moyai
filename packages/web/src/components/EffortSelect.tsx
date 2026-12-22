import React from "react"
import { Gauge, RotateCcw } from "lucide-react"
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

interface EffortSelectProps {
  modelId: string
  value: ReasoningEffort | null
  onChange: (value: ReasoningEffort | null) => void | Promise<void>
  disabled?: boolean
}

/**
 * Reasoning-effort control: lazily loads the levels the selected model accepts
 * and renders nothing when it takes none. The picked level rides on the session
 * (or the new-session draft); "default" hands control back to the model.
 */
export function EffortSelect({ modelId, value, onChange, disabled }: EffortSelectProps) {
  const [efforts, setEfforts] = React.useState<ReasoningEffort[]>()
  const [open, setOpen] = React.useState(false)
  const group = React.useId()

  React.useEffect(() => {
    setEfforts(undefined)
    if (!modelId) return
    // The server caches metadata by gateway and account revision. Reopening the
    // composer after changing settings must consult that cache again.
    const controller = new AbortController()
    api.modelEfforts(modelId, controller.signal).then(
      result => { if (!controller.signal.aborted) setEfforts(result.efforts) },
      () => { if (!controller.signal.aborted) setEfforts([]) },
    )
    return () => controller.abort()
  }, [modelId])

  if (!efforts?.length) return null
  const selectedIndex = value ? efforts.indexOf(value) : -1
  const label = value && selectedIndex >= 0 ? effortLabel(value) : null

  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger type="button" className="search-select compact effort-trigger" disabled={disabled}
      aria-label={`Reasoning effort, ${label ?? "model default"}`}
      title={`Reasoning effort: ${label ?? "model default"}`}>
      <Gauge size={14} aria-hidden />
      <span className="select-value">{label ?? "Effort"}</span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="menu effort-menu" aria-label="Reasoning effort" sideOffset={5} align="end" collisionPadding={10}>
        <div className="effort-head">
          <span className="effort-current">{label ?? "Default"}</span>
          <button type="button" className="effort-reset" aria-label="Use the model’s default effort"
            title="Use the model’s default effort" disabled={value === null} onClick={() => void onChange(null)}>
            <RotateCcw size={14} aria-hidden />
          </button>
        </div>
        <div className="effort-model" title={modelId}>{modelId}</div>
        <div className="effort-track" role="radiogroup" aria-label="Reasoning effort" id={group}>
          <span className="effort-rail" aria-hidden />
          {selectedIndex >= 0 &&
            <span className="effort-fill" aria-hidden style={{ width: `calc(16px + (100% - 32px) * ${position(selectedIndex, efforts.length)})` }} />}
          {efforts.map((effort, index) => (
            <button key={effort} type="button" role="radio" aria-checked={effort === value}
              aria-label={effortLabel(effort)} title={effortLabel(effort)}
              className={`effort-stop${selectedIndex >= 0 && index <= selectedIndex ? " reached" : ""}${effort === value ? " selected" : ""}`}
              style={{ left: `calc(16px + (100% - 32px) * ${position(index, efforts.length)})` }}
              onClick={() => void onChange(effort)}>
              <span className="effort-dot" aria-hidden />
            </button>
          ))}
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}
