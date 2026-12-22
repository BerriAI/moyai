import { botAvatarColors, botAvatarPreset, botAvatarPresets, type Bot } from "@moyai/shared"
import { Check } from "lucide-react"

type Appearance = Pick<Bot, "avatarIcon" | "avatarColor">

function portraitSrc(bot: Appearance) {
  return `/bot-avatars/${botAvatarPreset(bot.avatarIcon)}.webp`
}

export function BotAvatar({ bot }: { bot: Appearance }) {
  const src = portraitSrc(bot)
  return <span className="bot-avatar" data-bot-color={bot.avatarColor} aria-hidden="true">
    <img src={src} alt="" draggable={false} decoding="async" />
  </span>
}

function label(value: string) {
  return value === "bot" ? "Robot" : value[0].toUpperCase() + value.slice(1)
}

export function BotAvatarPicker({ bot, onChange }: { bot: Appearance; onChange: (next: Appearance) => void }) {
  const selected = botAvatarPreset(bot.avatarIcon)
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
