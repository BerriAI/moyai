import assert from "node:assert/strict"
import { test } from "node:test"
import { appPath, deepLinkPath, isAccessLogin, opensInBrowser, serverOrigin } from "../src/urls"

test("server addresses need HTTPS unless they are on this computer", () => {
  assert.equal(serverOrigin(" moyai.example.com/sessions/1 "), "https://moyai.example.com")
  assert.equal(serverOrigin("http://localhost:8787"), "http://localhost:8787")
  for (const input of ["http://moyai.example.com", "file:///etc/passwd", "javascript:alert(1)", "https://user:pw@moyai.example.com", ""]) {
    assert.equal(serverOrigin(input), null, input)
  }
})

test("paths and links never leave the server", () => {
  const origin = "https://moyai.example.com"
  assert.equal(appPath("/sessions/1?q=a#b", origin), "/sessions/1?q=a#b")
  for (const url of ["//evil.example", "https://evil.example/", "https://moyai.example.com.evil.example/", "javascript:alert(1)"]) {
    assert.equal(appPath(url, origin), null, url)
  }
  assert.equal(deepLinkPath("moyai://sessions/sess-1"), "/sessions/sess-1")
  for (const url of ["moyai://sessions/../settings", "moyai://settings", "https://moyai.example.com"]) assert.equal(deepLinkPath(url), null, url)
  assert.equal(opensInBrowser("file:///Applications/Calculator.app"), false)
  assert.equal(isAccessLogin("https://team.cloudflareaccess.com/cdn-cgi/access/login/moyai.example.com?kid=1"), true)
  assert.equal(isAccessLogin("https://github.com/login"), false)
})
