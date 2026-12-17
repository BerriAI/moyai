import React from "react"
import { Cloud, Plus } from "lucide-react"
import {
  AWS_ROLE_ARN_PATTERN, DEFAULT_WORKLOAD_SUBJECT_KEYS, WORKLOAD_SUBJECT_KEYS, WORKLOAD_TARGET_PROVIDERS,
  type WorkloadIdentitySettingsInput, type WorkloadIdentitySettingsView, type WorkloadIdentityTarget,
  type WorkloadSubjectKey, type WorkloadTargetProvider,
} from "@commit/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { CopyValue, EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"

type TargetInput = WorkloadIdentitySettingsInput["targets"][number]

const PROVIDER_LABEL: Record<WorkloadTargetProvider, string> = {
  aws: "AWS IAM role", gcp: "Google Cloud", vault: "HashiCorp Vault", custom: "Custom OIDC",
}
const SUBJECT_LABEL: Record<WorkloadSubjectKey, string> = {
  user_id: "User ID", user_email: "User email", team_id: "Team ID", session_id: "Session ID",
}
const DEFAULT_AWS_AUDIENCE = "sts.amazonaws.com"

function targetDetail(target: WorkloadIdentityTarget) {
  if (target.provider === "aws") return `${target.roleArn}${target.region ? ` · ${target.region}` : ""}`
  return `audience ${target.audience}`
}

