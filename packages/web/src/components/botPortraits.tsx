import type { BotAvatarPreset } from "@moyai/shared"
import axolotl from "../assets/bots/axolotl.webp"
import bear from "../assets/bots/bear.webp"
import bot from "../assets/bots/bot.webp"
import cat from "../assets/bots/cat.webp"
import chick from "../assets/bots/chick.webp"
import fox from "../assets/bots/fox.webp"
import frog from "../assets/bots/frog.webp"
import moyai from "../assets/bots/moyai.webp"
import mushroom from "../assets/bots/mushroom.webp"
import owl from "../assets/bots/owl.webp"
import penguin from "../assets/bots/penguin.webp"
import rabbit from "../assets/bots/rabbit.webp"

export const portraits: Record<BotAvatarPreset, string> = {
  moyai, bot, fox, owl, frog, rabbit, penguin, cat, bear, chick, axolotl, mushroom,
}
