import type { BotAvatarPreset } from "@moyai/shared"
import type { ReactElement } from "react"

const eyes = <g fill="#27262d"><ellipse cx="13" cy="23" rx="1.9" ry="2.5" /><ellipse cx="27" cy="23" rx="1.9" ry="2.5" /></g>
const cheeks = <path stroke="#ed8d83" strokeWidth="3" d="M8 27h2m20 0h2" />
const smile = <path fill="none" stroke="#27262d" strokeWidth="1.8" d="M17 26q3 4 6 0" />

export const portraits: Record<BotAvatarPreset, ReactElement> = {
  bot: <>
    <path stroke="var(--shade, #8190ac)" strokeWidth="3" d="M20 7v6M3 20v7m34-7v7" />
    <circle cx="20" cy="6" r="3.5" fill="#f7ae5d" />
    <rect x="4" y="10" width="32" height="25" rx="10" fill="var(--tint, #c0d6ff)" stroke="var(--shade, #839dcc)" />
    <rect x="7" y="15" width="26" height="16" rx="7" fill="#333b58" />
    <path stroke="#b3f4ea" strokeWidth="3" d="M14 21v4m12-4v4" />
    <path stroke="#b3f4ea" strokeWidth="1.6" fill="none" d="M18 25q2 2 4 0" />
  </>,
  fox: <>
    <path fill="var(--tint, #f39550)" stroke="var(--shade, #b86537)" d="M5 18Q3 10 5 4q6 1 11 7h8q5-6 11-7 2 6 0 14l3 9q-7 9-18 9T2 27Z" />
    <path fill="var(--shade, #753f35)" d="m7 8 6 4-5 4zm26 0-6 4 5 4z" />
    <path fill="#fff1d7" d="M3 26q9-4 17 2 8-6 17-2-4 9-17 10Q7 35 3 26" />
    {eyes}
    <path fill="#35272b" d="M17 27q3-1 6 0 0 3-3 3t-3-3" />
  </>,
  owl: <>
    <path fill="var(--tint, #5caca2)" stroke="var(--shade, #37776f)" d="M4 6q8 1 11 4a21 21 0 0 1 10 0q3-3 11-4l-1 10Q42 36 20 37-2 36 5 16Z" />
    <path fill="#fdf1d7" d="M20 17c-6-7-15-3-15 6q0 10 15 12 15-2 15-12c0-9-9-13-15-6" />
    <g fill="#25343a"><circle cx="13" cy="22" r="4.5" /><circle cx="27" cy="22" r="4.5" /></g>
    <path stroke="#fff" strokeWidth="2.5" d="M12 21h.1M26 21h.1" />
    <path fill="#ed9848" d="m16 26 4-2 4 2-4 5z" />
  </>,
  frog: <>
    <path fill="var(--tint, #91ca73)" stroke="var(--shade, #55904d)" d="M4 18C1 7 13 3 18 12h4C27 3 39 7 36 18q12 18-16 18T4 18" />
    <path fill="var(--highlight, #dcf1b3)" d="M5 30q15-8 30 0-3 6-15 6T5 30" />
    <g fill="#fff9e6"><circle cx="11" cy="15" r="5.5" /><circle cx="29" cy="15" r="5.5" /></g>
    <g fill="#25302a"><circle cx="12" cy="15" r="2.6" /><circle cx="28" cy="15" r="2.6" /></g>
    <path stroke="#25302a" strokeWidth="1.8" fill="none" d="M15 23q5 4 10 0" />
    {cheeks}
  </>,
  rabbit: <>
    <path fill="var(--tint, #fff3e7)" stroke="var(--shade, #be9b93)" d="M10 16C1-2 17-4 18 14h4C23-4 39-2 30 16q6 3 6 10 0 11-16 11T4 26q0-7 6-10Z" />
    <path stroke="#f59e9d" strokeWidth="3.5" d="m11 7 3 7m15-7-3 7" />
    {eyes}{cheeks}
    <path fill="none" stroke="#613f3d" strokeWidth="1.7" d="M16 28q2 2 4-1 2 3 4 1" />
    <path stroke="#de837e" strokeWidth="3" d="M19 25h2" />
  </>,
  penguin: <>
    <path fill="var(--tint, #475773)" stroke="var(--shade, #70829b)" d="M4 23Q5 5 20 5t16 18q1 14-16 14T4 23Z" />
    <path fill="#edf6ff" d="M20 18C11 8 6 19 6 25q0 10 14 10t14-10c0-6-5-17-14-7" />
    {eyes}
    <path fill="#efa737" d="M15 27q5-6 10 0-5 6-10 0" />
  </>,
  cat: <>
    <path fill="var(--tint, #b5a3e0)" stroke="var(--shade, #8372b6)" d="M5 18V5q5 0 11 6h8q6-6 11-6v13q9 18-15 18T5 18Z" />
    <path fill="#f6c4c1" d="m8 10 5 3-5 4zm24 0-5 3 5 4z" />
    <path stroke="var(--shade, #8770b6)" strokeWidth="2.5" d="M17 12v3m6-3v3" />
    {eyes}
    <path fill="none" stroke="#3c3051" strokeWidth="1.8" d="M16 27q2 3 4-1 2 4 4 1M2 25l6 1m-6 4 6-1m30-4-6 1m6 4-6-1" />
  </>,
  bear: <>
    <g fill="var(--tint, #c99064)" stroke="var(--shade, #905f43)"><circle cx="9" cy="13" r="6.5" /><circle cx="31" cy="13" r="6.5" /></g>
    <g fill="var(--shade, #855545)"><circle cx="9" cy="13" r="3.5" /><circle cx="31" cy="13" r="3.5" /></g>
    <path fill="var(--tint, #d49a69)" stroke="var(--shade, #905f43)" d="M4 25Q5 10 20 10t16 15q0 11-16 11T4 25Z" />
    {eyes}
    <ellipse cx="20" cy="28" rx="6" ry="5" fill="#ffe3b7" />
    <path fill="#45302c" d="M17 26q3-2 6 0 0 3-3 3t-3-3" />
  </>,
  chick: <>
    <path fill="var(--tint, #ffda6f)" stroke="var(--shade, #d89c36)" d="M17 10q-6-8 3-2 6-9 5 2 11 3 12 16 0 10-17 10T3 26Q4 13 17 10Z" />
    {eyes}{cheeks}
    <path fill="#e37c34" d="M15 26q5-7 10 0-5 6-10 0" />
  </>,
  axolotl: <>
    <path fill="none" stroke="var(--shade, #df6880)" strokeWidth="5" d="m9 17-5-6m3 10-4-1m6 5-5 4m27-12 5-6m-3 10 4-1m-6 5 5 4" />
    <path fill="var(--tint, #ffb8c6)" stroke="var(--shade, #d97790)" d="M6 23Q6 9 20 9t14 14q0 12-14 12T6 23Z" />
    {eyes}{smile}
  </>,
  mushroom: <>
    <path fill="#ffebd1" stroke="#ad8353" d="M10 20h20l2 8q1 9-12 9T8 28Z" />
    <g transform="translate(0 4)">{eyes}{smile}</g>
    <path fill="var(--tint, #eb6756)" stroke="var(--shade, #b84338)" d="M2 18Q5 4 20 4t18 14q1 5-18 5T2 18Z" />
    <g fill="#fff3dd"><circle cx="10" cy="16" r="3" /><circle cx="21" cy="10" r="4" /><circle cx="31" cy="16" r="2.5" /></g>
  </>,
  moyai: <>
    <path fill="var(--tint, #9faab6)" stroke="var(--shade, #697586)" d="M7 15 9 6l18-2 5 4 1 20-5 8-16 1-5-6Z" />
    <path fill="var(--highlight, #bdc7d0)" d="M9 7 27 5l1 11-21 1ZM10 30l19-1-2 6-15 1Z" />
    <path stroke="#39424d" strokeWidth="3" d="M10 18h6m6 0h6" />
    <path fill="#dae1e6" d="M17 15h4l2 11h-9z" />
    <path stroke="#39424d" strokeWidth="2" fill="none" d="M15 30q4 2 8 0" />
  </>,
}
