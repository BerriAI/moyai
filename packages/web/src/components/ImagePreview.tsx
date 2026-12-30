import React from "react"
import { createPortal } from "react-dom"
import { ArrowUpRight, Download, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import "./attachment.css"

/** A chat thumbnail that opens the full image in a dialog, so reading it does not leave the session. */
export function ImagePreview({ src, name, children }: { src: string; name: string; children: React.ReactNode }) {
  const [open, setOpen] = React.useState(false)
  return <>
    <button type="button" className="image-preview-trigger" aria-haspopup="dialog"
      aria-label={`View ${name} full size`} title="View full size" onClick={() => setOpen(true)}>{children}</button>
    {open && createPortal(
      <dialog className="image-preview" aria-label={`Preview of ${name}`}
        ref={node => {
          if (!node || node.open) return
          node.showModal()
          node.querySelector<HTMLElement>("[data-close]")?.focus()
        }}
        onClose={() => setOpen(false)}
        onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close() }}>
        <div className="image-preview-bar">
          <span>{name}</span>
          <Button variant="ghost" size="icon" asChild>
            <a href={src} target="_blank" rel="noreferrer" aria-label="Open in new tab" title="Open in new tab"><ArrowUpRight /></a>
          </Button>
          <Button variant="ghost" size="icon" asChild>
            <a href={src} download={name} aria-label={`Download ${name}`} title="Download"><Download /></a>
          </Button>
          <Button variant="ghost" size="icon" aria-label="Close preview" title="Close" data-close
            onClick={event => event.currentTarget.closest("dialog")?.close()}><X /></Button>
        </div>
        <img src={src} alt={name} />
      </dialog>, document.body)}
  </>
}
