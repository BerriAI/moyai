import type React from "react"
import type { LucideIcon } from "lucide-react"
import type { Permission } from "@moyai/shared"
import { createSlot, type SlotEntry } from "./slots"

/** What a settings section may ask about the person looking at Settings. */
export interface SettingsViewer {
  admin: boolean
  can: (permission: Permission) => boolean
  /** The deployment keeps its own users, teams and roles. */
  directory: boolean
  desktop: boolean
}

/** A page of Settings. */
export interface SettingsSectionEntry extends SlotEntry {
  label: string
  icon: LucideIcon
  /** The heading it is listed under. Defaults to "Workspace". */
  group?: string
  /** Hides the section from people it does not apply to. Shown to everyone when omitted. */
  when?: (viewer: SettingsViewer) => boolean
  component: React.ComponentType
}

/** The pages of Settings. One a plugin adds opens at `/settings/<id>`. */
export const settingsSection = createSlot<SettingsSectionEntry>("settings.section")
