import React from "react"
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query"

// Query and mutation state reaches React before the next event is handled, as React state does. The library's
// default is a timer, which lets a second click queued behind the first still find the button enabled.
notifyManager.setScheduler(queueMicrotask)

/**
 * Cached server data for the signed-in account. It lives inside the signed-in app, so the sign-in
 * screen unmounts it and the next account starts with an empty cache.
 * Retries and focus refetches stay off by default, and a request fails at once when the browser is
 * offline instead of waiting for the connection: views show errors inline with their own retry button.
 * A view that needs polling asks for it on its query.
 * A query hands its abort signal to the request. Leaving a view then cancels the read it started, so the next
 * visit starts its own read and an abandoned response never lands.
 */
export function AccountQueries({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(() => new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, networkMode: "always" },
      mutations: { networkMode: "always" },
    },
  }))
  React.useEffect(() => {
    // Linking or reconnecting Slack changes which channels and people this reader can see by name.
    const refresh = () => {
      void client.invalidateQueries({ queryKey: ["slack-channel"] })
      void client.invalidateQueries({ queryKey: ["slack-user"] })
      void client.invalidateQueries({ queryKey: ["slack-avatar"] })
    }
    // One read answers everything that shows the bot list, however many places are showing it.
    const refreshBots = () => void client.invalidateQueries({ queryKey: ["bots"] })
    window.addEventListener("moyai-slack-changed", refresh)
    window.addEventListener("moyai:bots-updated", refreshBots)
    return () => {
      window.removeEventListener("moyai-slack-changed", refresh)
      window.removeEventListener("moyai:bots-updated", refreshBots)
    }
  }, [client])
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}
