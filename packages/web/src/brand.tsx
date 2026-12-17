import { PanelLeftClose, PanelLeftOpen } from "lucide-react"
import { Button } from "@/components/ui/button"
import markWhite from "./assets/commit-mark-white.svg"
import markBlue from "./assets/commit-mark-blue.svg"
import liteLLMWhite from "./assets/litellm-logo-white.png"
import liteLLMBlue from "./assets/litellm-logo-blue.png"
import "./brand.css"

export function CommitBrand({ onClick, compact }: { onClick?: () => void; compact?: boolean }) {
  const brand = <>
    <img className="commit-brand-mark-dark" src={markWhite} width={23} height={23} alt="" />
    <img className="commit-brand-mark-light" src={markBlue} width={23} height={23} alt="" />
    {!compact && <span className="commit-brand-wordmark">
      <span className="commit-brand-prefix">LiteLLM</span> Commit
    </span>}
  </>
  return onClick
    ? <button type="button" className="commit-brand" aria-label="LiteLLM Commit home" onClick={onClick}>{brand}</button>
    : <span className="commit-brand">{brand}</span>
}

export function ByLiteLLM({ pill }: { pill?: boolean }) {
  return <span className={pill ? "by-litellm by-litellm-pill" : "by-litellm"}>
    <span>by</span>
    <img className="commit-brand-mark-dark" src={liteLLMWhite} alt="LiteLLM" />
    <img className="commit-brand-mark-light" src={liteLLMBlue} alt="LiteLLM" />
  </span>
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
