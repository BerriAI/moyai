import type { BotAvatarPreset } from "@moyai/shared"
import type { ReactElement } from "react"

const happyEyes = (x1: number, x2: number, y: number) =>
  <path fill="none" stroke="#27262d" strokeWidth="2" d={`M${x1 - 3} ${y}q3-3.6 6 0m${x2 - x1 - 6} 0q3-3.6 6 0`} />
const blush = (x1: number, x2: number, y: number) =>
  <g fill="#f5a3b3" opacity=".85"><ellipse cx={x1} cy={y} rx="2.5" ry="1.6" /><ellipse cx={x2} cy={y} rx="2.5" ry="1.6" /></g>
const sparkle = (x: number, y: number, s = 0.7) =>
  <path fill="#f2c14e" transform={`translate(${x} ${y}) scale(${s})`} d="M0 -3L0.8 -0.8 3 0 0.8 0.8 0 3 -0.8 0.8 -3 0 -0.8 -0.8Z" />
const smile = <path fill="none" stroke="#27262d" strokeWidth="1.8" d="M17 26q3 4 6 0" />

export const portraits: Record<BotAvatarPreset, ReactElement> = {
  bot: <>
    <ellipse cx="20" cy="23" rx="17.5" ry="5" fill="none" stroke="var(--shade, #8fa9cf)" strokeWidth="1.6" />
    <path stroke="var(--shade, #8fa9cf)" strokeWidth="2" d="M20 10V7" />
    <path fill="#f2c14e" d="M20 1 20.9 3.2 23.2 3.3 21.4 4.9 22 7.2 20 5.9 18 7.2 18.6 4.9 16.8 3.3 19.1 3.2Z" />
    <circle cx="20" cy="23" r="13" fill="var(--tint, #e3eefb)" stroke="var(--shade, #839dcc)" />
    {happyEyes(14, 26, 21.5)}
    {blush(10.5, 29.5, 26)}
    <path fill="#3f3a47" d="M16.8 25.5q3.2 1.5 6.4 0-.5 4.2-3.2 4.2t-3.2-4.2" />
    <path fill="#f49fb0" d="M18.4 28.1q1.6 1 3.2 0-.4 1.9-1.6 1.9t-1.6-1.9" />
    <path fill="none" stroke="var(--shade, #8fa9cf)" strokeWidth="1.6" d="M2.5 23a17.5 5 0 0 0 35 0" />
    {sparkle(35.5, 8, 0.8)}
  </>,
  fox: <>
    <path fill="var(--tint, #f39550)" stroke="var(--shade, #b86537)" d="M5 18Q3 10 5 4q6 1 11 7h8q5-6 11-7 2 6 0 14l3 9q-7 9-18 9T2 27Z" />
    <path fill="var(--shade, #753f35)" d="m7 8 6 4-5 4zm26 0-6 4 5 4z" />
    <path fill="#fff1d7" d="M3 26q9-4 17 2 8-6 17-2-4 9-17 10Q7 35 3 26" />
    {happyEyes(13, 27, 22.5)}
    {blush(8, 32, 27)}
    <path fill="#35272b" d="M17 27q3-1 6 0 0 3-3 3t-3-3" />
    {sparkle(34, 4)}
  </>,
  owl: <>
    <path fill="var(--tint, #5caca2)" stroke="var(--shade, #37776f)" d="M4 6q8 1 11 4a21 21 0 0 1 10 0q3-3 11-4l-1 10Q42 36 20 37-2 36 5 16Z" />
    <path fill="#fdf1d7" d="M20 17c-6-7-15-3-15 6q0 10 15 12 15-2 15-12c0-9-9-13-15-6" />
    {happyEyes(13, 27, 22.5)}
    {blush(9.5, 30.5, 27)}
    <path fill="#ed9848" d="m16 26 4-2 4 2-4 5z" />
    {sparkle(34, 5)}
  </>,
  frog: <>
    <path fill="var(--tint, #91ca73)" stroke="var(--shade, #55904d)" d="M4 18C1 7 13 3 18 12h4C27 3 39 7 36 18q12 18-16 18T4 18" />
    <path fill="var(--highlight, #dcf1b3)" d="M5 30q15-8 30 0-3 6-15 6T5 30" />
    <g fill="#fff9e6"><circle cx="11" cy="15" r="5.5" /><circle cx="29" cy="15" r="5.5" /></g>
    <path fill="none" stroke="#25302a" strokeWidth="2" d="M8.5 16q2.5-3 5 0m13 0q2.5-3 5 0" />
    <path fill="none" stroke="#25302a" strokeWidth="1.8" d="M15 23q5 4 10 0" />
    {blush(8, 32, 27)}
    {sparkle(35, 6)}
  </>,
  rabbit: <>
    <path fill="var(--tint, #fff3e7)" stroke="var(--shade, #be9b93)" d="M10 16C1-2 17-4 18 14h4C23-4 39-2 30 16q6 3 6 10 0 11-16 11T4 26q0-7 6-10Z" />
    <path stroke="#f59e9d" strokeWidth="3.5" d="m11 7 3 7m15-7-3 7" />
    {happyEyes(13, 27, 22.5)}
    {blush(8, 32, 27)}
    <path fill="none" stroke="#613f3d" strokeWidth="1.7" d="M16 28q2 2 4-1 2 3 4 1" />
    <path stroke="#de837e" strokeWidth="3" d="M19 25h2" />
    {sparkle(35, 14)}
  </>,
  penguin: <>
    <path fill="var(--tint, #475773)" stroke="var(--shade, #70829b)" d="M4 23Q5 5 20 5t16 18q1 14-16 14T4 23Z" />
    <path fill="#edf6ff" d="M20 18C11 8 6 19 6 25q0 10 14 10t14-10c0-6-5-17-14-7" />
    {happyEyes(13, 27, 23)}
    {blush(9.5, 30.5, 27.5)}
    <path fill="#efa737" d="M15 27q5-6 10 0-5 6-10 0" />
    {sparkle(34, 6)}
  </>,
  cat: <>
    <path fill="var(--tint, #b5a3e0)" stroke="var(--shade, #8372b6)" d="M5 18V5q5 0 11 6h8q6-6 11-6v13q9 18-15 18T5 18Z" />
    <path fill="#f6c4c1" d="m8 10 5 3-5 4zm24 0-5 3 5 4z" />
    <path stroke="var(--shade, #8770b6)" strokeWidth="2.5" d="M17 12v3m6-3v3" />
    {happyEyes(13, 27, 22.5)}
    {blush(10, 30, 26.5)}
    <path fill="none" stroke="#3c3051" strokeWidth="1.8" d="M16 27q2 3 4-1 2 4 4 1M2 25l6 1m-6 4 6-1m30-4-6 1m6 4-6-1" />
    {sparkle(34, 4)}
  </>,
  bear: <>
    <g fill="var(--tint, #c99064)" stroke="var(--shade, #905f43)"><circle cx="9" cy="13" r="6.5" /><circle cx="31" cy="13" r="6.5" /></g>
    <g fill="var(--shade, #855545)"><circle cx="9" cy="13" r="3.5" /><circle cx="31" cy="13" r="3.5" /></g>
    <path fill="var(--tint, #d49a69)" stroke="var(--shade, #905f43)" d="M4 25Q5 10 20 10t16 15q0 11-16 11T4 25Z" />
    {happyEyes(13, 27, 22.5)}
    {blush(9, 31, 26.5)}
    <ellipse cx="20" cy="28" rx="6" ry="5" fill="#ffe3b7" />
    <path fill="#45302c" d="M17 26q3-2 6 0 0 3-3 3t-3-3" />
    {sparkle(35, 5)}
  </>,
  chick: <>
    <path fill="var(--tint, #ffda6f)" stroke="var(--shade, #d89c36)" d="M17 10q-6-8 3-2 6-9 5 2 11 3 12 16 0 10-17 10T3 26Q4 13 17 10Z" />
    {happyEyes(13, 27, 22.5)}
    {blush(8, 32, 27)}
    <path fill="#e37c34" d="M15 26q5-7 10 0-5 6-10 0" />
    {sparkle(34, 12)}
  </>,
  axolotl: <>
    <path fill="none" stroke="var(--shade, #df6880)" strokeWidth="5" d="m9 17-5-6m3 10-4-1m6 5-5 4m27-12 5-6m-3 10 4-1m-6 5 5 4" />
    <path fill="var(--tint, #ffb8c6)" stroke="var(--shade, #d97790)" d="M6 23Q6 9 20 9t14 14q0 12-14 12T6 23Z" />
    {happyEyes(13, 27, 22.5)}
    {blush(9.5, 30.5, 27)}
    {smile}
    {sparkle(20, 4)}
  </>,
  mushroom: <>
    <path fill="#ffebd1" stroke="#ad8353" d="M10 20h20l2 8q1 9-12 9T8 28Z" />
    <g transform="translate(0 4)">{happyEyes(13, 27, 22.5)}{smile}</g>
    {blush(11, 29, 31)}
    <path fill="var(--tint, #eb6756)" stroke="var(--shade, #b84338)" d="M2 18Q5 4 20 4t18 14q1 5-18 5T2 18Z" />
    <g fill="#fff3dd"><circle cx="10" cy="16" r="3" /><circle cx="21" cy="10" r="4" /><circle cx="31" cy="16" r="2.5" /></g>
    {sparkle(36, 24)}
  </>,
  moyai: <>
    <path fill="var(--tint, #9faab6)" stroke="var(--shade, #697586)" d="M7 15 9 6l18-2 5 4 1 20-5 8-16 1-5-6Z" />
    <path fill="var(--highlight, #bdc7d0)" d="M9 7 27 5l1 11-21 1ZM10 30l19-1-2 6-15 1Z" />
    <path fill="none" stroke="#39424d" strokeWidth="2" d="M10 20q3-3.2 6 0m8 0q3-3.2 6 0" />
    <path fill="#dae1e6" d="M17 15h4l2 11h-9z" />
    {blush(11.5, 28.5, 27)}
    <path stroke="#39424d" strokeWidth="2" fill="none" d="M15 30q4 2 8 0" />
    {sparkle(35, 34)}
  </>,
}
