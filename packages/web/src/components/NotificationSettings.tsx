import { setNotificationPreference } from "../notificationPreference"
import { PanelHeader, SettingRow, SettingSwitch, SettingsGroup } from "./ManagementUI"
import { useNotificationPreference } from "./Notifications"

export function NotificationSettings() {
  const preference = useNotificationPreference()
  const row = (key: "all" | "automations" | "bots" | "focused", label: string, hint: string) =>
    <SettingRow label={label} description={hint}>
      {ids => <SettingSwitch {...ids} disabled={key !== "all" && !preference.all}
        checked={preference[key] && preference.all} onCheckedChange={on => setNotificationPreference({ [key]: on })} />}
    </SettingRow>
  return <section className="settings-section">
    <PanelHeader title="Notifications" description="Choose what the desktop app alerts you about on this computer." />
    <SettingsGroup>
      {row("all", "Notifications", "When a session finishes, fails or needs your approval.")}
      {row("automations", "Automations", "Sessions an automation started.")}
      {row("bots", "Bots", "Your chats with bots.")}
      {row("focused", "While Moyai is focused", "Turn off to get notifications only when you’re in another app.")}
    </SettingsGroup>
    <p className="management-muted">To mute just one session, bot or automation, use its ••• menu. Unread dots still appear.</p>
  </section>
}
