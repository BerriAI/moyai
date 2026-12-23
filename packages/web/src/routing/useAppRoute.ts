import React from "react"
import { useLocation, useNavigate } from "react-router"
import { appRouteUrl, readAppRoute, type AppRoute, type WorkspaceApps } from "../appRoute"

const emptyGitLabReturn = { result: null, error: null }

export interface NavigateOptions {
  replace?: boolean
}

export interface AppNavigation {
  route: AppRoute
  pathname: string
  search: string
  hash: string
  githubReturn: { result: string | null; error: string | null }
  setGitHubReturn: React.Dispatch<React.SetStateAction<{ result: string | null; error: string | null }>>
  gitLabReturn: { result: string | null; error: string | null }
  slackError: string | null
  clearSlackError: () => void
  navigate: (next: AppRoute, options?: NavigateOptions) => void
}

export function useAppRoute(workspaceApps: WorkspaceApps): AppNavigation {
  const routerLocation = useLocation()
  const routerNavigate = useNavigate()
  const parsed = React.useMemo(
    () => readAppRoute(routerLocation, workspaceApps),
    [workspaceApps, routerLocation],
  )
  const routeRef = React.useRef(parsed.route)
  routeRef.current = parsed.route
  const locationRef = React.useRef(routerLocation)
  locationRef.current = routerLocation

  const [githubReturn, setGitHubReturn] = React.useState(parsed.github)
  const [gitLabReturn, setGitLabReturn] = React.useState(parsed.gitlab)
  const [slackError, setSlackError] = React.useState(parsed.slackError)

  React.useEffect(() => {
    if (parsed.github.result !== null || parsed.github.error !== null) {
      setGitHubReturn(parsed.github)
    }
    if (parsed.gitlab.result !== null || parsed.gitlab.error !== null) {
      setGitLabReturn(parsed.gitlab)
    } else if (parsed.route.tab !== "settings" || parsed.route.section !== "connections" || parsed.route.provider !== "gitlab" || parsed.route.workspace) {
      setGitLabReturn(emptyGitLabReturn)
    }
    if (parsed.slackError !== null) {
      setSlackError(parsed.slackError)
    }
    const canonical = appRouteUrl(parsed.route, routerLocation, parsed.consumed)
    const current = routerLocation.pathname + routerLocation.search + routerLocation.hash
    if (canonical !== current) {
      routerNavigate(canonical, { replace: true })
    }
  }, [parsed, routerLocation, routerNavigate])

  const clearSlackError = React.useCallback(() => {
    const current = routeRef.current
    if (current.tab === "settings" && current.section === "connections" && current.provider === "slack" && current.workspace) {
      const next = appRouteUrl(current, locationRef.current, ["slack_error"])
      const cur = locationRef.current.pathname + locationRef.current.search + locationRef.current.hash
      if (next !== cur) routerNavigate(next, { replace: true })
    }
    setSlackError(null)
  }, [routerNavigate])

  const navigate = React.useCallback((next: AppRoute, options?: NavigateOptions) => {
    const url = appRouteUrl(next)
    const cur = locationRef.current.pathname + locationRef.current.search + locationRef.current.hash
    if (url !== cur) {
      routerNavigate(url, { replace: options?.replace })
    }
  }, [routerNavigate])

  return {
    route: parsed.route,
    pathname: routerLocation.pathname,
    search: routerLocation.search,
    hash: routerLocation.hash,
    githubReturn,
    setGitHubReturn,
    gitLabReturn,
    slackError,
    clearSlackError,
    navigate,
  }
}
