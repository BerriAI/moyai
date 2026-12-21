import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

/**
 * Cached server data for the signed-in account. It lives inside the signed-in app, so the sign-in
 * screen unmounts it and the next account starts with an empty cache.
 * Retries and focus refetches stay off by default, since views show errors inline with their own
 * retry button; a view that needs polling asks for it on its query.
 */
export function AccountQueries({ accountId, children }: { accountId?: string; children: React.ReactNode }) {
  const client = React.useMemo(() => new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  }), [accountId])
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}
