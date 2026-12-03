import { useId } from "react"
import { Input } from "@/components/ui/input"

export function SecretValueField({ value, onChange, replacement = false, disabled = false, autoFocus = false }: {
  value: string; onChange: (value: string) => void; replacement?: boolean; disabled?: boolean; autoFocus?: boolean
}) {
  const id = useId()
  return <div className="ns-field"><label htmlFor={id}>{replacement ? "Replacement value" : "Value"}</label>
    <Input id={id} type="password" autoComplete="off" autoFocus={autoFocus} required maxLength={32768}
      value={value} disabled={disabled} onChange={event => onChange(event.target.value)} /></div>
}
