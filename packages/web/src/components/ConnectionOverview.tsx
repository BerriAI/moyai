import React from "react"
import { ChevronRight, Github, Gitlab, Slack } from "lucide-react"
import type { ConnectionProvider } from "../appRoute"
import { OnePasswordLogo } from "./OnePasswordLogo"

export const connectionNames: Record<ConnectionProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  slack: "Slack",
  "microsoft-teams": "Microsoft Teams",
  onepassword: "1Password",
}

export type ConnectionStatus = "connected" | "disconnected" | "loading" | "unavailable"

const statusLabels: Record<ConnectionStatus, string> = {
  connected: "Connected",
  disconnected: "Not connected",
  loading: "Checking connection…",
  unavailable: "Status unavailable",
}

const groups = [
  { title: "Git providers", providers: ["github", "gitlab"] },
  { title: "Communication", providers: ["slack", "microsoft-teams"] },
  { title: "Secrets managers", providers: ["onepassword"] },
] as const

export function ConnectionOverview({ statuses, onePassword, onSelect, TeamsIcon, visible, action = "Configure", nested = false }: {
  statuses: Record<Exclude<ConnectionProvider, "onepassword">, ConnectionStatus>
  onePassword?: { status: ConnectionStatus; vaultCount?: number }
  onSelect: (provider: ConnectionProvider) => void
  TeamsIcon: React.ComponentType<{ size: number }>
  /** Limits the rows to these providers; every provider shows when omitted. */
  visible?: (provider: ConnectionProvider) => boolean
  action?: string
  nested?: boolean
}) {
  const id = React.useId()
  const icons = { github: Github, gitlab: Gitlab, slack: Slack, "microsoft-teams": TeamsIcon, onepassword: OnePasswordLogo }
  const Heading = nested ? "h3" : "h2"
  return groups.filter(({ title }) => title !== "Secrets managers" || onePassword).map(({ title, providers }) => ({
    title, providers: providers.filter(provider => !visible || visible(provider)),
  })).filter(({ providers }) => providers.length > 0).map(({ title, providers }) => <section key={title} className="connection-group" aria-label={title}>
    <Heading className="settings-subheading">{title}</Heading>
    <div className="connection-list">
      {providers.map(provider => {
        const Icon = icons[provider]
        const name = connectionNames[provider]
        const summary = provider === "onepassword" ? onePassword : undefined
        const status = provider === "onepassword" ? summary?.status ?? "loading" : statuses[provider]
        const count = summary?.vaultCount
        return <button key={provider} type="button" className="connection-row" aria-label={`${action} ${name}`} aria-describedby={`${id}-${provider}`}
          onClick={() => onSelect(provider)}>
          <Icon size={21} aria-hidden="true" />
          <span className="connection-copy">
            <strong>{name}</strong>
            <span id={`${id}-${provider}`} className={`management-status${status === "connected" ? " active" : ""}`}>
              {statusLabels[status]}{status === "connected" && count ? ` · ${count} ${count === 1 ? "vault" : "vaults"}` : ""}
            </span>
          </span>
          <span className="connection-action">{action} <ChevronRight size={16} aria-hidden="true" /></span>
        </button>
      })}
    </div>
  </section>)
}
