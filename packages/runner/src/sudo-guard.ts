import { execFileSync } from "node:child_process"

export type SudoExec = (file: string, args: string[]) => boolean

const defaultExec: SudoExec = (file, args) => {
  try {
    execFileSync(file, args, { stdio: "ignore", timeout: 15_000 })
    return true
  } catch {
    return false
  }
}

// Removes the image's sudo access while the baked-in passwordless rule still
// works, so a blueprint's allowSudo: false holds on images the server does
// not build (bring-your-own images included).
const disableScript =
  'rm -rf /etc/sudoers.d/* 2>/dev/null; for bin in /usr/bin/sudo /bin/sudo /usr/local/bin/sudo; do [ -e "$bin" ] && chmod u-s "$bin"; done; true'

// Standard absolute paths are checked first so a custom PATH cannot hide a
// setuid sudo binary, followed by a bare PATH lookup for non-standard images.
const SUDO_CANDIDATES = ["/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo", "sudo"] as const

/**
 * Enforce MOYAI_ALLOW_SUDO=false before any user code runs. The blueprint
 * promised no privilege escalation, but the image may grant passwordless sudo
 * on its own, so the runner strips sudo and then proves escalation now fails.
 * Throws when sudo still elevates (including command-specific NOPASSWD rules),
 * so the sandbox fails closed instead of running with more privilege than the
 * plugin declared.
 */
export function enforceSudoPolicy(
  env: NodeJS.ProcessEnv = process.env,
  exec: SudoExec = defaultExec,
  candidates: readonly string[] = SUDO_CANDIDATES,
): void {
  if (env.MOYAI_ALLOW_SUDO !== "false") return
  // Root does not need sudo to elevate; runAsRoot is governed separately.
  if (typeof process.getuid === "function" && process.getuid() === 0) return
  // Uses the still-active passwordless grant to revoke itself. Failure here is
  // fine: it means sudo is absent or already cannot elevate.
  for (const bin of candidates) {
    exec(bin, ["-n", "/bin/sh", "-c", disableScript])
  }
  for (const bin of candidates) {
    if (exec(bin, ["-n", "true"]) || exec(bin, ["-n", "-l"])) {
      throw new Error(
        `MOYAI_ALLOW_SUDO=false but ${bin} can still elevate in this image; refusing to start the sandbox runner.`,
      )
    }
  }
}
