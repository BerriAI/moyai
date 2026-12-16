import React from "react"
import { Dialog } from "radix-ui"
import { AlertCircle, Search, X, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import "./management.css"

export function ManagementDialog({ open, onOpenChange, title, description, children, footer, wide = false }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description?: string;
  children: React.ReactNode; footer?: React.ReactNode; wide?: boolean;
}) {
  const descriptionId = React.useId()
  const returnFocus = React.useRef<HTMLElement | null>(null)
  React.useLayoutEffect(() => {
    if (open) returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }, [open])
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="management-overlay" />
      <Dialog.Content className={`management-dialog ${wide ? "management-dialog-wide" : ""}`}
        aria-describedby={description ? descriptionId : undefined}
        onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus.current?.focus() }}>
        <header className="management-dialog-header">
          <div><Dialog.Title>{title}</Dialog.Title>{description && <Dialog.Description id={descriptionId}>{description}</Dialog.Description>}</div>
          <Dialog.Close asChild><Button variant="ghost" size="icon" aria-label="Close dialog"><X size={18} /></Button></Dialog.Close>
        </header>
        <div className="management-dialog-body">{children}</div>
        {footer && <footer className="management-dialog-footer">{footer}</footer>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

export function PanelHeader({ eyebrow, title, description, children }: {
  eyebrow?: string; title: string; description: string; children?: React.ReactNode;
}) {
  return <header className="management-heading"><div>{eyebrow && <span className="management-eyebrow">{eyebrow}</span>}<h1>{title}</h1><p>{description}</p></div><div className="management-heading-actions">{children}</div></header>
}

export function EmptyState({ icon: Icon, title, description, children }: {
  icon?: LucideIcon; title: string; description: string; children?: React.ReactNode;
}) {
  return <div className="management-empty">{Icon && <span className="management-empty-icon"><Icon size={24} /></span>}<h3>{title}</h3><p>{description}</p>{children}</div>
}

export function ErrorNotice({ children }: { children: React.ReactNode }) {
  return <div className="management-error" role="alert"><AlertCircle size={16} /><div>{children}</div></div>
}

export function SearchField({ value, onChange, placeholder = "Search" }: {
  value: string; onChange: (value: string) => void; placeholder?: string;
}) {
  return <label className="management-search"><Search size={16} aria-hidden="true" /><input type="search" aria-label={placeholder} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} /></label>
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return <label className="management-field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}

export function errorMessage(error: unknown) { return error instanceof Error ? error.message : "Something went wrong. Please try again." }
