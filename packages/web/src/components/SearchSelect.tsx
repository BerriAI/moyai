import React from "react"
import { Check, ChevronDown, Search } from "lucide-react"
import { Popover } from "radix-ui"
import "./search-select.css"

export type Choice<T extends string> = {
  value: T
  label: string
  // Muted text on the trailing edge of the row.
  hint?: string
  // Tooltip for the row, also matched by search.
  title?: string
  icon?: React.ReactNode
  badge?: { label: string; icon?: React.ReactNode }
  disabled?: boolean
  // Listed ahead of other matches while searching.
  searchFirst?: boolean
  // Heading shown above the first option of each run that shares it.
  group?: string
}

function choiceLabel(choice: Choice<string>) {
  return choice.badge ? `${choice.label} (${choice.badge.label})` : choice.label
}

export function ChoiceBadge({ label, icon }: NonNullable<Choice<string>["badge"]>) {
  return <span className="select-badge">{icon}<span>{label}</span></span>
}

/** Search field with a keyboard-navigable listbox. Mount it fresh to reset the query and highlight. */
export function SearchOptions<T extends string>({ label, options, value, onChoose, disabled }: {
  label: string
  options: Choice<T>[]
  value: T
  onChoose: (value: T) => void
  disabled?: boolean
}) {
  const [query, setQuery] = React.useState("")
  const [highlight, setHighlight] = React.useState<T | undefined>(value)
  const list = React.useId()
  const wanted = query.trim().toLowerCase()
  const matches = options.filter(option => `${choiceLabel(option)} ${option.title ?? ""}`.toLowerCase().includes(wanted))
  const filtered = wanted
    ? [...matches.filter(option => option.searchFirst), ...matches.filter(option => !option.searchFirst)]
    : matches
  const enabled = disabled ? [] : filtered.filter(option => !option.disabled)
  const active = enabled.find(option => option.value === highlight) ?? enabled[0]
  const activeId = active && `${list}-${filtered.indexOf(active)}`

  React.useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" })
  }, [activeId])

  function handleKey(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === "Enter") {
      event.preventDefault()
      if (active) onChoose(active.value)
    }
    if (active && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault()
      const step = event.key === "ArrowDown" ? 1 : -1
      setHighlight(enabled[(enabled.indexOf(active) + step + enabled.length) % enabled.length].value)
    }
  }

  return <>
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
        <button type="button" role="option" tabIndex={-1} title={option.title}
          id={`${list}-${index}`} disabled={disabled || option.disabled} aria-selected={option.value === value}
          data-highlighted={option === active || undefined} onPointerMove={event => {
            if (event.pointerType === "mouse" && !option.disabled) setHighlight(option.value)
          }}
          onMouseDown={event => event.preventDefault()} onClick={() => onChoose(option.value)}>
          <span className="select-label">
            {option.icon && <span className="select-icon" aria-hidden>{option.icon}</span>}
            <span>{option.label}</span>
            {option.badge && <ChoiceBadge {...option.badge} />}
          </span>
          {option.hint && <span className="select-hint">{option.hint}</span>}
          {option.value === value && <Check size={15} aria-hidden />}
        </button>
      </React.Fragment>)}
    </div>
    {!filtered.length && <p role="status">No matches</p>}
  </>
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
  const current = options.find(option => option.value === value)
  const selected = current?.label ?? value
  const selectedLabel = current ? choiceLabel(current) : value
  const triggerLabel = selectedLabel || (options.length ? "" : "No options")

  return <Popover.Root open={open} onOpenChange={setOpen}>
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
        <SearchOptions label={label} options={options} value={value} onChoose={next => {
          setOpen(false)
          if (next !== value) onChange(next)
        }} />
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}
