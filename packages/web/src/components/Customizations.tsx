import { Bot, BookOpen, FileText, Server, type LucideIcon } from "lucide-react"
import type { ReactNode } from "react"
import { Link } from "react-router"
import { appRouteUrl, type CustomizationRoute } from "../appRoute"
import { EmptyState, PanelHeader } from "./ManagementUI"
import { SidebarPane } from "./Sidebar"
import "./customizations.css"

const sections = [
  [{ tab: "customizations", section: "knowledge", q: "" }, "Knowledge", FileText],
  [{ tab: "customizations", section: "skills", skillName: null, q: "" }, "Skills", BookOpen],
  [{ tab: "customizations", section: "mcp", q: "" }, "MCPs", Server],
  [{ tab: "customizations", section: "agents", q: "" }, "Agents", Bot],
] as const satisfies ReadonlyArray<readonly [CustomizationRoute, string, LucideIcon]>

export function Customizations({ section, hasAccount, skillsEnabled, children }: {
  section: CustomizationRoute["section"]; hasAccount: boolean; skillsEnabled?: boolean; children: ReactNode
}) {
  return <div className="customizations-layout">
    <SidebarPane title="Customizations" className="customizations-nav" header={<h2>Customizations</h2>}>
      {sections.map(([route, label, Icon]) =>
        (skillsEnabled || route.section !== "skills" || section === "skills") &&
          <Link className="sidebar-link" key={route.section} to={appRouteUrl(route)}
            aria-current={section === route.section ? "page" : undefined}>
            <Icon size={16} />{label}
          </Link>)}
    </SidebarPane>
    {section === "knowledge" && !hasAccount
      ? <div className="management-panel"><div className="panel-content">
          <PanelHeader title="Knowledge" />
          <EmptyState title="Knowledge unavailable" description="Knowledge requires an account." />
        </div></div>
      : children}
  </div>
}
