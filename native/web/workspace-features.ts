import { createContext, useContext } from "react"
import type { WorkspaceFeatures } from "./generated/api"

export const defaultFeatures: WorkspaceFeatures = { bots: true, automations: true }
export const WorkspaceFeaturesContext = createContext(defaultFeatures)
export const useWorkspaceFeatures = () => useContext(WorkspaceFeaturesContext)
