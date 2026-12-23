import React from "react"
import { Check, ChevronDown, Search } from "lucide-react"
import { Popover } from "radix-ui"
import "./search-select.css"

type Choice<T extends string> = {
  value: T
  label: string
  icon?: React.ReactNode
  badge?: { label: string; icon?: React.ReactNode }
  disabled?: boolean
  // Heading shown above the first option of each run that shares it.
  group?: string
}

function choiceLabel(choice: Choice<string>) {
  return choice.badge ? `${choice.label} (${choice.badge.label})` : choice.label
}

function ChoiceBadge({ label, icon }: NonNullable<Choice<string>["badge"]>) {
  return <span className="select-badge">{icon}<span>{label}</span></span>
}

interface SearchSelectProps<T extends string> {
  label: string
  options: Choice<T>[]
  value: T
  onChange: (value: T) => void
  disabled?: boolean
  title?: string
  compact?: boolean
}

export function SearchSelect<T extends string>({
  label, options, value, onChange, disabled, title, compact,
}: SearchSelectProps<T>) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const [highlight, setHighlight] = React.useState<T>()
  const list = React.useId()
  const current = options.find(option => option.value === value)
  const selected = current?.label ?? value
  const selectedLabel = current ? choiceLabel(current) : value
  const triggerLabel = selectedLabel || (options.length ? "" : "No options")
  const filtered = options.filter(option => choiceLabel(option).toLowerCase().includes(query.trim().toLowerCase()))
  const enabled = filtered.filter(option => !option.disabled)
  const active = enabled.find(option => option.value === highlight) ?? enabled[0]
  const activeId = active && `${list}-${filtered.indexOf(active)}`

  React.useEffect(() => {
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" })
  }, [open, activeId])

  function choose(option: Choice<T>) {
    if (option.disabled) return
    setOpen(false)
    if (option.value !== value) onChange(option.value)
  }

  function handleKey(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === "Enter") {
      event.preventDefault()
      if (active) choose(active)
    }
    if (active && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault()
      const step = event.key === "ArrowDown" ? 1 : -1
      setHighlight(enabled[(enabled.indexOf(active) + step + enabled.length) % enabled.length].value)
    }
  }

  return <Popover.Root open={open} onOpenChange={next => {
    setQuery("")
    setHighlight(value)
    setOpen(next)
  }}>
    <Popover.Trigger type="button" className={`search-select${compact ? " compact" : ""}`}
      aria-label={triggerLabel ? `${label}, ${triggerLabel}` : label} title={title ?? (selectedLabel || label)}
      disabled={disabled || !options.length}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault()
          event.currentTarget.click()
        }
      }}>
      {current?.icon && <span className="select-icon" aria-hidden>{current.icon}</span>}
      <span className="select-value">{selected || label}</span>
      {current?.badge && <ChoiceBadge {...current.badge} />}
      <ChevronDown size={14} aria-hidden />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="menu select-menu" aria-label={label} sideOffset={5} align="start" collisionPadding={10}>
        <label className="select-search">
          <Search size={16} aria-hidden />
          <input type="text" autoComplete="off" spellCheck={false} role="combobox" aria-label={`Search ${label}`}
            aria-autocomplete="list" aria-expanded aria-controls={list} aria-activedescendant={activeId}
            placeholder={`Search ${label.toLowerCase()}`} value={query} onKeyDown={handleKey}
            onChange={event => { setQuery(event.target.value); setHighlight(undefined) }} />
        </label>
        <div className="select-options" role="listbox" aria-label={label} id={list}>
          {filtered.map((option, index) => <React.Fragment key={option.value}>
            {option.group && option.group !== filtered[index - 1]?.group
              && <div className="select-group" role="presentation">{option.group}</div>}
            <button type="button" role="option" tabIndex={-1}
              id={`${list}-${index}`} disabled={option.disabled} aria-selected={option.value === value}
              data-highlighted={option === active || undefined} onPointerMove={event => {
                if (event.pointerType === "mouse" && !option.disabled) setHighlight(option.value)
              }}
              onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}>
              <span className="select-label">
                {option.icon && <span className="select-icon" aria-hidden>{option.icon}</span>}
                <span>{option.label}</span>
                {option.badge && <ChoiceBadge {...option.badge} />}
              </span>
              {option.value === value && <Check size={15} aria-hidden />}
            </button>
          </React.Fragment>)}
        </div>
        {!filtered.length && <p role="status">No matches</p>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}
