import { useRef, type KeyboardEvent } from "react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export function ModelPicker({ models, value, onChange, compact = false }: {
  models: string[]; value: string; onChange: (model: string) => void; compact?: boolean
}) {
  const typed = useRef({ text: "", at: 0 })

  function jumpToModel(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
    const previous = event.timeStamp - typed.current.at < 1000 ? typed.current.text : ""
    const backspace = event.key === "Backspace" && previous.length > 0
    if (!backspace && (event.key.length !== 1 || (event.key === " " && !previous))) {
      typed.current.text = ""
      return
    }
    event.preventDefault()
    event.stopPropagation()
    const text = backspace ? previous.slice(0, -1) : previous + event.key.toLowerCase()
    typed.current = { text, at: event.timeStamp }
    if (!text) return

    // Repeated letters cycle through matches, like a native select.
    const cycle = [...text].every(letter => letter === text[0])
    const query = cycle ? text[0] : text
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-model]"))
    const start = cycle ? options.findIndex(option => option === document.activeElement) + 1 : 0
    const ordered = [...options.slice(start), ...options.slice(0, start)]
    const match = ordered.find(option => {
      const id = option.dataset.model!
      return id.startsWith(query) || id.slice(id.lastIndexOf("/") + 1).startsWith(query)
    }) ?? ordered.find(option => option.dataset.model!.includes(query))
    if (match) {
      match.focus({ preventScroll: true })
      match.scrollIntoView({ block: "nearest", inline: "nearest" })
    }
  }

  return <Select value={value} onValueChange={onChange} onOpenChange={() => { typed.current.text = "" }}>
    <SelectTrigger aria-label="Model"><SelectValue /></SelectTrigger>
    <SelectContent aria-description="Type part of a model name to jump to it." onKeyDownCapture={jumpToModel}>
      {models.map(model => <SelectItem key={model} value={model} data-model={model.toLowerCase()}>
        {compact ? model.replace(/^openai\//, "") : model}
      </SelectItem>)}
    </SelectContent>
  </Select>
}
