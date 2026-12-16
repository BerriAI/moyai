import React from "react"
import type { Skill } from "@moyai/shared"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"

interface Catalog {
  query: string
  skills: Skill[]
  loading: boolean
  error?: string
  more?: () => void
}

// Both the library and slash menu browse the same paginated, user-scoped catalog.
export function useSkillCatalog(query?: string) {
  const [page, setPage] = React.useState<Catalog>()
  const [retry, refresh] = React.useReducer(n => n + 1, 0)

  React.useEffect(() => {
    setPage(undefined)
    if (query === undefined) return
    const controller = new AbortController()
    const { signal } = controller
    const skills = new Map<string, Skill>()
    const load = async (offset: number) => {
      setPage({ query, skills: [...skills.values()], loading: true })
      try {
        const result = await api.listSkills(query.trim(), offset, signal)
        if (signal.aborted) return
        for (const skill of result.skills) skills.set(skill.name, skill)
        const next = result.nextOffset
        setPage({ query, skills: [...skills.values()], loading: false,
          more: next !== null && next > offset ? () => void load(next) : undefined })
      } catch (err) {
        if (!signal.aborted) setPage({ query, skills: [...skills.values()], loading: false, error: errorMessage(err) })
      }
    }
    const timer = window.setTimeout(() => void load(0), query ? 150 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [query, retry])

  return { page: page?.query === query ? page : undefined, refresh }
}
