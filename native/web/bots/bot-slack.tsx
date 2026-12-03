import { useEffect, useId, useState, type ReactNode } from "react"
import { Check, ExternalLink, LockKeyhole } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  authorizeBotSlack, configureBotSlack, disconnectBotSlack, getBotSlack, getBotSlackSetup,
  listBotSlackChannels, selectBotSlackChannels, selectBotSlackPolicy,
  type BotSlackConfigureWritable, type BotSlackPolicySelection, type BotSlackSetup, type BotSlackView, type BotSummary,
} from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"
import "./bot-slack.css"

const callbackMessages: Record<string, string> = {
  connected: "Slack connected. Enable event subscriptions and select channels to finish setup.",
  cancelled: "Slack authorization was cancelled. You can try again.",
  expired: "This authorization expired or your access changed. Start again from this bot’s Slack settings.",
  invalid_installation: "Slack returned a different app, workspace, or incomplete permissions. Review the app and try again.",
  failed: "Slack authorization could not be completed. Review the app’s credentials and try again.",
}

export function BotSlackCallbackNotice() {
  const [status] = useState(() => new URL(location.href).searchParams.get("bot_slack"))
  useEffect(() => {
    const url = new URL(location.href)
    if (status && url.searchParams.get("bot_slack") === status) {
      url.searchParams.delete("bot_slack")
      history.replaceState(null, "", url)
    }
  }, [status])
  return status && callbackMessages[status] ? <p role="status">{callbackMessages[status]}</p> : null
}

function SetupStep({ number, title, detail, complete, children }: {
  number: number; title: string; detail: string; complete: boolean; children?: ReactNode
}) {
  return <li className="bot-slack-step">
    <span className="bot-slack-step-number" aria-label={complete ? `Step ${number} complete` : `Step ${number}`}>
      {complete ? <Check aria-hidden="true" size={16} /> : number}
    </span>
    <div><h2>{title}</h2><p>{detail}</p></div>
    {children && <div className="bot-slack-step-action">{children}</div>}
  </li>
}

