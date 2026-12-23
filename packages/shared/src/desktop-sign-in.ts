import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto"
import { z } from "zod"

const SignInCookies = z.array(z.object({ name: z.string().min(1), value: z.string().min(1) }))
export type SignInCookies = z.infer<typeof SignInCookies>

const importKey = (x: string) => createPublicKey({ key: { kty: "OKP", crv: "X25519", x }, format: "jwk" })
const exportKey = (key: KeyObject) => key.export({ format: "jwk" }).x!

function secretFor(privateKey: KeyObject, peer: string, recipient: string, sender: string) {
  const shared = diffieHellman({ privateKey, publicKey: importKey(peer) })
  return Buffer.from(hkdfSync("sha256", shared, recipient + sender, "moyai-desktop-sign-in-v1", 32))
}

export function desktopKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519")
  return { publicKey: exportKey(publicKey), privateKey }
}

/**
 * Encrypts a browser's session cookies to the desktop app's one-time key. The result travels in a
 * redirect URL, so it lands in browser history, where it is useless without that key.
 */
export function sealSignIn(cookies: SignInCookies, recipient: string, state: string): string {
  const sender = desktopKeyPair()
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", secretFor(sender.privateKey, recipient, recipient, sender.publicKey), iv)
  cipher.setAAD(Buffer.from(state))
  const body = Buffer.concat([cipher.update(JSON.stringify(cookies), "utf8"), cipher.final()])
  return `${sender.publicKey}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`
}

export function openSignIn(sealed: string, recipient: ReturnType<typeof desktopKeyPair>, state: string): SignInCookies {
  const [sender, payload] = sealed.split(".")
  if (!sender || !payload) throw new Error("Malformed sign-in response")
  const bytes = Buffer.from(payload, "base64url")
  const key = secretFor(recipient.privateKey, sender, recipient.publicKey, sender)
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 })
  decipher.setAAD(Buffer.from(state))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return SignInCookies.parse(JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")))
}
