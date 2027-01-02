import React from "react"

/**
 * The people the open Slack thread has already named. Until its first page
 * arrives, a mention waits for it instead of asking for its own name.
 */
export const SlackNames = React.createContext<{ users?: Record<string, string>; pending: boolean }>({ pending: false })
