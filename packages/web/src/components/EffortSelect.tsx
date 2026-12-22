import React from "react"
import { Gauge, RotateCcw } from "lucide-react"
import { Popover } from "radix-ui"
import type { ReasoningEffort } from "@moyai/shared"
import { api } from "../v2-api"
import "./effort-select.css"

export function effortLabel(effort: ReasoningEffort) {
  return effort === "xhigh" ? "Extra high" : effort[0].toUpperCase() + effort.slice(1)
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
  const group = React.useId()
  const onEffortsChangeRef = React.useRef(onEffortsChange)
  onEffortsChangeRef.current = onEffortsChange

  React.useEffect(() => {
    setEfforts(undefined)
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
          {selectedIndex >= 0 && efforts.length > 1 &&
            <span className="effort-fill" aria-hidden style={{ width: `${(selectedIndex / (efforts.length - 1)) * 100}%` }} />}
          {efforts.map((effort, index) => (
            <button key={effort} type="button" role="radio" aria-checked={effort === value}
              aria-label={effortLabel(effort)} title={effortLabel(effort)}
              className={`effort-stop${selectedIndex >= 0 && index <= selectedIndex ? " reached" : ""}${effort === value ? " selected" : ""}`}
              onClick={() => void onChange(effort)}>
              <span className="effort-dot" aria-hidden />
            </button>
          ))}
        </div>
        <div className="effort-ends" aria-hidden>
          <span>{effortLabel(efforts[0])}</span>
          <span>{effortLabel(efforts[efforts.length - 1])}</span>
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}