export function BotSlackPage({ bot, onChanged, onAccessLost }: {
  bot: BotSummary; onChanged: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${bot.id}:slack`, async signal => (await getBotSlack({ path: { bot_id: bot.id }, signal })).data)
  const [dialog, setDialog] = useState<"app" | "events" | "channels" | "disconnect" | "policy" | null>(null)
  const accessLost = () => { read.clear(); setDialog(null); onAccessLost() }
  const write = useBotWrite(accessLost)
  const changed = () => { setDialog(null); read.refresh(); onChanged() }
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const slack = read.data, active = bot.state !== "archived"
  const canAuthorize = active && slack.can_authorize && slack.setup_available
  const canConfigure = active && slack.can_configure
  const unaccepted = slack.channel_acceptance_required && slack.selected_channels.some(channel => !slack.accepted_channels.includes(channel))
  return <div className="bot-slack">
    <p className="bot-slack-intro">Give {bot.name} its own Slack identity for direct messages and channel mentions.</p>
    {bot.conversation_scope === "bot" && <p className="bot-hint">Web chat, Slack and scheduled work share this bot’s conversation and working files. People allowed to use it can ask about that shared context. Replies stay in the Slack thread that started the task.</p>}
    <p className="bot-hint">People allowed to message this bot can ask about its saved knowledge. Review its Memory before enabling Slack access.</p>
    <BotSlackCallbackNotice />
    <ReadNotice error={read.error} retry={read.refresh} />
    {!slack.setup_available && <p role="status">Slack setup needs a public HTTPS address for this Moyai installation. Ask your administrator to configure it, then refresh this page.</p>}
    <ol className="bot-slack-steps" aria-label="Slack setup">
      <Dialog open={dialog === "app" && canAuthorize && !slack.connected} onOpenChange={open => { if (!open) setDialog(null) }}>
        <SetupStep number={1} title="Create the app" complete={slack.configured}
          detail={slack.configured ? `App ${slack.app_id}` : "Create a separate Slack app for this bot and save its credentials."}>
          {slack.can_authorize
            ? <DialogTrigger asChild><Button variant="outline" disabled={!canAuthorize || slack.connected} onClick={() => setDialog("app")}>{slack.configured ? "Edit app" : "Set up app"}</Button></DialogTrigger>
            : <span>Creator action</span>}
        </SetupStep>
        <DialogContent className="native-settings-dialog">
          <DialogHeader><DialogTitle>Set up Slack app</DialogTitle><DialogDescription>Create an app for {bot.name}, then copy its credentials from Slack’s Basic Information page.</DialogDescription></DialogHeader>
          {dialog === "app" && canAuthorize && !slack.connected && <SlackAppForm slack={slack} onSaved={changed} onClose={() => setDialog(null)} onAccessLost={accessLost} />}
        </DialogContent>
      </Dialog>
      <Dialog open={dialog === "disconnect" && canConfigure && slack.connected} onOpenChange={open => { if (!open) setDialog(null) }}>
        <SetupStep number={2} title="Add to Slack" complete={slack.connected}
          detail={slack.connected ? `Installed in ${slack.team_name || slack.team_id}` : "Authorize the app in your Slack workspace."}>
          {slack.connected
            ? <DialogTrigger asChild><Button variant="ghost" disabled={!canConfigure} onClick={() => setDialog("disconnect")}>Disconnect</Button></DialogTrigger>
            : slack.can_authorize
              ? <Button disabled={!canAuthorize || !slack.configured || write.busy} onClick={() => {
                void write.run(() => authorizeBotSlack({ path: { bot_id: bot.id }, body: { revision: slack.revision } }),
                  ({ data }) => location.assign(data.url))
              }}>{write.busy ? "Opening Slack…" : "Add to Slack"}<ExternalLink /></Button>
              : <span>Creator action</span>}
        </SetupStep>
        <DialogContent className="native-settings-dialog">
          <DialogHeader><DialogTitle>Disconnect Slack?</DialogTitle><DialogDescription>Moyai will stop using this bot’s Slack installation and remove its saved tokens. The app stays installed in Slack; remove it there if needed.</DialogDescription></DialogHeader>
          {write.error && <p role="alert">{write.error}</p>}
          <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setDialog(null)}>Cancel</Button>
            <Button disabled={write.busy} onClick={() => void write.run(() => disconnectBotSlack({
              path: { bot_id: bot.id }, body: { revision: slack.revision },
            }), changed)}>{write.busy ? "Disconnecting…" : "Disconnect Slack"}</Button></div>
        </DialogContent>
      </Dialog>
      <Dialog open={dialog === "channels" && canConfigure && slack.connected} onOpenChange={open => { if (!open) setDialog(null) }}>
        <SetupStep number={3} title="Select channels" complete={slack.connected && slack.selected_channels.length > 0 && !unaccepted}
          detail={unaccepted ? "Channel access needs review. Accept shared context for channel readers to enable these destinations." : slack.selected_channels.length ? `${slack.selected_channels.length} selected. Private channels require an invitation.` : "Choose where people can mention this bot."}>
          <DialogTrigger asChild><Button variant="outline" disabled={!canConfigure || !slack.connected} onClick={() => setDialog("channels")}>Select channels</Button></DialogTrigger>
        </SetupStep>
        <DialogContent className="native-settings-dialog">
          <DialogHeader><DialogTitle>Select Slack channels</DialogTitle><DialogDescription>Saving joins selected public channels. Invite the bot to a private channel in Slack before selecting it. Deselecting a channel stops new work there; it does not remove the bot from Slack.</DialogDescription></DialogHeader>
          {dialog === "channels" && canConfigure && slack.connected && <SlackChannelForm slack={slack} onSaved={changed} onClose={() => setDialog(null)} onAccessLost={accessLost} />}
        </DialogContent>
      </Dialog>
      <SetupStep number={4} title="Share access" complete={bot.shared || slack.sender_policy === "organization_members"}
        detail={slack.sender_policy === "organization_members"
          ? "Verified organization members can message this bot in Slack. Web access is shared separately."
          : "Only linked people with Can use permission can message this bot."}>
        {bot.permissions.can_share
          ? <Button variant="outline" asChild><a href={`#bots/${bot.id}/sharing`}>Review access</a></Button>
          : <span>Sharing permission required</span>}
      </SetupStep>
    </ol>
    {write.error && <p role="alert">{write.error}</p>}
    {slack.configured && slack.can_authorize &&
    <Dialog open={dialog === "events" && canAuthorize} onOpenChange={open => { if (!open) setDialog(null) }}>
    <div className="bot-slack-events">
      <div><h2>Event subscriptions</h2><p>Enable Slack events after saving the app’s signing secret so Moyai can verify Slack’s request.</p></div>
      <DialogTrigger asChild><Button variant="outline" disabled={!canAuthorize} onClick={() => setDialog("events")}>View event setup</Button></DialogTrigger>
    </div>
      <DialogContent className="native-settings-dialog">
        <DialogHeader><DialogTitle>Enable Slack events</DialogTitle><DialogDescription>Complete this in your app’s Event Subscriptions settings on Slack.</DialogDescription></DialogHeader>
        {dialog === "events" && canAuthorize && <SlackEventSetup botId={bot.id} />}
      </DialogContent>
    </Dialog>}
    <h2>Permissions</h2>
    <Dialog open={dialog === "policy" && canConfigure} onOpenChange={open => { if (!open) setDialog(null) }}>
      <div className="bot-slack-policy"><div><h3>Who can message</h3>
        <p>{slack.sender_policy === "organization_members"
          ? "Everyone with a verified organization sign-in linked to Slack. Web history and settings keep their existing permissions."
          : "People must link their Slack identity to their Moyai sign-in and have permission to use this bot."}</p>
        {slack.sender_policy === "organization_members" && !slack.organization_policy_available &&
          <p role="status">Organization Slack access is disabled. Ask your administrator to enable direct messages and identity linking, or choose People with access.</p>}
      </div><strong>{slack.sender_policy === "organization_members" ? "Organization members" : "People with access"}</strong>
        <DialogTrigger asChild><Button variant="outline" disabled={!canConfigure} onClick={() => setDialog("policy")}>Change message access</Button></DialogTrigger>
      </div>
      <DialogContent className="native-settings-dialog">
        <DialogHeader><DialogTitle>Who can message this bot</DialogTitle><DialogDescription>Choose who can interact through direct messages and selected Slack channels.</DialogDescription></DialogHeader>
        {dialog === "policy" && canConfigure && <SlackPolicyForm slack={slack} onSaved={changed} onClose={() => setDialog(null)} onAccessLost={accessLost} />}
      </DialogContent>
    </Dialog>
    <p className="bot-hint">Each bot uses its own Slack app. Setup uses Slack’s standard app and authorization flow.</p>
  </div>
}

