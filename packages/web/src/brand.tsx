import { PanelLeftClose, PanelLeftOpen } from "lucide-react"
import { Button } from "@/components/ui/button"
import markWhite from "./assets/moyai-mark-white.svg"
import markBlue from "./assets/moyai-mark-blue.svg"
import "./brand.css"

export function MoyaiBrand({ onClick, compact }: { onClick?: () => void; compact?: boolean }) {
  const brand = <>
    <img className="moyai-brand-mark-dark" src={markWhite} width={23} height={23} alt="" />
    <img className="moyai-brand-mark-light" src={markBlue} width={23} height={23} alt="" />
    {!compact && "Commit"}
  </>
  return onClick
    ? <button type="button" className="moyai-brand" aria-label="Commit home" onClick={onClick}>{brand}</button>
    : <span className="moyai-brand">{brand}</span>
}

export function Initials({ name }: { name: string }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => word[0]?.toUpperCase()).join("")
  return <span className="initials" aria-hidden="true">{initials || "?"}</span>
}

export function SidebarToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const label = collapsed ? "Open sidebar" : "Close sidebar"
  return <Button className="sidebar-toggle" variant="ghost" size="icon-sm" aria-label={label} title={label} aria-expanded={!collapsed} onClick={onToggle}>
    {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
  </Button>
}
