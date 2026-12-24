import type { Bot } from "@moyai/shared"
import { Field, Select } from "./ManagementUI"

export function BotGitHubIdentity({ bot, busy, update }: {
  bot: Bot
  busy: boolean
  update: (change: { githubIdentity: Bot["githubIdentity"] }) => Promise<boolean>
}) {
  const value = bot.githubIdentity ?? "owner"
  return <section className="bot-sharing" aria-label="GitHub identity">
    <Field label="GitHub identity for triggers">
      <Select value={value} disabled={busy}
        onChange={event => { if (event.target.value !== value) void update({ githubIdentity: event.target.value as Bot["githubIdentity"] }) }}>
        <option value="owner">Your GitHub account</option>
        <option value="app">Moyai GitHub App</option>
      </Select>
    </Field>
    <p className="management-muted">{value === "app"
      ? "Triggered runs use GitHub tools as the Moyai GitHub App, only on repositories you can see. Changes also need your own write access."
      : "Triggered runs have no GitHub access. Choose the Moyai GitHub App to let them review, comment on or label pull requests."}</p>
  </section>
}
