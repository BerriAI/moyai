import React from "react"
import { BarChart3, Bell, Blocks, Cpu, KeyRound, Plug, Server, Shield, SlidersHorizontal, UserRound, UsersRound, type LucideIcon } from "lucide-react"
import type { BuiltInSettingsSection } from "./appRoute"
import { settingsSection, type SettingsSectionEntry, type SettingsViewer } from "./settingsSection"

/**
 * The built-in sections are drawn by Settings, which holds the state they share. Each registers a component that
 * asks Settings for its page, so they reach the screen the same way a plugin's section does.
 */
export type BuiltInSettingsViews = Record<BuiltInSettingsSection, () => React.ReactNode>
const SettingsViews = React.createContext<BuiltInSettingsViews | null>(null)

/** The open settings section's page. */
export function SettingsSectionView({ id, views }: { id: string; views: BuiltInSettingsViews }) {
  const Section = settingsSection.get(id)?.component
  return <SettingsViews.Provider value={views}>{Section && <Section />}</SettingsViews.Provider>
}

/** The sections `viewer` may open, under their headings, in the order they were added. */
export function settingsGroups(viewer: SettingsViewer): Array<{ label: string; items: SettingsSectionEntry[] }> {
  const groups: Array<{ label: string; items: SettingsSectionEntry[] }> = []
  for (const entry of settingsSection.list()) {
    if (entry.when && !entry.when(viewer)) continue
    const label = entry.group ?? "Workspace"
    const group = groups.find(existing => existing.label === label)
    if (group) group.items.push(entry)
    else groups.push({ label, items: [entry] })
  }
  return groups
}

function builtIn(id: BuiltInSettingsSection, label: string, icon: LucideIcon, group: string, when?: SettingsSectionEntry["when"]) {
  const component = () => React.useContext(SettingsViews)?.[id]() ?? null
  return settingsSection.register({ id, label, icon, group, when, component })
}
const removals = [
  builtIn("profile", "Profile", UserRound, "Personal"),
  builtIn("session-preferences", "Session preferences", SlidersHorizontal, "Personal"),
  builtIn("personal-credentials", "Personal credentials", KeyRound, "Personal"),
  builtIn("notifications", "Notifications", Bell, "Desktop App", viewer => viewer.desktop),
  builtIn("people-and-access", "People & access", UsersRound, "Workspace", viewer => viewer.directory),
  builtIn("usage", "Usage", BarChart3, "Workspace"),
  builtIn("connections", "Connections", Plug, "Workspace"),
  // Surfaces without a grantable permission (organization instructions, session execution,
  // telemetry, PostHog) stay Admin-only, matching the server's fail-closed admin routes.
  builtIn("session-execution", "Session execution", Cpu, "Administration", viewer => viewer.admin),
  builtIn("harnesses", "Harnesses", Blocks, "Administration", viewer => viewer.can("harnesses.manage") || viewer.can("defaults.manage")),
  builtIn("gateway", "AI Gateway", Server, "Administration", viewer => viewer.can("gateway.manage")),
  builtIn("security-privacy", "Security & privacy", Shield, "Administration", viewer => viewer.admin || viewer.can("cloud.manage")),
]
// A hot reload runs this module again, and an id can only be registered once.
import.meta.hot?.dispose(() => removals.forEach(remove => remove()))
