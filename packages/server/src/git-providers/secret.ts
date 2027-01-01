import { timingSafeEqual } from "node:crypto"

/** Constant-time string comparison for webhook secrets and signatures. */
export function equalSecret(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual)
  const expectedBytes = Buffer.from(expected)
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes)
}
