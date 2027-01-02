import React from "react"
import { Dialog } from "radix-ui"
import { AlertCircle, Check, ChevronDown, Copy, LoaderCircle, Search, X, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { PageBehind } from "./PageBehind"
import { createQuietWait } from "../quietWait"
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
        <PageBehind />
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
    <div><Heading>{title}</Heading>{description && <p className="management-heading-description">{description}</p>}</div>
    {children && <div className="management-heading-actions">{children}</div>}
  </header>
}

export function EmptyState({ icon: Icon, title, description, children }: {
  icon?: LucideIcon; title: string; description: string; children?: React.ReactNode;
}) {
  return <div className="management-empty">{Icon && <Icon size={23} aria-hidden />}<h3>{title}</h3><p>{description}</p>{children}</div>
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

/** Whether to show that `busy` work is in flight: not for the first 200ms, then for at least 300ms. */
export function useQuietWait(busy: boolean): boolean {
  const [shown, setShown] = React.useState(false)
  const wait = React.useRef<ReturnType<typeof createQuietWait>>(undefined)
  React.useEffect(() => {
    const created = wait.current = createQuietWait(setShown)
    return () => created.stop()
  }, [])
  React.useEffect(() => { wait.current?.set(busy) }, [busy])
  return shown
}

/** Says that what is on screen is being fetched again. It stays out of the way of a fetch that answers fast. */
export function WaitingNote({ busy, children }: { busy: boolean; children: React.ReactNode }) {
  if (!useQuietWait(busy)) return null
  return <span className="management-waiting" role="status"><LoaderCircle size={14} className="spinning" aria-hidden />{children}</span>
}

/** The end of a long list that draws only its first rows: how many are drawn, and a button for the next step. */
export function ShowMore({ shown, total, step, noun, onMore }: {
  shown: number; total: number; step: number; noun: string; onMore: () => void;
}) {
  if (shown >= total) return null
  const count = (value: number) => value.toLocaleString("en-US")
  return <div className="management-more">
    <span className="management-count">Showing {count(shown)} of {count(total)} {noun}</span>
    <Button variant="outline" size="sm" onClick={onMore}>Show {count(Math.min(step, total - shown))} more</Button>
  </div>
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