export function WorkloadIdentitySettings() {
  const [settings, setSettings] = React.useState<WorkloadIdentitySettingsView>()
  const [error, setError] = React.useState("")
  const [actionError, setActionError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [saved, setSaved] = React.useState("")
  const [dialog, setDialog] = React.useState<{ target?: WorkloadIdentityTarget } | null>(null)
  React.useEffect(() => {
    api.workloadIdentity().then(setSettings).catch(err => setError(errorMessage(err)))
  }, [])

  async function save(next: Partial<WorkloadIdentitySettingsInput>, message: string) {
    if (!settings) return false
    setBusy(true); setActionError(""); setSaved("")
    try {
      setSettings(await api.saveWorkloadIdentity({
        enabled: next.enabled ?? settings.enabled,
        targets: next.targets ?? settings.targets,
      }))
      setSaved(message)
      return true
    } catch (err) { setActionError(errorMessage(err)); return false } finally { setBusy(false) }
  }

  async function saveTarget(next: TargetInput) {
    if (!settings) return
    const targets: TargetInput[] = dialog?.target
      ? settings.targets.map(target => target.id === dialog.target!.id ? { ...next, id: target.id } : target)
      : [...settings.targets, next]
    if (await save({ targets }, dialog?.target ? "Target saved." : "Target added. Sessions are told about it from their next turn.")) setDialog(null)
  }

  async function removeTarget(id: string) {
    if (!settings) return
    if (await save({ targets: settings.targets.filter(target => target.id !== id) }, "Target removed.")) setDialog(null)
  }

  return <section className="settings-section">
    <PanelHeader title="Cloud access"
      description="Give sessions federated access to your clouds with short-lived OIDC workload identity tokens — no stored cloud keys. Targets you add here are announced to sessions automatically, so nobody writes role ARNs into prompts.">
      {settings?.enabled && !settings.requirement && <span className="management-status active">Enabled</span>}
    </PanelHeader>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {!settings && !error && <p role="status">Loading cloud access settings…</p>}
    {settings && <>
      {!dialog && actionError && <ErrorNotice>{actionError}</ErrorNotice>}
      <div className="settings-card">
        <div className="settings-card-body">
          <label className="management-check">
            <input type="checkbox" checked={settings.enabled} disabled={busy || Boolean(settings.requirement)}
              aria-label="Enable workload identity"
              onChange={event => void save({ enabled: event.target.checked },
                event.target.checked ? "Workload identity enabled." : "Workload identity disabled. Capabilities already in sandboxes stop working within seconds.")} />
            Enable workload identity
          </label>
          <p className="management-muted">
            Commit acts as an OIDC issuer: each active turn can mint identity tokens that AWS STS, Google Cloud,
            Vault, or your own APIs verify against this deployment’s public JWKS and exchange for temporary credentials.
          </p>
          {settings.requirement && <ErrorNotice>{settings.requirement}</ErrorNotice>}
          {!settings.requirement && <>
            <CopyValue label="Issuer" value={settings.issuer} />
            <CopyValue label="JWKS URL" value={settings.jwksUrl} />
          </>}
        </div>
      </div>
      <PanelHeader title="Targets"
        description="The roles and audiences sessions may assume. Every session is told its targets at the start of each turn and uses the commit-oidc CLI to mint credentials.">
        <Button disabled={busy || Boolean(settings.requirement)} onClick={() => { setActionError(""); setDialog({}) }}>
          <Plus size={14} /> Add target
        </Button>
      </PanelHeader>
      {!settings.targets.length && <EmptyState icon={Cloud} title="No cloud targets yet"
        description="Add an AWS IAM role or an OIDC audience. Sessions only learn about targets after you add them here." />}
      {settings.targets.length > 0 && <div className="settings-card">
        <table className="settings-table">
          <thead><tr><th>Name</th><th>Provider</th><th>Access</th><th>Team</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{settings.targets.map(target => <tr key={target.id}>
            <td><div className="settings-person"><span><strong>{target.name}</strong>{target.notes && <small>{target.notes}</small>}</span></div></td>
            <td>{PROVIDER_LABEL[target.provider]}</td>
            <td className="settings-mono-cell">{targetDetail(target)}</td>
            <td className="settings-muted-cell">{target.teamId || "All teams"}</td>
            <td className="settings-actions-cell">
              <Button variant="outline" size="sm" disabled={busy} onClick={() => { setActionError(""); setDialog({ target }) }}>Edit</Button>
            </td>
          </tr>)}</tbody>
        </table>
      </div>}
      <span role="status" className="management-muted">{saved}</span>
      {dialog && <TargetDialog settings={settings} target={dialog.target} busy={busy} error={actionError}
        onClose={() => { if (!busy) { setDialog(null); setActionError("") } }}
        onSave={target => void saveTarget(target)}
        onRemove={dialog.target ? () => void removeTarget(dialog.target!.id) : undefined} />}
    </>}
  </section>
}

/** The AWS trust-policy JSON to paste into IAM, generated from the form values. */
function trustPolicy(issuer: string, roleArn: string, audience: string, keys: readonly WorkloadSubjectKey[]) {
  const host = issuer.replace(/^https?:\/\//, "")
  // Keep the role's partition (aws, aws-cn, aws-us-gov) in the provider ARN.
  const [, partition = "aws", account = "<account-id>"] = /^arn:([a-zA-Z-]+):iam::(\d{12}):/.exec(roleArn) ?? []
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow",
      Principal: { Federated: `arn:${partition}:iam::${account}:oidc-provider/${host}` },
      Action: "sts:AssumeRoleWithWebIdentity",
      Condition: {
        StringEquals: { [`${host}:aud`]: audience || DEFAULT_AWS_AUDIENCE },
        StringLike: { [`${host}:sub`]: (keys.length ? keys : DEFAULT_WORKLOAD_SUBJECT_KEYS).map(key => `${key}:*`).join(" ") },
      },
    }],
  }, null, 2)
}

