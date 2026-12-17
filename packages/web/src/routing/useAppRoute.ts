import React from "react"
import { useLocation, useNavigate } from "react-router"
import { parseRoute, routePath, type AppRoute, type NavTab, type SettingsSection } from "./route"

export interface NavigateOptions {
  replace?: boolean
}

export interface AppNavigation {
  route: AppRoute
  /** Active session on the sessions tab, or the last viewed session kept mounted behind another tab. */
  activeSessionId: string | null
  pathname: string
  search: string
  hash: string
  navigateTo: (route: AppRoute, options?: NavigateOptions) => void
  openSession: (sessionId: string | null, options?: NavigateOptions) => void
  selectTab: (tab: NavTab, options?: NavigateOptions) => void
  openSettings: (section?: SettingsSection, options?: NavigateOptions) => void
}

export function useAppRoute(): AppNavigation {
  const location = useLocation()
  const navigate = useNavigate()
  const route = React.useMemo(() => parseRoute(location.pathname), [location.pathname])

  const [retainedSessionId, setRetainedSessionId] = React.useState<string | null>(
    () => (route.tab === "sessions" ? route.sessionId : null),
  )
  if (route.tab === "sessions" && retainedSessionId !== route.sessionId) {
    setRetainedSessionId(route.sessionId)
  }
  const activeSessionId = route.tab === "sessions" ? route.sessionId : retainedSessionId

  React.useEffect(() => {
    const canonical = routePath(route)
    if (location.pathname !== canonical) {
      navigate({ pathname: canonical, search: location.search, hash: location.hash }, { replace: true })
    }
  }, [location.pathname, location.search, location.hash, route, navigate])

  const navigateTo = React.useCallback((target: AppRoute, options?: NavigateOptions) => {
    const targetPath = routePath(target)
    if (location.pathname === targetPath && !options?.replace) return
    navigate(targetPath, { replace: options?.replace })
  }, [location.pathname, navigate])

  const openSession = React.useCallback((sessionId: string | null, options?: NavigateOptions) => {
    navigateTo({ tab: "sessions", sessionId }, options)
  }, [navigateTo])

  const selectTab = React.useCallback((tab: NavTab, options?: NavigateOptions) => {
    if (tab === "sessions") {
      navigateTo({ tab: "sessions", sessionId: activeSessionId }, options)
    } else if (tab === "settings") {
      navigateTo({ tab: "settings", section: "profile" }, options)
    } else {
      navigateTo({ tab }, options)
    }
  }, [activeSessionId, navigateTo])

  const openSettings = React.useCallback((section: SettingsSection = "profile", options?: NavigateOptions) => {
    navigateTo({ tab: "settings", section }, options)
  }, [navigateTo])

  return {
    route,
    activeSessionId,
    pathname: location.pathname,
    search: location.search,
    hash: location.hash,
    navigateTo,
    openSession,
    selectTab,
    openSettings,
  }
}