function SlackPolicyForm({ slack, onSaved, onClose, onAccessLost }: {
  slack: BotSlackView; onSaved: () => void; onClose: () => void; onAccessLost: () => void
}) {
  const [draft, setDraft] = useState<BotSlackPolicySelection>({
    revision: slack.revision, sender_policy: slack.sender_policy, acknowledge_shared_context: false,
  })
  const id = useId(), write = useBotWrite(onAccessLost), stale = draft.revision !== slack.revision
  const organization = draft.sender_policy === "organization_members"
  const canSave = !write.busy && !stale && (!organization || (slack.organization_policy_available && draft.acknowledge_shared_context))
  return <form onSubmit={event => {
    event.preventDefault()
    if (!canSave) return
    void write.run(() => selectBotSlackPolicy({ path: { bot_id: slack.bot_id }, body: draft }), onSaved)
  }}>
    <div className="ns-fields">
      <div className="ns-field"><label htmlFor={`${id}-policy`}>Message access</label>
        <Select value={draft.sender_policy} onValueChange={value => {
          if (value === "people_with_access" || value === "organization_members") {
            setDraft({ ...draft, sender_policy: value, acknowledge_shared_context: false })
          }
        }}>
          <SelectTrigger id={`${id}-policy`}><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="people_with_access">People with access</SelectItem>
            <SelectItem value="organization_members" disabled={!slack.organization_policy_available}>Organization members</SelectItem></SelectContent>
        </Select>
      </div>
      {!slack.organization_policy_available && <p className="bot-hint">Organization access requires organization sign-ins, Slack direct messages and identity linking to be enabled by your administrator.</p>}
      {organization && <>
        <p>Verified organization members can ask this bot about its shared conversation, working files and saved knowledge. Review its context before enabling this option. Slack access does not grant web history, settings or connection management access.</p>
        <div className="bot-permission-option"><Checkbox id={`${id}-context`} checked={draft.acknowledge_shared_context}
          onCheckedChange={value => setDraft({ ...draft, acknowledge_shared_context: value === true })} />
          <label htmlFor={`${id}-context`}>I understand that organization members can ask about this bot’s shared context.</label></div>
      </>}
      <p className="bot-hint">Slack users without an organization sign-in and external Slack Connect users are not included. Saving revokes work admitted under the previous access policy.</p>
      {stale && <p role="alert">This bot changed while you were editing. Close this dialog and review the latest access before saving.</p>}
      {write.error && <p role="alert">{write.error}</p>}
    </div>
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
      <Button disabled={!canSave}>{write.busy ? "Saving…" : "Save message access"}</Button></div>
  </form>
}

