import type { ComponentProps } from "react"
import mark from "./assets/moyai-mark.png"
import "./brand.css"

export function MoyaiBrand({ onClick, compact, ...props }: ComponentProps<"button"> & { compact?: boolean }) {
  const brand = <>
    <img src={mark} width={23} height={23} alt="" />
    {!compact && "Moyai"}
  </>
  return onClick
    ? <button type="button" className="moyai-brand" aria-label="Moyai home" {...props} onClick={onClick}>{brand}</button>
    : <span className="moyai-brand">{brand}</span>
}

export function Initials({ name }: { name: string }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => word[0]?.toUpperCase()).join("")
  return <span className="initials" aria-hidden="true">{initials || "?"}</span>
}

// Phone width only, where the logo is the menu button for the navigation drawer.
export function SidebarLogo({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  return <MoyaiBrand aria-label={`Moyai: ${expanded ? "Collapse" : "Expand"} sidebar`} aria-expanded={expanded} onClick={onToggle} />
}
