// Generated from packages/web/src/assets/moyai-mark.png by scripts/terminal-logo.mjs.
// Two square image pixels occupy one terminal cell; keep trailing spaces for centering.
const REGULAR = [
  "       ██████████▄▄         ",
  "      ▀▀███████████▄        ",
  "     ▄  ██▀▀    ▀▀▀▀        ",
  "     ██ █▄▄▄▄▄▄  █▄▄        ",
  "    ███  ██████▄ ███▄       ",
  "    ███  ███████  ███▄      ",
  "    ███  ███████▄  ████     ",
  "    ███  ████████▄█▀▀▀▀▀    ",
  "    ███  ████████           ",
  "    ▀▀▀   ███████▀▀▀▀▀▀     ",
  "      ▄▄  ██████▄▄▄▄▄▄▄▄    ",
  "     ▄██  ▀█████████████▄   ",
  "    ▄█▀▀█▄  ▀▀▀▀█████████   ",
  "  ▄█████▄ ▀█▄▄▄             ",
  " ████████▄  ███████████▄▄▄  ",
  " █████████▄  █████████████▄ ",
  "███████████   █████████████▄",
]

const COMPACT = [
  "     ███████▄▄      ",
  "      █▀▀▀▀▀▀▀      ",
  "   ██ █▄▄▄▄ ▄▄      ",
  "   ██ █████ ▀██     ",
  "   ██ ▀█████ ███▄   ",
  "   ██  █████▀▀▀▀▀   ",
  "   ▀▀  ██████  ▄    ",
  "    ▄▄ █████▄▄▄▄▄   ",
  "   ▄██▄ ▀█████████  ",
  " ▄███▄ ▀▄▄▄         ",
  " ██████  █████████▄ ",
  "████████  █████████▄",
]

/** The shared Moyai mark, available before the app is built. */
export const mascot = (compact = false) => [...(compact ? COMPACT : REGULAR)]
