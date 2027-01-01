import type React from "react"
import type { LucideIcon } from "lucide-react"
import { createSlot, type SlotEntry } from "./slots"

/** A page of the app, with its place in the navigation. */
export interface NavTabEntry extends SlotEntry {
  label: string
  icon: LucideIcon
  /** The page shown in the main area while the tab is open. */
  component: React.ComponentType
  /** Where the desktop rail lists it: with the pages, or in the footer. Defaults to "main"; false leaves it out. */
  rail?: "main" | "footer" | false
  /** Whether the phone menu lists it. Defaults to true. */
  mobile?: boolean
}

/** The app's pages. One a plugin adds opens at `/plugin/<id>`. */
export const navTab = createSlot<NavTabEntry>("nav.tab")
