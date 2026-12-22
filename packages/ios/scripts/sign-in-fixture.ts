// Seals cookies with the server's code so the iOS tests can check they open them the same way.
// Run from the repository root: node --import tsx packages/ios/scripts/sign-in-fixture.ts > packages/ios/MoyaiTests/sign-in-fixture.json
import { desktopKeyPair, sealSignIn } from "../../shared/src/desktop-sign-in"

const recipient = desktopKeyPair()
const state = "ios-fixture-state-0123456789abcdef0123456789"
const cookies = [{ name: "__Host-moyai_session", value: "session-value" }, { name: "CF_Authorization", value: "a.eyJleHAiOjE5MDAwMDAwMDB9.c" }]
const privateKey = recipient.privateKey.export({ format: "jwk" }).d
console.log(JSON.stringify({ privateKey, state, cookies, sealed: sealSignIn(cookies, recipient.publicKey, state) }, null, 2))
