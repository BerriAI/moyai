/** Every web app page that usage telemetry counts. These fixed names are the only thing the browser can report. */
export const PAGES = ["home", "session", "board", "bots", "automations", "notifications", "artifacts", "knowledge", "skills", "mcp", "agents", "settings"] as const
export type Page = typeof PAGES[number]
