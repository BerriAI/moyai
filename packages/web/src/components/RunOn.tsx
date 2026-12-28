import React from "react"
import { Check, Cloud, FolderOpen, House, Laptop, LoaderCircle } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { Popover } from "radix-ui"
import type { HarnessEntry, Session } from "@moyai/shared"
import { desktop } from "../desktop"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"
import "./run-on.css"

/** The person's own computer. A null folder is their home folder. */
export interface LocalTarget { computerId: string; folder: string | null }

/** The desktop app brings these along. Others need the tools of a cloud sandbox. */
const LOCAL_HARNESSES = ["claude-code", "codex"]
export const localHarnesses = (harnesses: HarnessEntry[]) => harnesses.filter(harness => LOCAL_HARNESSES.includes(harness.id))
export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path

export function useComputers(enabled: boolean, refetchInterval?: number) {
  return useQuery({ queryKey: ["computers"], queryFn: ({ signal }) => api.computers(signal), enabled, retry: 2, refetchInterval, refetchOnWindowFocus: true })
}

/** Where a new session runs. Only the desktop app shows it, once an admin has turned local sessions on. */
export function RunOn({ session, available, value, disabled, onChange, onBusy }: {
  session: Session | null
  /** Whether a harness that can run here is turned on. */
  available: boolean
  value: LocalTarget | null
  disabled: boolean
  onChange: (target: LocalTarget | null) => void
  /** Nothing may be sent while the choice is still being made, or it would start in the cloud. */
  onBusy: (busy: boolean) => void
}) {
  const local = desktop?.localSessions
  const { data } = useComputers(Boolean(local))
  const [open, setOpen] = React.useState(false)
  const [connecting, setConnecting] = React.useState(false)
  const [error, setError] = React.useState("")
  // An admin turned local sessions off. Without this the hidden choice would still apply.
  const lost = Boolean(value && data && !data.settings.enabled)
  React.useEffect(() => { if (lost) onChange(null) }, [lost, value])
  if (!local || !data?.settings.enabled) return null

  const target = session ? session.computerId ? { computerId: session.computerId, folder: session.computerFolder ?? null } : null : value
  const place = target ? "This computer" : "Cloud"
  const icon = target ? <Laptop size={16} /> : <Cloud size={16} />
  // A session may run on another of the person's computers, so name it.
  const name = session && target ? data.computers.find(computer => computer.id === target.computerId)?.name ?? "Your computer" : place
  if (session) return <button type="button" disabled aria-label={`Runs on: ${name}`}
    title={target ? `Runs in ${target.folder ?? "your home folder"} on ${name}` : "Runs in the cloud"}>{icon}<span>{name}</span></button>

  const close = () => { setOpen(false); setError("") }
  const perform = async (action: () => Promise<void>) => {
    setError("")
    setConnecting(true)
    onBusy(true)
    try { await action() } catch (failure) { setError(errorMessage(failure)) } finally { setConnecting(false); onBusy(false) }
  }
  const useComputer = () => perform(async () => {
    const result = await local.enable()
    if (result.ok) onChange({ computerId: result.computerId, folder: value?.folder ?? null })
    else if (result.error) setError(result.error)
  })
  const chooseFolder = () => perform(async () => {
    const folder = await local.chooseFolder()
    if (folder && value) { onChange({ ...value, folder }); close() }
  })
  const label = target?.folder ? `${place} · ${folderName(target.folder)}` : place
  return <Popover.Root open={open} onOpenChange={next => next ? setOpen(true) : close()}>
    <Popover.Trigger type="button" aria-label={`Run on: ${label}`} disabled={disabled}
      title={target ? `Runs in ${target.folder ?? "your home folder"}` : "Choose where this session runs"} onMouseDown={event => event.preventDefault()}>
      {icon}<span>{label}</span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="menu select-menu run-on-menu" aria-label="Run on" sideOffset={6} align="start" collisionPadding={10}>
        <div className="select-options" role="listbox" aria-label="Run on">
          <Choice icon={<Cloud size={16} />} label="Cloud" hint="Keeps going when you close the app" selected={!target}
            disabled={connecting} onChoose={() => { onChange(null); close() }} />
          <Choice icon={connecting && !target ? <LoaderCircle size={16} className="spinning" /> : <Laptop size={16} />} label="This computer" selected={Boolean(target)}
            hint={available ? "Uses your files, terminal and apps" : "Needs Claude Code or Codex"} disabled={connecting || !available} onChoose={() => void useComputer()} />
        </div>
        {error && <p role="alert">{error}</p>}
        {target && <div className="select-options run-on-folders" role="listbox" aria-label="Folder">
          <Choice icon={<House size={16} />} label="Home folder" selected={!target.folder} disabled={connecting}
            onChoose={() => { onChange({ ...target, folder: null }); close() }} />
          <Choice icon={<FolderOpen size={16} />} label={target.folder ? folderName(target.folder) : "Choose folder…"} hint={target.folder ? "Change…" : undefined}
            title={target.folder ?? undefined} selected={Boolean(target.folder)} disabled={connecting} onChoose={() => void chooseFolder()} />
        </div>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}

function Choice({ icon, label, hint, title, selected, disabled, onChoose }: {
  icon: React.ReactNode; label: string; hint?: string; title?: string; selected: boolean; disabled: boolean; onChoose: () => void
}) {
  return <button type="button" role="option" aria-selected={selected} disabled={disabled} title={title} onClick={onChoose}>
    <span className="select-label"><span className="select-icon">{icon}</span><span>{label}</span></span>
    {hint && <span className="select-hint">{hint}</span>}{selected && <Check size={15} />}
  </button>
}

/** Names the computer a session runs on, and says when it is away. */
export function SessionComputer({ session }: { session: Session }) {
  const { data } = useComputers(true, 10_000)
  const computer = data?.computers.find(item => item.id === session.computerId)
  return <div className="details-row" title={session.computerFolder ?? "Home folder"}>
    <Laptop size={16} aria-hidden /><span>{computer?.name ?? "Your computer"}</span>
    {data && <span className="details-value">{computer?.online ? "Online" : "Offline"}</span>}
  </div>
}
