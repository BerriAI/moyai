import { Switch } from "radix-ui"
import { setNotificationPreference } from "../notificationPreference"
import { PanelHeader } from "./ManagementUI"
import { useNotificationPreference } from "./Notifications"

export function NotificationSettings() {
  const preference = useNotificationPreference()
  const row = (key: "all" | "automations" | "bots" | "focused", label: string, hint: string) => {
    const id = `notifications-${key}`
    return <div className="notification-row">
      <div><label htmlFor={id}>{label}</label><p id={`${id}-hint`}>{hint}</p></div>
      <Switch.Root id={id} className="settings-switch" aria-describedby={`${id}-hint`} disabled={key !== "all" && !preference.all}
        checked={preference[key] && preference.all} onCheckedChange={on => setNotificationPreference({ [key]: on })}>
        <Switch.Thumb />
      </Switch.Root>
    </div>
  }
  return <section className="settings-section">
    <PanelHeader title="Notifications" description="Choose what the desktop app alerts you about on this computer." />
    <div className="notification-list">
      {row("all", "Notifications", "When a session finishes, fails or needs your approval.")}
      {row("automations", "Automations", "Sessions an automation started.")}
      {row("bots", "Bots", "Your chats with bots.")}
      {row("focused", "While Moyai is focused", "Turn off to get notifications only when you’re in another app.")}
    </div>
    <p className="management-muted">To mute just one session, bot or automation, use its ••• menu. Unread dots still appear.</p>
  </section>
}