function TargetDialog({ settings, target, busy, error, onClose, onSave, onRemove }: {
  settings: WorkloadIdentitySettingsView
  target?: WorkloadIdentityTarget
  busy: boolean
  error: string
  onClose: () => void
  onSave: (target: TargetInput) => void
  onRemove?: () => void
}) {
  const [provider, setProvider] = React.useState<WorkloadTargetProvider>(target?.provider ?? "aws")
  const [roleArn, setRoleArn] = React.useState(target?.roleArn ?? "")
  const [audience, setAudience] = React.useState(target?.audience ?? DEFAULT_AWS_AUDIENCE)
  const [keys, setKeys] = React.useState<WorkloadSubjectKey[]>([...(target?.subjectKeys ?? DEFAULT_WORKLOAD_SUBJECT_KEYS)])
  const aws = provider === "aws"

  function pickProvider(next: WorkloadTargetProvider) {
    setProvider(next)
    if (next === "aws" && !audience.trim()) setAudience(DEFAULT_AWS_AUDIENCE)
    if (next !== "aws" && audience === DEFAULT_AWS_AUDIENCE) setAudience("")
  }

  function toggleKey(key: WorkloadSubjectKey, checked: boolean) {
    setKeys(current => {
      const next = checked ? [...current, key] : current.filter(item => item !== key)
      // Keep the canonical claim order so trust-policy sub patterns stay stable.
      return WORKLOAD_SUBJECT_KEYS.filter(item => next.includes(item))
    })
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const text = (key: string) => String(form.get(key) ?? "").trim()
    onSave({
      id: target?.id,
      name: text("name"),
      provider,
      audience: audience.trim(),
      roleArn: aws ? roleArn.trim() : undefined,
      region: aws ? text("region") || undefined : undefined,
      subjectKeys: keys,
      teamId: text("teamId") || null,
      notes: text("notes") || undefined,
    })
  }

  return <ManagementDialog wide open onOpenChange={open => { if (!open && !busy) onClose() }}
    title={target ? `Edit ${target.name}` : "Add cloud target"}
    description="Sessions are told about this target automatically and mint credentials with the commit-oidc CLI."
    footer={<>
      {onRemove && <Button variant="destructive" disabled={busy} onClick={onRemove}>Remove target</Button>}
      <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button type="submit" form="workload-target" disabled={busy || !keys.length}>{busy ? "Saving…" : target ? "Save changes" : "Add target"}</Button>
    </>}>
    <form id="workload-target" className="management-form" onSubmit={submit}>
      <div className="settings-form-grid">
        <Field label="Name" hint="Shown to admins and to sessions, e.g. “Staging deployer”.">
          <input name="name" defaultValue={target?.name} required maxLength={120} autoFocus />
        </Field>
        <Field label="Provider">
          <select className="management-input" value={provider} onChange={event => pickProvider(event.target.value as WorkloadTargetProvider)}>
            {WORKLOAD_TARGET_PROVIDERS.map(value => <option key={value} value={value}>{PROVIDER_LABEL[value]}</option>)}
          </select>
        </Field>
        {aws && <Field label="IAM role ARN">
          <input name="roleArn" value={roleArn} onChange={event => setRoleArn(event.target.value)} required
            maxLength={2048} pattern={AWS_ROLE_ARN_PATTERN.source} spellCheck={false}
            placeholder="arn:aws:iam::123456789012:role/commit-sessions" />
        </Field>}
        {aws && <Field label="Region" hint="Optional; sets the STS endpoint, e.g. eu-central-1.">
          <input name="region" defaultValue={target?.region} maxLength={64} pattern="[a-z0-9-]*" placeholder="us-east-1" />
        </Field>}
        <Field label="Audience" hint={aws ? "What the trust policy’s aud condition expects." : "The audience your relying party expects in the token, e.g. vault.example.com."}>
          <input name="audience" value={audience} onChange={event => setAudience(event.target.value)} required
            maxLength={512} pattern="[\x21-\x7e]+" spellCheck={false} />
        </Field>
        <Field label="Team" hint="Only this team’s sessions see the target. Leave blank for every team.">
          <input name="teamId" defaultValue={target?.teamId ?? ""} maxLength={255} placeholder="All teams" />
        </Field>
      </div>
      <Field label="Token subject" hint="Claims that form the token’s sub, in this order. Match them in your trust policy.">
        <span className="workload-subject-keys">
          {settings.subjectKeys.map(key => <label key={key} className="management-check">
            <input type="checkbox" checked={keys.includes(key)} onChange={event => toggleKey(key, event.target.checked)} />
            {SUBJECT_LABEL[key]}
          </label>)}
        </span>
      </Field>
      <Field label="Notes" hint="Optional. Told to sessions along with the target, e.g. “Use for the staging AWS account only”.">
        <textarea name="notes" defaultValue={target?.notes} maxLength={500} rows={2} />
      </Field>
      {aws && <details className="management-details">
        <summary>AWS IAM trust policy</summary>
        <p className="management-muted">
          Create an IAM OIDC identity provider for <code>{settings.issuer.replace(/^https?:\/\//, "")}</code> with
          audience <code>{audience || DEFAULT_AWS_AUDIENCE}</code>, then attach this trust policy to the role:
        </p>
        <CopyValue multiline label="Trust policy" value={trustPolicy(settings.issuer, roleArn, audience, keys)} />
      </details>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}
