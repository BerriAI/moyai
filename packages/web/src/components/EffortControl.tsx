import { EffortSchema, type Effort } from "@moyai/shared"
import { RotateCcw, Zap } from "lucide-react"
import { Popover, Slider } from "radix-ui"

const levels = EffortSchema.options

export function EffortControl({ value, model, disabled, onChange }: {
  value?: Effort
  model: string
  disabled: boolean
  onChange: (value?: Effort) => void
}) {
  const label = value ? value[0].toUpperCase() + value.slice(1) : "Auto"
  return <Popover.Root>
    <Popover.Trigger type="button" className="effort-trigger" disabled={disabled}
      title={`Reasoning effort: ${label}`} aria-label={`Reasoning effort: ${label}`}>
      <Zap size={15} fill="currentColor" /><span>{label}</span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="menu effort-menu" side="top" align="end" sideOffset={8} collisionPadding={12}
        aria-label="Reasoning effort">
        <Zap size={17} fill="currentColor" />
        <div><strong>{label}</strong><small title={model}>{model}</small></div>
        <button type="button" aria-label="Reset effort to Auto" title="Reset to Auto" onClick={() => onChange()}>
          <RotateCcw size={16} />
        </button>
        <Slider.Root className="effort-slider" min={0} max={levels.length} step={1}
          value={[value ? levels.indexOf(value) + 1 : 0]} onValueChange={([index]) => onChange(levels[index - 1])}>
          <Slider.Track><Slider.Range /></Slider.Track>
          <Slider.Thumb aria-label="Reasoning effort" aria-valuetext={label} />
        </Slider.Root>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}
