import { botAvatarColors, botAvatarPresets, type Bot, type BotAvatarPreset } from "@moyai/shared"
import { Check } from "lucide-react"
import { portraits } from "./botPortraits"

type Appearance = Pick<Bot, "avatarIcon" | "avatarColor">

// Display the original template icons as portraits without rewriting saved bots.
function presetFor(icon: Bot["avatarIcon"]): BotAvatarPreset {
  switch (icon) {
    case "code": return "cat"
    case "terminal": return "desktop"
    case "shield": return "chip"
    case "sparkles": return "mug"
    case "workflow": return "disk"
    default: return icon
  }
}

export function BotAvatar({ bot }: { bot: Appearance }) {
  return <svg className="bot-avatar" data-bot-color={bot.avatarColor} viewBox="0 0 40 40"
    aria-hidden="true" strokeLinecap="round" strokeLinejoin="round">
    {portraits[presetFor(bot.avatarIcon)] ?? portraits.moyai}
  </svg>
}

function label(value: string) {
  if (value === "bot") return "Robot"
  if (value === "clip") return "Paperclip"
  if (value === "disk") return "Floppy disk"
  return value[0].toUpperCase() + value.slice(1)
}

export function BotAvatarPicker({ bot, onChange }: { bot: Appearance; onChange: (next: Appearance) => void }) {
  const selected = presetFor(bot.avatarIcon)
  return <div className="bot-appearance">
    <div className="bot-portraits" role="radiogroup" aria-label="Avatar">
      {botAvatarPresets.map(icon => (
        <label key={icon} title={label(icon)}>
          <input type="radio" name="avatar" value={icon} aria-label={label(icon)}
            checked={selected === icon} onChange={() => onChange({ avatarIcon: icon, avatarColor: bot.avatarColor })} />
          <BotAvatar bot={{ avatarIcon: icon, avatarColor: selected === icon ? bot.avatarColor : "original" }} />
        </label>
      ))}
    </div>
    <div className="bot-colors" role="radiogroup" aria-label="Avatar color">
      {botAvatarColors.map(color => (
        <label key={color} title={label(color)}>
          <input type="radio" name="color" value={color} aria-label={label(color)}
            checked={color === bot.avatarColor} onChange={() => onChange({ avatarIcon: bot.avatarIcon, avatarColor: color })} />
          <span data-bot-color={color}>{color === "original" ? "Original" : null}
            {color === bot.avatarColor && <Check size={14} aria-hidden="true" />}
          </span>
        </label>
      ))}
    </div>
  </div>
}
