import type { BotAvatarPreset } from "@moyai/shared"
import type { ReactElement } from "react"

// The tint changes the body, leaving faces and details legible in every color.
const ink = "#292b38"
const eyes = <path stroke={ink} strokeWidth="3.4" d="M14 18v2m12-2v2" />
const smile = <path stroke={ink} strokeWidth="1.9" fill="none" d="M17 23q3 3.5 6 0" />
const loop = "M13 11v17a8 8 0 0 0 16 0V10a6 6 0 0 0-12 0v17a3 3 0 0 0 6 0V14"

export const portraits: Record<BotAvatarPreset, ReactElement> = {
  moyai: <>
    <path fill="var(--tint, #9ca8b9)" d="M10 4Q18 1 28 4l3 9-1 3 5 7-5 1 1 7-5 1q7 1 8 6H5q0-6 6-11l-6-1 2-17Z" />
    <path fill={ink} opacity=".29" d="M10 4 9 26l-4-1L7 9zm1 4 4 20 12 4-14-2 6 8H5q0-6 6-11zm4 6 16-1-1 4h-5l-2 6-2-6Z" />
    <path fill="#fff" opacity=".43" d="M10 4q8-3 18 0l1 3q-11-1-17 1zm3 7q10-3 17 0l1 3H14zm10 4h3l4 8h-8Z" />
    <path stroke={ink} strokeWidth="2.8" d="M18 17v2m10-2v1.5" />
    <path fill="none" stroke={ink} strokeWidth="1.9" d="M20 26q4 3.5 8 0" />
  </>,
  desktop: <>
    <rect x="5" y="3" width="30" height="31" rx="5" fill="var(--tint, #dbceb5)" />
    <path fill={ink} opacity=".22" d="M32 4q3 1 3 5v20q0 5-5 5H10q-4 0-5-4h22q5 0 5-5Z" />
    <rect x="9" y="7" width="22" height="17" rx="4" fill="#384351" />
    <path fill="none" stroke="#b6fbef" strokeWidth="2.4" d="M15 12v2m10-2v2m-9 3q4 5 8 0" />
    <path stroke={ink} strokeWidth="1.8" d="M21 27h8" />
    <circle cx="11" cy="27" r="1.3" fill="#509965" />
    <path fill="#aca79f" d="M6 33h28l3 4H3Z" />
  </>,
  clip: <g transform="rotate(23 20 20)">
    <g fill="none">
      <path d={loop} stroke="#667187" strokeWidth="5" />
      <path d={loop} stroke="var(--tint, #c2d5ed)" strokeWidth="3.5" />
    </g>
    <g fill="white" stroke="#697387"><circle cx="15" cy="13" r="5" /><circle cx="24" cy="13" r="5" /></g>
    <path stroke={ink} strokeWidth="3.6" d="M15 13v1m8-1v1" />
  </g>,
  chip: <g transform="rotate(-9 20 20)">
    <path stroke="#9196a8" strokeWidth="3.4" d="M13 4v32m7-32v32m7-32v32M4 13h32M4 20h32M4 27h32" />
    <rect x="7" y="7" width="26" height="26" rx="5" fill="var(--tint, #77cbb3)" />
    <path fill={ink} opacity=".18" d="M30 7q3 1 3 5v16q0 5-5 5H12q-4 0-5-4h18q5 0 5-5Z" />
    <circle cx="12" cy="12" r="1.7" fill="#fff" opacity=".8" />
    {eyes}{smile}
  </g>,
  bug: <>
    <path stroke="#858997" strokeWidth="2.8" fill="none" d="M15 12 10 4m15 8 5-8M8 20l-5-3m5 8-5 1m7 4-4 5m26-15 5-3m-5 8 5 1m-7 4 4 5" />
    <ellipse cx="20" cy="23" rx="14" ry="14" fill="var(--tint, #ef7560)" />
    <path fill={ink} opacity=".8" d="M7 20q1-13 13-13t13 13q-13 4-26 0" />
    <g fill="#fff"><circle cx="15" cy="15" r="4" /><circle cx="25" cy="15" r="4" /></g>
    <path stroke={ink} strokeWidth="4" d="M16 15h.1m8 0h.1M13 27h.1M27 27h.1" />
    <path stroke={ink} strokeWidth="1.8" d="M20 20v16" />
  </>,
  disk: <g transform="rotate(8 20 20)">
    <path fill="var(--tint, #a38be1)" d="M8 5h20l7 7v20q0 3-3 3H8q-3 0-3-3V8q0-3 3-3" />
    <path fill={ink} opacity=".18" d="M32 9l3 3v20q0 3-3 3H8q-3 0-3-3h24q3 0 3-3Z" />
    <path fill="#565674" d="M11 5h16v9q0 2-2 2H13q-2 0-2-2Z" />
    <path fill="#dbdce9" d="M20 5h5v8h-5Z" />
    <path fill="#fff7e6" d="M10 35V22q0-2 2-2h16q2 0 2 2v13Z" />
    <g transform="translate(4 11) scale(.8)">{eyes}{smile}</g>
  </g>,
  duck: <>
    <path fill="var(--tint, #f7ca54)" d="M10 21C1 14 6 4 15 4q11 0 10 14 6 3 12-2 1 19-17 19C2 35 1 25 10 21" />
    <path fill={ink} opacity=".15" d="M14 23q9 4 16 0-6 12-16 0" />
    <path fill="#ec8541" d="M2 14q6 1 10 0l-1 4q-8 2-9-4" />
    <circle cx="13" cy="12" r="2.6" fill={ink} />
    <circle cx="12" cy="11" r=".8" fill="white" />
  </>,
  cat: <>
    <path fill="var(--tint, #efa670)" d="M6 16 7 4q6 1 9 6h8q3-5 9-6l1 12q6 15-14 15T6 16" />
    <path stroke={ink} opacity=".28" strokeWidth="2.6" d="M17 11v2m6-2v2M5 21l4 1m22 0 4-1" />
    {eyes}
    <path stroke={ink} strokeWidth="2" d="M19 21h2" />
    <path fill="#8999b0" d="M6 26q0-2 2-2h24q2 0 2 2l-2 10H8Z" />
    <circle cx="20" cy="30" r="2" fill="#eff3ff" />
    <path stroke="#666f86" strokeWidth="2.8" d="M4 36h32" />
  </>,
  mug: <>
    <path fill="none" stroke="#9fa5ae" strokeWidth="2.3" d="M13 10c-6-3 3-4 0-8m9 8c-5-3 3-4 0-8" />
    <path fill="none" stroke="var(--tint, #dc9060)" strokeWidth="4" d="M28 16c13-4 12 12-1 11" />
    <path fill="var(--tint, #dc9060)" d="M4 15h26q0 21-13 21T4 15" />
    <ellipse cx="17" cy="15" rx="13" ry="3" fill="var(--tint, #dc9060)" />
    <ellipse cx="17" cy="15" rx="10" ry="1.7" fill="#5a3b32" />
    <g transform="translate(-3 5)">{eyes}{smile}</g>
  </>,
  bot: <>
    <path stroke="#848ca4" strokeWidth="3" d="M20 5v7M3 20v6m34-6v6m-23 6v4m12-4v4" />
    <circle cx="20" cy="5" r="3.5" fill="#f7ae5d" />
    <path fill="var(--tint, #95b5ed)" d="M4 25Q4 10 20 10t16 15q0 9-16 9T4 25" />
    <rect x="8" y="17" width="24" height="13" rx="6.5" fill="#303951" />
    <path stroke="#b3f4ea" strokeWidth="3" d="M14 22v3m12-3v3" />
    <path stroke="#b3f4ea" strokeWidth="1.6" fill="none" d="M18 25q2 2 4 0" />
  </>,
  handheld: <g transform="rotate(-10 20 20)">
    <rect x="1" y="8" width="38" height="24" rx="9" fill="var(--tint, #b298ef)" />
    <path fill={ink} opacity=".18" d="M1 22q2 6 9 6h20q7 0 9-6 0 10-9 10H10q-9 0-9-10" />
    <rect x="11" y="12" width="18" height="14" rx="2" fill="#c5dc8b" stroke="#4d5063" strokeWidth="2" />
    <path stroke={ink} strokeWidth="2.3" d="M4 19h5m-2.5-2.5v5M17 17v2m6-2v2m-4 3h2" />
    <path stroke="#aa315e" strokeWidth="3" d="M32 21h.1m2.9-4h.1" />
  </g>,
  penguin: <>
    <path fill="var(--tint, #53617b)" d="M7 18q0-15 13-15t13 15q10 14 0 10-2 8-13 8T7 28q-10 4 0-10" />
    <path fill="#fff6e1" d="M20 14c-7-9-13 0-9 7q-7 13 9 13t9-13c4-7-2-16-9-7" />
    <path stroke={ink} strokeWidth="3.5" d="M15 17v1m10-1v1" />
    <path fill="#eda443" d="M16 21q4-4 8 0-4 6-8 0M8 36q3-7 10-2-3 5-10 2m14-2q7-5 10 2-7 3-10-2" />
  </>,
}
