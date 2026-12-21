import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

/**
 * Cached server data for the signed-in account. It lives inside the signed-in app, so the sign-in
 * screen unmounts it and the next account starts with an empty cache.
 * Retries and focus refetches stay off by default, and a request fails at once when the browser is
 * offline instead of waiting for the connection: views show errors inline with their own retry button.
 * A view that needs polling asks for it on its query.
 */
export function AccountQueries({ accountId, children }: { accountId?: string; children: React.ReactNode }) {
  const client = React.useMemo(() => new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, networkMode: "always" },
      mutations: { networkMode: "always" },
    },
  }), [accountId])
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}
