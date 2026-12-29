import React from "react"
import { Bell, BellOff } from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { desktop } from "../desktop"
import { isMuted, notificationPreference, setMuted, subscribeNotificationPreference, type MuteKind } from "../notificationPreference"

export const useNotificationPreference = () => React.useSyncExternalStore(subscribeNotificationPreference, notificationPreference, notificationPreference)

/** Only the desktop app sends notifications, so the browser offers nothing to mute. */
export function MuteAction({ kind, id, size = 15 }: { kind: MuteKind; id: string; size?: number }) {
  const muted = isMuted(useNotificationPreference(), kind, id)
  if (!desktop) return null
  return <DropdownMenu.Item onSelect={() => setMuted(kind, id, !muted)}>
    {muted ? <Bell size={size} /> : <BellOff size={size} />}{muted ? "Unmute notifications" : "Mute notifications"}
  </DropdownMenu.Item>
}

export function MutedBell({ kind, id, size = 13 }: { kind: MuteKind; id: string; size?: number }) {
  const muted = isMuted(useNotificationPreference(), kind, id)
  return desktop && muted ? <BellOff className="muted-bell" size={size} role="img" aria-label="Notifications muted" /> : null
}
