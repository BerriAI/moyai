#!/usr/bin/env node
// Holds the files in size-ceilings.json at or below their recorded line count.
// They hold most of the tangle the core + durable project (#2114) is moving
// out, so they may only shrink. Run from anywhere: node scripts/check-size-ceilings.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const root = join(scriptsDir, '..')
const configPath = 'scripts/size-ceilings.json'
const ceilings = JSON.parse(readFileSync(join(root, configPath), 'utf8'))

function countLines(text) {
  if (text === '') return 0
  const newlines = text.split('\n').length - 1
  return text.endsWith('\n') ? newlines : newlines + 1
}

const failures = []
for (const [file, ceiling] of Object.entries(ceilings)) {
  if (!Number.isInteger(ceiling) || ceiling < 0) {
    failures.push(`${file}: the ceiling in ${configPath} must be a whole number of lines, got ${JSON.stringify(ceiling)}.`)
    continue
  }
  let text
  try {
    text = readFileSync(join(root, file), 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    failures.push(`${file}: not found. If it was moved or deleted, remove its entry from ${configPath}.`)
    continue
  }
  const lines = countLines(text)
  if (lines > ceiling) {
    failures.push(
      `${file}: ${lines} lines, ${lines - ceiling} over its ceiling of ${ceiling}. ` +
        `This file may only shrink. Move code out of it into another module; do not raise the ceiling.`
    )
  } else if (lines < ceiling) {
    failures.push(
      `${file}: ${lines} lines, ${ceiling - lines} under its ceiling of ${ceiling}. ` +
        `Lower its ceiling in ${configPath} to ${lines} so the file cannot grow back.`
    )
  } else {
    console.log(`ok ${file}: ${lines} lines (ceiling ${ceiling})`)
  }
}

if (failures.length > 0) {
  console.error(`Size ceiling check failed (see #2114):\n`)
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}
