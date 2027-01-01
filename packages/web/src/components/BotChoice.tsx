import type React from "react"

/** A labelled choice laid out like the MCP tools setting: name, options on the right, one line on what it does. */
export function BotChoice<T extends string>({ label, value, options, disabled, onChange, children }: {
  label: string; value: T; options: readonly (readonly [T, string])[]; disabled?: boolean; onChange: (value: T) => void; children: React.ReactNode
}) {
  return <fieldset className="bot-tools" disabled={disabled}>
    <div className="management-toolbar">
      <strong>{label}</strong>
      <div className="management-filters" role="group" aria-label={label}>
        {options.map(([option, name]) => <button key={option} type="button" aria-pressed={option === value}
          onClick={() => { if (option !== value) onChange(option) }}>{name}</button>)}
      </div>
    </div>
    <p className="management-muted" role="status">{children}</p>
  </fieldset>
}

export function BotPrivacy({ incognito, disabled, onChange }: { incognito: boolean; disabled?: boolean; onChange: (incognito: boolean) => void }) {
  return <BotChoice label="Privacy" value={incognito ? "incognito" : "standard"} disabled={disabled}
    options={[["standard", "Standard"], ["incognito", "Incognito"]]} onChange={value => onChange(value === "incognito")}>
    {incognito ? "Only you can use this bot. Your other sessions and bots can’t reach it, or read its chats or memory."
      : "Your other sessions can find and read your chats with this bot."}
  </BotChoice>
}
