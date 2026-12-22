import React from "react"
import { Dialog } from "radix-ui"
import { AlertCircle, Check, ChevronDown, Copy, Search, X, type LucideIcon } from "lucide-react"
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import "./management.css"

export function ManagementDialog({ open, onOpenChange, title, description, icon, titleAction, children, footer, wide = false, onEscapeKeyDown, onOpenAutoFocus }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description?: string;
  icon?: React.ReactNode; titleAction?: React.ReactNode;
  children: React.ReactNode; footer?: React.ReactNode; wide?: boolean;
  onEscapeKeyDown?: React.ComponentProps<typeof Dialog.Content>["onEscapeKeyDown"];
  onOpenAutoFocus?: React.ComponentProps<typeof Dialog.Content>["onOpenAutoFocus"];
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
        onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus.current?.focus() }}>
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

export function PanelHeader({ title, description, children }: {
  title: string; description?: string; children?: React.ReactNode;
}) {
  return <header className="management-heading">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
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

/**
 * Server data for a view, read through the account's query cache. A revisit shows the last result at once and
 * refreshes it in the background. Pass `keep: false` where the data seeds a form: the result is then dropped
 * when the view closes, so a form never starts from an older answer.
 * Reading the abort signal ties a read to the visit that started it: leaving the view drops that read.
 */
export function useLoad<T>(queryKey: QueryKey, load: (signal: AbortSignal) => Promise<T>, { keep = true, enabled = true } = {}) {
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey, queryFn: ({ signal }) => load(signal), enabled, ...(keep ? {} : { gcTime: 0 }) })
  const key = React.useRef(queryKey)
  key.current = queryKey
  // A write shows its own response. A read still in flight started before the write, so it is replaced.
  const setData = React.useCallback((next: T | ((current: T | undefined) => T | undefined)) => {
    const filter = { queryKey: key.current, exact: true }
    queryClient.setQueryData<T>(key.current, next)
    if (queryClient.isFetching(filter)) void queryClient.invalidateQueries(filter)
  }, [queryClient])
  // An error from an earlier visit is not shown while this visit's read is still running.
  const error = query.error && !query.isFetching ? errorMessage(query.error) : ""
  const { refetch } = query
  const refresh = React.useCallback(async () => { await refetch() }, [refetch])
  return { data: query.data, setData, error, refresh, loading: query.isPending, refreshing: query.isFetching }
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
