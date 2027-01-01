import type { Bot } from "@moyai/shared"
import { Field, Select } from "./ManagementUI"

export function BotGitHubIdentity({ bot, busy, update }: {
  bot: Bot
  busy: boolean
  update: (change: { githubIdentity: Bot["githubIdentity"] }) => Promise<boolean>
}) {
  const value = bot.githubIdentity ?? "owner"
  return <section className="bot-sharing" aria-label="GitHub identity">
    <Field label="GitHub for automations">
      <Select value={value} disabled={busy}
        onChange={event => { if (event.target.value !== value) void update({ githubIdentity: event.target.value as Bot["githubIdentity"] }) }}>
        <option value="owner">Your GitHub account</option>
        <option value="app">Moyai GitHub App</option>
      </Select>
    </Field>
    <p className="management-muted">{value === "app"
      ? "Automations use GitHub as the Moyai GitHub App, only on repositories you can see. Changes also need your own write access. They can’t clone private repositories or open pull requests. For a schedule that does, choose your GitHub account."
      : "Schedules use your GitHub account, so they can open pull requests as you. Runs started by a webhook or GitHub event get no GitHub access, because other people can write that text."}</p>
  </section>
}
