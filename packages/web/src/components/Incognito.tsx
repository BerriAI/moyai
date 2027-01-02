import { DropdownMenu } from "radix-ui"
import { MenuTrigger } from "./MenuTrigger"
import { PageBehind } from "./PageBehind"
import { Check, ChevronDown, type LucideProps } from "lucide-react"

/** What an incognito chat may use. Chosen before the first message and fixed after it. */
export type IncognitoMode = "personalized" | "unpersonalized"

const modes: { value: IncognitoMode; label: string; help: string; intro: string }[] = [
  {
    value: "personalized", label: "Personalized",
    help: "Uses your memory, past sessions, skills, connectors and instructions",
    intro: "This chat can use your memory, past sessions, skills and connectors, but your other sessions and bots can’t find or read it.",
  },
  {
    value: "unpersonalized", label: "Unpersonalized",
    help: "Ignores your memory, past sessions, skills, connectors and instructions",
    intro: "This chat ignores your memory, past sessions, skills, connectors and instructions, and your other sessions and bots can’t find or read it.",
  },
]

/** A hat and glasses. Filled while incognito is on. */
export function IncognitoIcon({ size = 16, filled, ...props }: Pick<LucideProps, "size" | "className" | "aria-hidden" | "aria-label"> & { filled?: boolean }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" role={props["aria-label"] ? "img" : undefined} {...props}>
    <path d="M6 11 7.6 4.6A2 2 0 0 1 10.2 3.2l1.1.4a2 2 0 0 0 1.4 0l1.1-.4a2 2 0 0 1 2.6 1.4L18 11Z" fill={filled ? "currentColor" : "none"} />
    <path d="M2.5 11h19" />
    <circle cx="7" cy="17.5" r="3" fill={filled ? "currentColor" : "none"} />
    <circle cx="17" cy="17.5" r="3" fill={filled ? "currentColor" : "none"} />
    <path d="M10 17c1.2-.9 2.8-.9 4 0" />
  </svg>
}

export function IncognitoControls({ mode, onChange }: { mode?: IncognitoMode; onChange: (mode?: IncognitoMode) => void }) {
  return <div className="incognito-controls">
    {mode && <DropdownMenu.Root>
      <MenuTrigger className="incognito-mode">
        {modes.find(item => item.value === mode)?.label}<ChevronDown size={14} aria-hidden />
      </MenuTrigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu incognito-menu" align="end" sideOffset={4} collisionPadding={8}>
          <DropdownMenu.RadioGroup value={mode} onValueChange={value => onChange(value as IncognitoMode)}>
            {modes.map(item => <DropdownMenu.RadioItem key={item.value} value={item.value}>
              <span>{item.label}<small>{item.help}</small></span>
              <DropdownMenu.ItemIndicator className="filter-menu-check"><Check size={16} aria-hidden /></DropdownMenu.ItemIndicator>
            </DropdownMenu.RadioItem>)}
          </DropdownMenu.RadioGroup>
          <PageBehind scrim />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>}
    <button type="button" className="incognito-toggle" aria-label="Incognito" aria-pressed={Boolean(mode)}
      title={mode ? "Turn off incognito" : "Turn on incognito"} onClick={() => onChange(mode ? undefined : "personalized")}>
      <IncognitoIcon size={20} filled={Boolean(mode)} aria-hidden />
    </button>
  </div>
}

export function IncognitoIntro({ mode }: { mode: IncognitoMode }) {
  return <div className="incognito-intro">
    <h1>Incognito chat</h1>
    <p role="status">{modes.find(item => item.value === mode)?.intro}</p>
  </div>
}

export function IncognitoBadge({ unpersonalized }: { unpersonalized?: boolean }) {
  return <span className="session-incognito"
    title={`Only you can open this. Your other sessions and bots can’t find or read it.${unpersonalized ? " It ignores your memory, past sessions, skills, connectors and instructions." : ""}`}>
    <IncognitoIcon size={14} aria-hidden />{unpersonalized ? "Incognito · Unpersonalized" : "Incognito"}
  </span>
}