function SlackAppForm({ slack, onSaved, onClose, onAccessLost }: {
  slack: BotSlackView; onSaved: () => void; onClose: () => void; onAccessLost: () => void
}) {
  const read = useBotRead(`${slack.bot_id}:slack-setup`, async signal => (await getBotSlackSetup({ path: { bot_id: slack.bot_id }, signal })).data)
  const [draft, setDraft] = useState<BotSlackConfigureWritable>({
    revision: slack.revision, app_id: slack.app_id || "", client_id: "", client_secret: "", signing_secret: "",
  })
  const write = useBotWrite(onAccessLost), id = useId(), stale = draft.revision !== slack.revision
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  return <form onSubmit={event => {
    event.preventDefault()
    if (stale) return
    void write.run(() => configureBotSlack({ path: { bot_id: slack.bot_id }, body: draft }), onSaved)
  }}>
    <ReadNotice error={read.error} retry={read.refresh} />
    <Button variant="outline" asChild><a href={read.data.create_url} target="_blank" rel="noreferrer">Create app in Slack<ExternalLink /></a></Button>
    <div className="ns-fields bot-slack-credentials">
      <div className="ns-field"><label htmlFor={`${id}-app`}>App ID</label><Input id={`${id}-app`} required maxLength={100} autoComplete="off" value={draft.app_id} onChange={e => setDraft({ ...draft, app_id: e.target.value })} placeholder="A0123456789" /></div>
      <div className="ns-field"><label htmlFor={`${id}-client`}>Client ID</label><Input id={`${id}-client`} required maxLength={200} autoComplete="off" value={draft.client_id} onChange={e => setDraft({ ...draft, client_id: e.target.value })} placeholder="123456789.123456789" /></div>
      <div className="ns-field"><label htmlFor={`${id}-secret`}>Client secret</label><Input id={`${id}-secret`} required maxLength={200} type="password" autoComplete="new-password" value={draft.client_secret} onChange={e => setDraft({ ...draft, client_secret: e.target.value })} /></div>
      <div className="ns-field"><label htmlFor={`${id}-signing`}>Signing secret</label><Input id={`${id}-signing`} required maxLength={200} type="password" autoComplete="new-password" value={draft.signing_secret} onChange={e => setDraft({ ...draft, signing_secret: e.target.value })} /></div>
      <p className="bot-hint">Secrets are encrypted and are never displayed again. After saving, enable event subscriptions, then add the bot to Slack.</p>
      {stale && <p role="alert">This bot changed while you were editing. Close this dialog and review the latest setup before saving.</p>}
      {write.error && <p role="alert">{write.error}</p>}
    </div>
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
      <Button disabled={write.busy || stale || !draft.app_id || !draft.client_id || !draft.client_secret || !draft.signing_secret}>{write.busy ? "Saving…" : "Save app credentials"}</Button></div>
  </form>
}

function EventInstructions({ setup }: { setup: BotSlackSetup }) {
  return <div className="bot-slack-event-instructions">
    <ol><li>Turn on <strong>Enable Events</strong> in Slack.</li>
      <li>Set the Request URL below and wait for Slack to verify it.</li>
      <li>Subscribe to these bot events: <code>app_mention</code>, <code>message.im</code>, <code>message.channels</code>, <code>message.groups</code>, <code>app_uninstalled</code>, and <code>tokens_revoked</code>.</li>
      <li>In Interactivity &amp; Shortcuts, enable Interactivity and use the same Request URL. This lets Moyai acknowledge review and navigation buttons; approvals stay in Moyai.</li>
      <li>Save changes. If Slack requests it, reinstall the app from this bot’s Add to Slack step.</li></ol>
    <label>Request URL<Input readOnly value={setup.events_url} onFocus={e => e.target.select()} /></label>
    <label>OAuth redirect URL<Input readOnly value={setup.redirect_url} onFocus={e => e.target.select()} /></label>
  </div>
}

