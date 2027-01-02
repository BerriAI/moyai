import React from "react"
import { Bell, Bot, CalendarClock, Columns3, FileText, House, Settings, SlidersHorizontal } from "lucide-react"
import { routeTabId, type AppRoute, type NavTab } from "./appRoute"
import { navTab, type NavTabEntry } from "./navTab"

/**
 * The built-in pages are drawn by the app shell, which holds the state they share. Each registers a component that
 * asks the shell for its page, so they reach the screen the same way a plugin's page does.
 */
export type BuiltInTabViews = { [T in NavTab]: (route: Extract<AppRoute, { tab: T }>) => React.ReactNode }
const TabViews = React.createContext<{ route: AppRoute; views: BuiltInTabViews } | null>(null)

function builtInTab<T extends NavTab>(tab: T): React.ComponentType {
  return function BuiltInTab() {
    const shell = React.useContext(TabViews)
    return shell?.route.tab === tab ? shell.views[tab](shell.route as Extract<AppRoute, { tab: T }>) : null
  }
}

/** The open tab's page. */
export function NavTabView({ route, views }: { route: AppRoute; views: BuiltInTabViews }) {
  const id = routeTabId(route)
  const Tab = navTab.get(id)?.component
  // Keyed by tab, so two tabs that share a component do not share its state.
  return <TabViews.Provider value={{ route, views }}>{Tab && <Tab key={id} />}</TabViews.Provider>
}

/** The tabs the desktop rail lists in `place`. */
export function railTabs(place: "main" | "footer"): NavTabEntry[] {
  return navTab.list().filter(entry => (entry.rail ?? "main") === place)
}

/** The tabs the phone menu lists. */
export function mobileTabs(): NavTabEntry[] {
  return navTab.list().filter(entry => entry.mobile ?? true)
}

// Home and Settings have their own buttons in the sidebar, and artifacts open from a session.
const builtIn: NavTabEntry[] = [
  { id: "sessions", label: "Sessions", icon: House, component: builtInTab("sessions"), rail: false, mobile: false },
  { id: "bots", label: "Bots", icon: Bot, component: builtInTab("bots") },
  { id: "automations", label: "Automations", icon: CalendarClock, component: builtInTab("automations") },
  { id: "notifications", label: "Notifications", icon: Bell, component: builtInTab("notifications") },
  { id: "board", label: "Board", icon: Columns3, component: builtInTab("board"), rail: false },
  { id: "artifacts", label: "Artifacts", icon: FileText, component: builtInTab("artifacts"), rail: false, mobile: false },
  { id: "customizations", label: "Customizations", icon: SlidersHorizontal, component: builtInTab("customizations"), rail: "footer" },
  { id: "settings", label: "Settings", icon: Settings, component: builtInTab("settings"), rail: false, mobile: false },
]
const removals = builtIn.map(navTab.register)
// A hot reload runs this module again, and an id can only be registered once.
import.meta.hot?.dispose(() => removals.forEach(remove => remove()))
