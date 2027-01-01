import React from "react"
import { Dialog, Switch } from "radix-ui"
import { AlertCircle, Check, ChevronDown, Copy, Search, X, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import "./management.css"

export function ManagementDialog({ open, onOpenChange, title, description, icon, titleAction, children, footer, wide = false, onEscapeKeyDown, onOpenAutoFocus, onCloseAutoFocus }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description?: string;
  icon?: React.ReactNode; titleAction?: React.ReactNode;
  children: React.ReactNode; footer?: React.ReactNode; wide?: boolean;
  onEscapeKeyDown?: React.ComponentProps<typeof Dialog.Content>["onEscapeKeyDown"];
  onOpenAutoFocus?: React.ComponentProps<typeof Dialog.Content>["onOpenAutoFocus"];
  onCloseAutoFocus?: React.ComponentProps<typeof Dialog.Content>["onCloseAutoFocus"];
}) {
  const descriptionId = React.useId()
  const returnFocus = React.useRef<HTMLElement | null>(null)
  const close = React.useRef<HTMLButtonElement>(null)
  React.useLayoutEffect(() => {
    if (open) returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }, [open])
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="management-overlay" />
      <Dialog.Content className={`management-dialog ${wide ? "management-dialog-wide" : ""}`}
        aria-describedby={description ? descriptionId : undefined}
        onEscapeKeyDown={onEscapeKeyDown}
        onOpenAutoFocus={event => {
          onOpenAutoFocus?.(event)
          if (!event.defaultPrevented) { event.preventDefault(); close.current?.focus() }
        }}
        onCloseAutoFocus={event => {
          onCloseAutoFocus?.(event)
          if (!event.defaultPrevented) { event.preventDefault(); returnFocus.current?.focus() }
        }}>
        <header className="management-dialog-header">
          <div className="management-dialog-heading">{icon}
            <div><Dialog.Title>{title}</Dialog.Title>{description && <Dialog.Description id={descriptionId}>{description}</Dialog.Description>}</div>
            {titleAction}
          </div>
          <Dialog.Close asChild><Button ref={close} variant="ghost" size="icon" aria-label="Close dialog"><X size={18} /></Button></Dialog.Close>
        </header>
        <div className="management-dialog-body">{children}</div>
        {footer && <footer className="management-dialog-footer">{footer}</footer>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

export function PanelHeader({ title, description, children, as: Heading = "h1" }: {
  title: React.ReactNode; description?: string; children?: React.ReactNode; as?: "h1" | "h2" | "h3";
}) {
  return <header className="management-heading">
    <div><Heading>{title}</Heading>{description && <p>{description}</p>}</div>
    {children && <div className="management-heading-actions">{children}</div>}
  </header>
}

export function EmptyState({ icon: Icon, title, description, children }: {
  icon?: LucideIcon; title: string; description: string; children?: React.ReactNode;
}) {
  return <div className="management-empty">{Icon && <Icon size={23} aria-hidden />}<h3>{title}</h3><p>{description}</p>{children}</div>
}

/** The hairline box that holds a section's rows. The footer is where Save goes. */
export function SettingsGroup({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) {
  return <div className="settings-group">{children}{footer && <footer className="settings-group-footer">{footer}</footer>}</div>
}

/**
 * One setting: label and description on the left, one control on the right. Pass `stacked` when the control needs
 * the full width, or `wide` for a select whose values are long. Give the children as a function to receive the id that ties the control to its label.
 */
export function SettingRow({ label, description, stacked = false, wide = false, children }: {
  label: React.ReactNode; description?: React.ReactNode; stacked?: boolean;
  /** A 320px select, for values as long as a model name. */
  wide?: boolean;
  children?: React.ReactNode | ((ids: { id: string; "aria-describedby"?: string }) => React.ReactNode);
}) {
  const id = React.useId()
  const hint = description ? `${id}-hint` : undefined
  const labelled = typeof children === "function"
  return <div className={stacked ? "setting-row setting-row-stacked" : wide ? "setting-row setting-row-wide" : "setting-row"}>
    <div className="setting-row-copy">
      {labelled ? <label htmlFor={id}>{label}</label> : <span className="setting-row-label">{label}</span>}
      {description && <p id={hint}>{description}</p>}
    </div>
    {children !== undefined && <div className="setting-row-control">{labelled ? children({ id, "aria-describedby": hint }) : children}</div>}
  </div>
}

export function SettingSwitch(props: React.ComponentProps<typeof Switch.Root>) {
  return <Switch.Root className="settings-switch" {...props}><Switch.Thumb /></Switch.Root>
}

/** The one Save button: filled when there is something to save, quiet when there is not. */
export function SaveButton({ dirty = true, busy = false, disabled = false }: { dirty?: boolean; busy?: boolean; disabled?: boolean }) {
  return <Button type="submit" variant={dirty ? "default" : "secondary"} disabled={busy || disabled}>{busy ? "Saving…" : "Save"}</Button>
}

/** An empty list inside a form: one muted sentence and, if there is one, the action. */
export function SettingsEmpty({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return <div className="settings-empty"><p>{children}</p>{action}</div>
}

export function ErrorNotice({ children }: { children: React.ReactNode }) {
  return <div className="management-error" role="alert"><AlertCircle size={16} /><div>{children}</div></div>
}

export function SearchField({ value, onChange, placeholder = "Search" }: {
  value: string; onChange: (value: string) => void; placeholder?: string;
}) {
  return <label className="management-search"><Search size={16} aria-hidden="true" /><input type="search" autoComplete="off" aria-label={placeholder} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} /></label>
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return <label className="management-field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}

export function Select(props: React.ComponentProps<"select">) {
  return <span className="management-select">
    <select className="management-input" {...props} />
    <ChevronDown size={16} aria-hidden="true" />
  </span>
}

export function errorMessage(error: unknown) { return error instanceof Error ? error.message : "Something went wrong. Please try again." }

export function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = React.useState<T>()
  const [error, setError] = React.useState("")
  const refresh = React.useCallback(async () => {
    try { setData(await load()); setError("") } catch (err) { setError(errorMessage(err)) }
  }, [load])
  React.useEffect(() => { void refresh() }, [refresh])
  return { data, setData, error, refresh }
}

export function CopyValue({ value, label, multiline = false }: { value: string; label: string; multiline?: boolean }) {
  const [copied, setCopied] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    setCopied(false)
    setError("")
  }, [value])
  React.useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])
  return (
    <div className="integration-copy-field">
      <div className="integration-copy-label"><span>{label}</span>
        <Button type="button" variant="ghost" size="sm" aria-label={`Copy ${label.toLowerCase()}`} onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            setCopied(true)
            setError("")
          } catch {
            setError("Could not copy. Select the text below to copy it manually.")
          }
        }}>{copied ? <Check size={13} /> : <Copy size={13} />}{copied ? "Copied" : "Copy"}</Button>
      </div>
      {multiline ? <pre tabIndex={0}>{value}</pre> : <input aria-label={label} readOnly value={value} onFocus={(event) => event.currentTarget.select()} />}
      <span className={error ? "management-muted" : "sr-only"} role="status">{error || (copied ? `${label} copied.` : "")}</span>
    </div>
  )
}
