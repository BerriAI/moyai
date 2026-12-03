import { useId } from "react"
import { Checkbox } from "@/components/ui/checkbox"
import type { BotConnectionAdd } from "../generated/api"

export type ConnectionPermissions = Required<Pick<
  BotConnectionAdd, "read_only" | "require_approval" | "slack_allowed" | "acknowledge_access"
>>

export const defaultConnectionPermissions: ConnectionPermissions = {
  read_only: true, require_approval: true, slack_allowed: false, acknowledge_access: false,
}

/** Settings and chat consent present the same restrictions and disclosure. */
export function BotConnectionPermissions({ value, onChange, readOnlyRequired, approvalRequired, slackAccount, disabled = false }: {
  value: ConnectionPermissions; onChange: (value: ConnectionPermissions) => void
  readOnlyRequired: boolean; approvalRequired: boolean; slackAccount: boolean; disabled?: boolean
}) {
  const id = useId()
  return <>
    <div className="bot-permission-option">
      <Checkbox id={`${id}-read`} checked={value.read_only} disabled={disabled || readOnlyRequired || slackAccount}
        onCheckedChange={checked => onChange({ ...value, read_only: checked === true, acknowledge_access: false })} />
      <label htmlFor={`${id}-read`}><strong>Read only</strong><span>{slackAccount
        ? "Slack account grants provide reads. Connect this bot’s own Slack app to send messages as the bot."
        : "The bot can read this account without making changes."}</span></label>
    </div>
    {!slackAccount && <div className="bot-permission-option">
      <Checkbox id={`${id}-approval`} checked={value.require_approval} disabled={disabled || approvalRequired}
        onCheckedChange={checked => onChange({ ...value, require_approval: checked === true, acknowledge_access: false })} />
      <label htmlFor={`${id}-approval`}><strong>Require approval for writes</strong><span>Existing connection restrictions still apply.</span></label>
    </div>}
    <div className="bot-permission-option">
      <Checkbox id={`${id}-slack`} checked={value.slack_allowed} disabled={disabled}
        onCheckedChange={checked => onChange({ ...value, slack_allowed: checked === true, acknowledge_access: false })} />
      <label htmlFor={`${id}-slack`}><strong>Allow use in Slack</strong><span>People allowed to use this bot can request this account in enabled Slack conversations. Results may be visible to everyone in the channel or DM, including people without Moyai access.</span></label>
    </div>
    <div className="bot-permission-option bot-sharing-ack">
      <Checkbox id={`${id}-ack`} checked={value.acknowledge_access} disabled={disabled}
        onCheckedChange={checked => onChange({ ...value, acknowledge_access: checked === true })} />
      <label htmlFor={`${id}-ack`}>I understand that people using this bot can ask it to use this connection with the permissions above.</label>
    </div>
  </>
}
