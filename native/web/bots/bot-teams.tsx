import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { appPath } from "../api"
import { configureBotTeams, disconnectBotTeams, getBotTeams, type BotSummary } from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"
import "./bot-slack.css"

export function BotTeamsPage({ bot, onChanged, onAccessLost }: {
  bot: BotSummary; onChanged: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${bot.id}:teams`, async signal => (await getBotTeams({ path: { bot_id: bot.id }, signal })).data)
  const empty: { app_id: string; client_secret: string; tenant_id?: string } = { app_id: "", client_secret: "" }
  const [draft, setDraft] = useState(empty), [confirming, setConfirming] = useState(false)
  const write = useBotWrite(() => { read.clear(); onAccessLost() })
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const teams = read.data, path = { bot_id: bot.id }
  const changed = () => { setDraft(empty); setConfirming(false); read.refresh(); onChanged() }
  return <div className="bot-slack">
    <p className="bot-slack-intro">Give {bot.name} its own Microsoft Teams app. People message it in a personal chat or @mention it in a group chat or channel. It answers people who are allowed to use it, and tells anyone it does not recognize how to sign in.</p>
    <p className="bot-hint">In Teams, {bot.name} uses the same accounts and saved knowledge as in its web chat. Everyone in a group chat or channel sees its answers there. Review what it can access before connecting.</p>
    <ReadNotice error={read.error} retry={read.refresh} />
    {!teams.setup_available && <p role="status">Teams needs a public HTTPS address for this Moyai installation and, where people do not sign in with LiteLLM Gateway, Microsoft sign-in. Ask your administrator to configure them, then refresh this page.</p>}
    {teams.setup_available && <div className="bot-slack-event-instructions">
      <ol><li>In the Azure portal, create an <strong>Azure Bot</strong> for {bot.name}. Choose <strong>Single Tenant</strong>{teams.tenant_id && <> in tenant <code>{teams.tenant_id}</code></>}.</li>
        <li>Set its messaging endpoint to the address below and turn on the <strong>Microsoft Teams</strong> channel.</li>
        <li>Save its application (client) ID{!teams.tenant_id && ", its directory (tenant) ID"} and a client secret here.</li>
        <li>Download the Teams app and upload it in Teams under <strong>Apps</strong>, <strong>Manage your apps</strong>, <strong>Upload an app</strong>. Add it to a team or chat to @mention it there.</li></ol>
      <label>Messaging endpoint<Input readOnly value={teams.messaging_url || ""} onFocus={e => e.target.select()} /></label>
    </div>}
    {teams.app_id && <div className="bot-slack-events"><div><h2>Connected</h2><p>Application {teams.app_id}{teams.app_tenant_id && ` in tenant ${teams.app_tenant_id}`}</p></div>
      <Button variant="outline" asChild><a href={appPath(`/api/bots/${bot.id}/teams/package`)} download>Download Teams app</a></Button>
      {teams.can_configure && <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogTrigger asChild><Button variant="outline">Disconnect</Button></DialogTrigger>
        <DialogContent className="native-settings-dialog">
          <DialogHeader><DialogTitle>Disconnect Teams</DialogTitle><DialogDescription>{bot.name} stops answering in Teams and its saved client secret is erased.</DialogDescription></DialogHeader>
          <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setConfirming(false)}>Cancel</Button>
            <Button disabled={write.busy} onClick={() => void write.run(() => disconnectBotTeams({ path, body: { revision: teams.revision } }), changed)}>Disconnect</Button></div>
        </DialogContent>
      </Dialog>}
    </div>}
    {!teams.can_configure ? <p className="bot-hint">Only this bot’s creator can connect its Teams application.</p>
      : teams.setup_available && bot.state !== "archived" && <form onSubmit={event => {
        event.preventDefault()
        void write.run(() => configureBotTeams({ path, body: { revision: teams.revision, ...draft } }), changed)
      }}>
        <div className="bot-form-fields">
          <label>Application (client) ID<Input required minLength={36} maxLength={36} autoComplete="off" value={draft.app_id} onChange={e => setDraft({ ...draft, app_id: e.target.value.trim().toLowerCase() })} placeholder="00000000-0000-0000-0000-000000000000" /></label>
          {!teams.tenant_id && <label>Directory (tenant) ID<Input required minLength={36} maxLength={36} autoComplete="off" value={draft.tenant_id ?? ""} onChange={e => setDraft({ ...draft, tenant_id: e.target.value.trim().toLowerCase() })} placeholder="00000000-0000-0000-0000-000000000000" /></label>}
          <label>Client secret<Input required maxLength={400} type="password" autoComplete="new-password" value={draft.client_secret} onChange={e => setDraft({ ...draft, client_secret: e.target.value })} /></label>
        </div>
        <p className="bot-hint">The secret is encrypted and is never displayed again.</p>
        <div className="bot-actions"><Button disabled={write.busy || !draft.app_id || !draft.client_secret || !(teams.tenant_id || draft.tenant_id)}>{write.busy ? "Saving…" : teams.app_id ? "Replace credentials" : "Connect Teams"}</Button></div>
      </form>}
    {write.error && <p role="alert">{write.error}</p>}
  </div>
}
