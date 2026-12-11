import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export function ModelPicker({ models, value, onChange, compact = false }: {
  models: string[]; value: string; onChange: (model: string) => void; compact?: boolean
}) {
  const [query, setQuery] = useState("")
  const content = useRef<HTMLDivElement>(null)
  const search = query.toLowerCase()
  const matches = new Set(models.filter(model => model.toLowerCase().includes(search)))

  useLayoutEffect(() => {
    const list = content.current
    if (!list || list.querySelector('[role="option"]:not([hidden]):focus')) return
    const target = list.querySelector<HTMLElement>('[role="option"]:not([hidden])') ?? list
    target.focus()
  }, [query])

  function filter(event: KeyboardEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
    if (event.key === "Backspace") {
      setQuery(previous => previous.slice(0, -1))
    } else if (event.key.length === 1 && (event.key !== " " || query)) {
      const character = event.key
      setQuery(previous => previous + character)
    } else {
      return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  return <Select value={value} onValueChange={onChange} onOpenChange={open => { if (!open) setQuery("") }}>
    <SelectTrigger aria-label="Model"><SelectValue /></SelectTrigger>
    <SelectContent ref={content} aria-description="Type to filter models. Backspace edits the filter." onKeyDownCapture={filter}>
      {models.map(model => <SelectItem key={model} value={model} hidden={!matches.has(model)} disabled={!matches.has(model)}>
        {compact ? model.replace(/^openai\//, "") : model}
      </SelectItem>)}
      {query && <div role="status" className={matches.size ? "sr-only" : "break-all px-2 py-1.5 text-sm"}>
        {matches.size ? `${matches.size} matching ${matches.size === 1 ? "model" : "models"}` : `No models match “${query}”`}
      </div>}
    </SelectContent>
  </Select>
}