function SlackEventSetup({ botId }: { botId: string }) {
  const read = useBotRead(`${botId}:slack-setup`, async signal => (await getBotSlackSetup({ path: { bot_id: botId }, signal })).data)
  return read.data ? <><ReadNotice error={read.error} retry={read.refresh} /><EventInstructions setup={read.data} /></>
    : <ReadState error={read.error} retry={read.refresh} />
}

function SlackChannelForm({ slack, onSaved, onClose, onAccessLost }: {
  slack: BotSlackView; onSaved: () => void; onClose: () => void; onAccessLost: () => void
}) {
  const [cursors, setCursors] = useState([""]), [selected, setSelected] = useState(slack.selected_channels)
  const [acknowledged, setAcknowledged] = useState(false)
  const [revision] = useState(slack.revision), id = useId(), cursor = cursors.at(-1) || ""
  const read = useBotRead(`${slack.bot_id}:slack-channels:${cursor}`, async signal => (await listBotSlackChannels({
    path: { bot_id: slack.bot_id }, query: { cursor }, signal,
  })).data)
  const write = useBotWrite(onAccessLost), stale = revision !== slack.revision
  const needsAcknowledgement = slack.channel_acceptance_required && selected.length > 0
  return <form onSubmit={event => {
    event.preventDefault()
    if (stale || !read.data || read.error || (needsAcknowledgement && !acknowledged)) return
    void write.run(() => selectBotSlackChannels({ path: { bot_id: slack.bot_id }, body: {
      revision, channel_ids: selected, acknowledge_channel_readers: needsAcknowledgement && acknowledged,
    } }), onSaved)
  }}>
    <ReadNotice error={read.error} retry={read.refresh} />
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <div className="bot-slack-channel-list">
      {read.data.items.length ? read.data.items.map(channel => <div className="bot-permission-option" key={channel.id}>
        <Checkbox id={`${id}-${channel.id}`} checked={selected.includes(channel.id)}
          disabled={(!selected.includes(channel.id) && selected.length >= 100) || (channel.private && !channel.joined)}
          onCheckedChange={value => {
            setSelected(previous => value === true ? [...previous, channel.id] : previous.filter(item => item !== channel.id))
            setAcknowledged(false)
          }} />
        <label htmlFor={`${id}-${channel.id}`}><strong>{channel.private && <LockKeyhole size={13} aria-label="Private" />} #{channel.name}</strong>
          <span>{channel.private && !channel.joined ? "Invite this bot in Slack first" : channel.joined ? "Bot is a member" : "Bot will join when saved"}</span></label>
      </div>) : <p>No channels are available. Invite the bot to a private channel in Slack, then refresh.</p>}
    </div>}
    <div className="bot-slack-pagination"><span>{selected.length} of 100 channels selected</span>
      {cursors.length > 1 && <Button type="button" variant="outline" size="sm" onClick={() => setCursors(previous => previous.slice(0, -1))}>Previous page</Button>}
      {read.data?.next_cursor && <Button type="button" variant="outline" size="sm" onClick={() => {
        const next = read.data?.next_cursor
        if (next) setCursors(previous => [...previous, next])
      }}>Next page</Button>}</div>
    {needsAcknowledgement && <div className="bot-permission-option">
      <Checkbox id={`${id}-readers`} checked={acknowledged} onCheckedChange={value => setAcknowledged(value === true)} />
      <label htmlFor={`${id}-readers`}><strong>Allow shared context in these channels</strong>
        <span>This bot’s replies, progress and approval requests may reveal its shared knowledge to current and future channel readers. This does not give readers permission to use the bot or open its web chat. Removing a channel stops queued output but cannot retract messages already sent.</span>
      </label>
    </div>}
    {stale && <p role="alert">This bot changed while you were selecting channels. Close this dialog and review the latest setup.</p>}
    {write.error && <p role="alert">{write.error}</p>}
    <div className="ns-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
      <Button disabled={write.busy || stale || !read.data || Boolean(read.error) || (needsAcknowledgement && !acknowledged)}>{write.busy ? "Saving…" : "Save channels"}</Button></div>
  </form>
}
