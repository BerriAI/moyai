import React from "react"
import { modelAvailableForHarness, workspaceDefaultModel, type Automation, type Bot, type BotReach, type HarnessEntry, type ReasoningEffort } from "@moyai/shared"
import { useMutation } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { api, type ModelItem, type SessionDefaults } from "../v2-api"
import { modelAfterHarnessChange, modelLabel, suggestedModels } from "../modelSelection"
import { automationScheduleLabel, DAYS } from "./automationState"
import { BotReachNote } from "./BotReachNote"
import { EffortSelect } from "./EffortSelect"
import { HarnessLogo } from "./HarnessLogo"
import { CopyValue, ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { ModelLogo } from "./ModelLogo"
import { SearchSelect } from "./SearchSelect"
import "./automations.css"

type Trigger = "schedule" | "webhook" | "github" | "slack"
type Frequency = "daily" | "weekdays" | "weekly" | "custom"
export type WebhookCredential = { name: string; url: string; token: string }

const accountBrief = { name: "Weekly account brief", frequency: "weekly" as const, prompt: "Prepare a brief for my upcoming customer conversations. Summarize recent updates, open questions, commitments, and next steps. Link to the sources and call out missing context." }

function initialSchedule(auto?: Automation) {
  const parts = auto?.cronExpression?.trim().split(/\s+/) ?? []
  const [minute, hour, day, month, weekday] = parts
  if (parts.length === 5 && /^\d+$/.test(minute) && /^\d+$/.test(hour) && day === "*" && month === "*") {
    const frequency: Frequency = weekday === "*" ? "daily" : weekday === "1-5" ? "weekdays" : /^[0-7]$/.test(weekday) ? "weekly" : "custom"
    return { frequency, time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`, day: String(Number(weekday) % 7 || 0) }
  }
  return { frequency: auto?.cronExpression ? "custom" as Frequency : "weekdays" as Frequency, time: "09:00", day: "1" }
}

/** The model for a harness the wanted one was not picked with. Empty follows the workspace default. */
function modelForChangedHarness(models: ModelItem[], harnessId: string, wanted: string, defaults?: SessionDefaults) {
  const current = wanted || defaults?.modelId || ""
  // The workspace pair already works together, so its own harness needs no pinned replacement.
  if (harnessId === defaults?.harnessId) return wanted && modelAfterHarnessChange(models, harnessId, wanted) === wanted ? wanted : ""
  const fitting = modelAfterHarnessChange(models, harnessId, current)
  return fitting === current ? wanted : fitting
}

/** Creates or edits one automation, run by Moyai or one of `bots`. Mount it to open it. */
export function AutomationEditor({ bots, harnesses, models, defaults, editing, actingName, editorName, reach, onClose, onSaved }: {
  bots?: Bot[]
  harnesses: HarnessEntry[]
  models: ModelItem[]
  /** The workspace defaults, once loaded. */
  defaults?: SessionDefaults
  editing?: Automation
  /** Whose access runs use now, when that is someone else. */
  actingName?: string
  /** Who last changed what it does, when that is not the person it runs as. */
  editorName?: string
  /** What the automation's bot can reach. */
  reach?: BotReach
  onClose: () => void
  onSaved: (automation: Automation, credential?: WebhookCredential) => void
}) {
  const [schedule] = React.useState(() => initialSchedule(editing))
  const [name, setName] = React.useState(editing?.name ?? "")
  const [prompt, setPrompt] = React.useState(editing?.prompt ?? "")
  const [condition, setCondition] = React.useState(editing?.conditionScript ?? "")
  const savedTrigger: Trigger = editing?.triggerType !== "webhook" ? "schedule" : editing.webhookProvider ?? "webhook"
  const [trigger, setTrigger] = React.useState(savedTrigger)
  const [botId, setBotId] = React.useState(editing?.botId ?? "")
  // Runs keep using the bot its owner lends, whoever changes the work.
  const lent = !!editing?.botId && botId === editing.botId && reach?.lends === true
  // Which model fits a harness depends on both lists, so new picks wait for them. They may be loading, failed or
  // empty. Going back to the workspace default needs neither, so a saved model can always be cleared.
  const listsReady = !!defaults && models.length > 0
  // Undefined until picked, so an untouched form follows the saved or default harness.
  const [harnessChoice, setHarnessChoice] = React.useState<string>()
  const harnessId = harnessChoice ?? editing?.harnessId ?? defaults?.harnessId ?? ""
  const [modelChoice, setModelChoice] = React.useState<{ modelId: string; harnessId: string }>()
  // What the owner asked for. Empty follows the workspace default model.
  const wantedModel = modelChoice?.modelId ?? editing?.modelId ?? ""
  // A model saved or picked with this harness stands. Any other harness gets one it can run, worked out on
  // each render so a passing harness never changes what was asked for.
  const refit = harnessId !== (modelChoice?.harnessId ?? editing?.harnessId ?? defaults?.harnessId)
  const modelId = refit ? modelForChangedHarness(models, harnessId, wantedModel, defaults) : wantedModel
  // The model the effort applies to, including a workspace default the harness resolves.
  const effortModel = modelId || (defaults && workspaceDefaultModel(defaults.modelId, harnessId, models)) || ""
  // An effort belongs to the model it was picked or saved for. When the effective model changes, through the
  // Model or the Harness picker or a different workspace default, it starts at that model's own default.
  const [effortChoice, setEffortChoice] = React.useState<{ model: string; value: ReasoningEffort | null }>()
  // The model the saved effort was saved for. It stays while that model stays, whatever the harness.
  const savedEffortModel = editing ? editing.modelId
    || (defaults && workspaceDefaultModel(defaults.modelId, editing.harnessId ?? defaults.harnessId, models)) || "" : ""
  const savedEffortApplies = !!editing && effortModel === savedEffortModel
  const effort = effortChoice ? effortChoice.model === effortModel ? effortChoice.value : null
    : savedEffortApplies ? editing?.reasoningEffort ?? null : null
  const [frequency, setFrequency] = React.useState<Frequency>(schedule.frequency)
  const [time, setTime] = React.useState(schedule.time)
  const [day, setDay] = React.useState(schedule.day)
  const [cron, setCron] = React.useState(editing?.cronExpression ?? "0 9 * * 1-5")
  const [repository, setRepository] = React.useState(editing?.triggerFilter?.repository ?? "")
  const [events, setEvents] = React.useState(editing?.triggerFilter?.eventType ?? "")
  const [formError, setFormError] = React.useState("")
  const errorRef = React.useRef<HTMLDivElement>(null)
  const formId = React.useId()
  const saveMutation = useMutation({
    mutationFn: (body: Partial<Automation>) =>
      editing ? api.updateAutomation(editing.id, { ...body, expectedUpdatedAt: editing.updatedAt }) : api.createAutomation(body),
    // The server discloses a new webhook token once. Hand it over before it is gone.
    onSuccess: ({ automation, webhookUrl }) => onSaved({ ...automation, webhookToken: null },
      automation.webhookToken && webhookUrl ? { name: automation.name, url: webhookUrl, token: automation.webhookToken } : undefined),
  })
  const saving = saveMutation.isPending
  const formIssue = formError || (saveMutation.error ? errorMessage(saveMutation.error) : "")
  React.useEffect(() => { if (formIssue) errorRef.current?.scrollIntoView({ block: "nearest" }) }, [formIssue])

  const scheduleExpression = React.useMemo(() => {
    if (frequency === "custom") return cron.trim()
    const [hour, minute] = time.split(":").map(Number)
    return `${minute} ${hour} * * ${frequency === "weekdays" ? "1-5" : frequency === "weekly" ? day : "*"}`
  }, [frequency, cron, time, day])
  const schedulePreview = frequency === "custom" ? cron.trim() ? automationScheduleLabel({ triggerType: "cron", webhookProvider: null, cronExpression: scheduleExpression }) : "Enter a cron expression"
    : time ? automationScheduleLabel({ triggerType: "cron", webhookProvider: null, cronExpression: scheduleExpression }) : "Choose a time for this schedule"
  const scheduleTimezone = editing?.triggerType === "cron" ? editing.timezone : Intl.DateTimeFormat().resolvedOptions().timeZone

  const offered = listsReady ? models.filter(model => modelAvailableForHarness(model, harnessId)) : []
  const suggested = suggestedModels(offered, harnessId)
  const defaultModel = defaults && workspaceDefaultModel(defaults.modelId, harnessId, models)
  const modelOptions = [
    { value: "", label: defaultModel ? `Workspace default (${modelLabel(defaultModel)})` : "Workspace default" },
    ...[...new Set([modelId, editing?.modelId ?? ""])].filter(id => id && !models.some(model => model.id === id)).map(id => ({ value: id, label: modelLabel(id), icon: <ModelLogo modelId={id} /> })),
    ...suggested.map(({ id }) => ({ value: id, label: modelLabel(id), icon: <ModelLogo modelId={id} />, group: "Suggested" })),
    ...offered.filter(model => !suggested.includes(model)).map(({ id }) => ({ value: id, label: modelLabel(id), icon: <ModelLogo modelId={id} />, group: "All models" })),
  ]

  function save(event: React.FormEvent) {
    event.preventDefault()
    if (saving) return
    if (!name.trim() || !prompt.trim()) { setFormError("Add a name and instructions."); return }
    if (trigger === "schedule" && (frequency !== "custom" && !/^\d{2}:\d{2}$/.test(time) || frequency === "custom" && !cron.trim())) {
      setFormError("Choose a time or enter a custom cron expression."); return
    }
    if (trigger === "github" && !/^[\w-]+\/[\w.-]+$/.test(repository.trim())) {
      setFormError("Enter the GitHub repository as owner/name."); return
    }
    if (trigger === "github" && !botId) { setFormError("GitHub events need a bot. Choose one under Run with."); return }
    setFormError("")
    // The form does not show everything a trigger can hold. Sending back one nobody
    // touched would drop the rest and count as changing what a run does.
    const sameTrigger = editing && trigger === savedTrigger && (trigger !== "github"
      || repository.trim() === (editing.triggerFilter?.repository ?? "") && events.trim() === (editing.triggerFilter?.eventType ?? ""))
    saveMutation.mutate({
      name: name.trim(), prompt: prompt.trim(), conditionScript: condition.trim() || null, botId: botId || null,
      cronExpression: trigger === "schedule" ? scheduleExpression : null,
      timezone: trigger === "schedule" ? scheduleTimezone : undefined,
      ...(sameTrigger ? {} : {
        triggerType: trigger === "schedule" ? "cron" : "webhook",
        webhookProvider: trigger === "schedule" ? null : trigger,
        // Only GitHub triggers edit their filter here. The server clears another kind's.
        ...(trigger === "github" ? { triggerFilter: { repository: repository.trim(), ...(events.trim() ? { eventType: events.trim() } : {}) } } : {}),
      }),
      // A bot brings its own harness and model, so leave the saved ones alone while one is chosen.
      ...(botId ? {} : listsReady ? { ...(harnessChoice ? { harnessId: harnessChoice } : {}), modelId: modelId || null, reasoningEffort: effort }
        : { ...(modelChoice ? { modelId: modelId || null } : {}), ...(modelChoice || effortChoice ? { reasoningEffort: effort } : {}) }),
      enabled: editing?.enabled ?? true,
    })
  }

  return <ManagementDialog open onOpenChange={value => { if (!value && !saving) onClose() }}
    title={editing ? "Edit automation" : "New automation"}
    footer={<>
      <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
      <Button type="submit" form={formId} disabled={saving}>
        {saving ? "Saving…" : editing ? "Save changes" : "Create automation"}
      </Button>
    </>}>
    <form id={formId} className="management-form" onSubmit={save}>
      {actingName && lent && <p className="management-muted">You can change what this does. It keeps running with {actingName}’s bot.</p>}
      {!actingName && editorName && <p className="management-muted">{editorName} last changed what this does. Read the prompt and script first: saving makes this version yours.</p>}
      {lent && (actingName || editing.visibility !== "private") && <BotReachNote reach={reach} owner={actingName} />}
      {actingName && !lent && <p className="management-muted">{editing?.botId && !reach?.lends
        ? `This runs with ${actingName}’s bot. You can change its name and schedule. To change anything else, choose Moyai or your own bot under Run with, and later runs use your access.`
        : `Runs use ${actingName}’s access. If you change anything except the name or schedule times, later runs use yours instead, and a run in progress loses its access.`}</p>}
      {!editing && !name && !prompt && trigger === "schedule" && <div className="automation-starters">
        <Button variant="outline" type="button" onClick={() => {
          setName(accountBrief.name); setPrompt(accountBrief.prompt); setFrequency(accountBrief.frequency)
        }}>{accountBrief.name}</Button>
      </div>}
      <Field label="Name"><input required maxLength={160} autoComplete="off" placeholder="Daily project update"
        value={name} onChange={event => setName(event.target.value)} /></Field>
      <Field label="Trigger">
        <SearchSelect<Trigger> label="Trigger" value={trigger} onChange={setTrigger} options={[
          { value: "schedule", label: "Schedule" }, // Only the person it runs as is shown a webhook's token, so only they can turn one on.
          ...(actingName && lent && savedTrigger !== "webhook" ? [] : [{ value: "webhook" as const, label: "Webhook" }]), { value: "github", label: "GitHub event" },
          // Slack triggers are set up elsewhere. Editing one must not turn it into something else.
          ...(editing?.webhookProvider === "slack" ? [{ value: "slack" as const, label: "Slack mention" }] : []),
        ]} />
      </Field>
      {trigger === "schedule" ? <div className="automation-schedule">
        <div>
          <Field label="Repeat">
            <SearchSelect<Frequency> label="Repeat" value={frequency} onChange={setFrequency} options={[
              { value: "daily", label: "Every day" }, { value: "weekdays", label: "Weekdays" },
              { value: "weekly", label: "Weekly" }, { value: "custom", label: "Custom cron" },
            ]} />
          </Field>
          {frequency === "weekly" && <Field label="Day">
            <SearchSelect label="Day" value={day} onChange={setDay}
              options={DAYS.map((label, index) => ({ value: String(index), label }))} />
          </Field>}
          {frequency === "custom"
            ? <Field label="Cron expression"><input required placeholder="0 9 * * 1-5" value={cron} onChange={e => setCron(e.target.value)} /></Field>
            : <Field label="Time"><input type="time" required value={time} onChange={e => setTime(e.target.value)} /></Field>}
        </div>
        <small role="status">{schedulePreview} · {scheduleTimezone}</small>
      </div> : trigger === "github" ? <div className="automation-schedule">
        <div>
          <Field label="Repository"><input required placeholder="owner/name" autoComplete="off" value={repository}
            onChange={event => setRepository(event.target.value)} /></Field>
          <Field label="Events"><input placeholder="pull_request.opened, pull_request_review.submitted" autoComplete="off" value={events}
            onChange={event => setEvents(event.target.value)} /></Field>
        </div>
        <small>Runs when the Moyai GitHub App sends a matching event. Leave Events empty to run on every event. Events caused by the App itself are ignored.</small>
      </div> : trigger === "slack" ? <small>Runs when someone mentions it in Slack.</small> : <div className="automation-trigger-help">
        Each request runs one task. An optional <code>prompt</code> field adds the task for that run. The rest of the JSON body is passed as event context.
        {editing?.webhookProvider !== "webhook" ? " You get a dedicated URL and token after saving." : ""}
      </div>}
      <Field label="What should run?"><textarea required rows={4} placeholder="What should run?"
        value={prompt} onChange={event => setPrompt(event.target.value)} /></Field>
      <Field label="Run with">
        <SearchSelect label="Run with" value={botId} onChange={setBotId} options={[
          { value: "", label: "Moyai" },
          ...(bots ?? []).filter(item => item.enabled || item.id === botId).map(item => ({ value: item.id, label: item.name })),
          ...(botId && !bots?.some(item => item.id === botId) ? [{ value: botId, label: actingName ? `${actingName}’s bot` : "Unavailable bot" }] : []),
        ]} />
      </Field>
      {botId ? <small>Runs use this bot’s harness, model and tools.</small> : <>
        {!listsReady && <small role="status">The harness and model lists aren’t available yet. Reload the page if they don’t appear. {editing ? "Saving keeps the current harness." : "Saving now uses the workspace defaults."}</small>}
        {listsReady && <Field label="Harness">
          <SearchSelect label="Harness" value={harnessId} onChange={setHarnessChoice} options={[
            ...harnesses.map(({ id, name }) => ({ value: id, label: name, icon: <HarnessLogo harnessId={id} size={15} /> })),
            ...(harnessId && !harnesses.some(harness => harness.id === harnessId) ? [{ value: harnessId, label: harnessId }] : []),
          ]} />
        </Field>}
        {(listsReady || editing?.modelId) && <Field label="Model">
          <div className="automation-model-row">
            <SearchSelect label="Model" value={modelId} onChange={id => setModelChoice({ modelId: id, harnessId })} options={modelOptions} />
            <EffortSelect modelId={effortModel} value={effort} onChange={value => setEffortChoice({ model: effortModel, value })} />
          </div>
        </Field>}
      </>}
      <Field label="Only run when (optional)"><textarea rows={2} maxLength={8192} spellCheck={false}
        placeholder={"Bash script. Exit 0 runs the agent; any other exit skips the run.\ne.g. test $(curl -sf https://internal/queue-depth) -gt 100"}
        value={condition} onChange={event => setCondition(event.target.value)} /></Field>
      {condition.trim() !== "" && <small>The script runs in the sandbox before the agent starts. A skipped run costs no model usage.</small>}
      {formIssue && <div ref={errorRef}><ErrorNotice>{formIssue}</ErrorNotice></div>}
      {editing && !editing.enabled && <small>Saving keeps this automation paused.</small>}
    </form>
  </ManagementDialog>
}

/** Shows a new webhook's URL and token, which the server never returns again. */
export function WebhookCredentials({ name, url, token, onClose }: WebhookCredential & { onClose: () => void }) {
  const exampleRequest = `curl --request POST '${url.replace(/'/g, "'\\''")}' \\\n  --header 'Content-Type: application/json' \\\n  --header 'Authorization: Bearer ${token}' \\\n  --header 'x-webhook-id: your-unique-event-id' \\\n  --data '{"prompt":"Summarize what changed in this deploy","event":"deployment.completed"}'`
  return <ManagementDialog open title={`Webhook for ${name}`}
    onOpenChange={value => { if (!value) onClose() }}
    footer={<Button onClick={() => onClose()}>Done</Button>}>
    <div className="integration-details">
      <p>Copy the token now. It won't be shown again.</p>
      <CopyValue label="Request URL" value={url} />
      <CopyValue label="Bearer token" value={token} />
      <CopyValue label="Example request" value={exampleRequest} multiline />
      <small>Add an optional <code>prompt</code> to give this run its task. Use a unique <code>x-webhook-id</code> per event and reuse it for retries.</small>
    </div>
  </ManagementDialog>
}
