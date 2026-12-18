import { botAvatarColors, botAvatarPresets, type Bot, type BotAvatarPreset } from "@moyai/shared"
import { Check } from "lucide-react"
import { portraits } from "./botPortraits"

type Appearance = Pick<Bot, "avatarIcon" | "avatarColor">

// Display the original template icons as portraits without rewriting saved bots.
function presetFor(icon: Bot["avatarIcon"]): BotAvatarPreset {
  switch (icon) {
    case "code": return "fox"
    case "shield": return "owl"
    case "terminal": return "frog"
    case "sparkles": return "rabbit"
    case "workflow": return "penguin"
    default: return icon
  }
}

export function BotAvatar({ bot }: { bot: Appearance }) {
  const src = portraits[presetFor(bot.avatarIcon)] ?? portraits.moyai
  return <span className="bot-avatar" data-bot-color={bot.avatarColor} aria-hidden="true">
    <img src={src} alt="" draggable={false} decoding="async" />
  </span>
}

export async function downloadBotAvatar(bot: Appearance, tint: string) {
  const image = new Image()
  image.src = portraits[presetFor(bot.avatarIcon)] ?? portraits.moyai
  await image.decode()
  const canvas = document.createElement("canvas")
  const size = 512
  canvas.width = canvas.height = size
  const context = canvas.getContext("2d")
  if (!context) throw new Error("Could not create avatar image.")
  const inset = tint ? 48 : 0
  if (tint) {
    context.fillStyle = tint
    context.fillRect(0, 0, size, size)
  }
  const scale = (size - 2 * inset) / Math.max(image.naturalWidth, image.naturalHeight)
  const width = image.naturalWidth * scale
  const height = image.naturalHeight * scale
  context.drawImage(image, (size - width) / 2, (size - height) / 2, width, height)
  const link = document.createElement("a")
  link.href = canvas.toDataURL("image/png")
  link.download = "moyai-bot-avatar.png"
  link.click()
}

function label(value: string) {
  return value === "bot" ? "Robot" : value[0].toUpperCase() + value.slice(1)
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
