import type { ComponentProps } from "react"
import { Tooltip } from "radix-ui"
import mark from "./assets/moyai-mark-184.png?inline"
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

export function SidebarLogo({ expanded, onToggle, compact }: { expanded: boolean; onToggle: () => void; compact?: boolean }) {
  const label = expanded ? "Collapse sidebar" : "Expand sidebar"
  const logo = <MoyaiBrand compact={compact} aria-label={compact ? label : `Moyai: ${label}`} aria-expanded={expanded} onClick={onToggle} />
  if (!compact) return logo
  return <Tooltip.Root>
    <Tooltip.Trigger asChild>{logo}</Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content className="rail-tooltip" side="right" sideOffset={8}>{label}</Tooltip.Content></Tooltip.Portal>
  </Tooltip.Root>
}
