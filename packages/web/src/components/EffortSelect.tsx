import React from "react"
import { Gauge, RotateCcw } from "lucide-react"
import { Popover } from "radix-ui"
import type { ReasoningEffort } from "@moyai/shared"
import { api } from "../v2-api"
import "./effort-select.css"

export function effortLabel(effort: ReasoningEffort) {
  return effort === "xhigh" ? "Extra high" : effort[0].toUpperCase() + effort.slice(1)
}

// Short-lived per-model cache: an admin can point the deployment at another
// gateway without a reload, so levels expire instead of living for the page.
const effortCache = new Map<string, { until: number; promise: Promise<ReasoningEffort[]> }>()
const effortCacheTtl = 5 * 60_000

function loadEfforts(modelId: string) {
  const cached = effortCache.get(modelId)
  if (cached && cached.until > Date.now()) return cached.promise
  const promise = api.modelEfforts(modelId).then(result => result.efforts)
  effortCache.set(modelId, { until: Date.now() + effortCacheTtl, promise })
  promise.catch(() => effortCache.delete(modelId))
  return promise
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
    let active = true
    setEfforts(undefined)
    if (!modelId) return
    loadEfforts(modelId).then(
      list => { if (active) setEfforts(list) },
      () => { if (active) setEfforts([]) },
    )
    return () => { active = false }
  }, [modelId])

  if (!efforts?.length) return null
  const selectedIndex = value ? efforts.indexOf(value) : -1
  const triggerLabel = value && selectedIndex >= 0 ? effortLabel(value) : "Effort"

  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger type="button" className="search-select compact effort-trigger" disabled={disabled}
      aria-label={`Reasoning effort, ${value ? effortLabel(value) : "model default"}`}
      title={`Reasoning effort: ${value ? effortLabel(value) : "model default"}`}>
      <Gauge size={14} aria-hidden />
      <span className="select-value">{triggerLabel}</span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="menu effort-menu" aria-label="Reasoning effort" sideOffset={5} align="end" collisionPadding={10}>
        <div className="effort-head">
          <span className="effort-current">{value && selectedIndex >= 0 ? effortLabel(value) : "Default"}</span>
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
