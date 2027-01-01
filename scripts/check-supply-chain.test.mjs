import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"
import { checkFile, checkRepo, kindOf } from "./check-supply-chain.mjs"

const D = "@sha256:" + "a".repeat(64)
const SHA = "b".repeat(40)

function rules(path, text) {
  return checkFile(path, text).findings.map((f) => `${f.line}:${f.rule}`)
}

describe("file classification", () => {
  it("recognizes the checked file kinds", () => {
    assert.equal(kindOf("Dockerfile"), "dockerfile")
    assert.equal(kindOf("sandboxes/x/Dockerfile"), "dockerfile")
    assert.equal(kindOf("build/app.Dockerfile"), "dockerfile")
    assert.equal(kindOf(".github/workflows/ci.yml"), "workflow")
    assert.equal(kindOf("sandboxes/x/.github/workflows/publish.yaml"), "workflow")
    assert.equal(kindOf("scripts/install.sh"), "shell")
    assert.equal(kindOf("charts/moyai/templates/networkpolicy.yaml"), "chart")
    assert.equal(kindOf("packages/server/src/index.ts"), null)
  })
})

describe("image-digest", () => {
  it("flags unpinned FROM, syntax directive, COPY --from and RUN --mount images", () => {
    const text = [
      "# syntax=docker/dockerfile:1",
      "FROM node:22-slim AS base",
      "COPY --from=busybox:1 /bin/sh /bin/sh",
      "RUN --mount=type=bind,from=alpine:3,source=/x,target=/x true",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), ["1:image-digest", "2:image-digest", "3:image-digest", "4:image-digest"])
  })

  it("passes digest-pinned images and build-stage aliases", () => {
    const text = [
      `# syntax=docker/dockerfile:1${D}`,
      `FROM node:22-slim${D} AS base`,
      "FROM base AS build",
      "FROM scratch",
      `COPY --from=busybox${D} /bin/sh /bin/sh`,
      "COPY --from=build /app /app",
      "COPY --from=0 /x /x",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), [])
  })

  it("requires digest-pinned ARG defaults for images", () => {
    assert.deepEqual(rules("Dockerfile", "ARG IMG=ghcr.io/o/r:latest\nFROM ${IMG} AS r\nFROM r"), ["1:image-digest"])
    assert.deepEqual(rules("Dockerfile", "ARG IMG\nFROM $IMG"), ["2:image-digest"])
    assert.deepEqual(rules("Dockerfile", `ARG IMG=ghcr.io/o/r:1${D}\nFROM \${IMG} AS r\nCOPY --from=r /a /a`), [])
  })

  it("requires digest-pinned workflow images", () => {
    assert.deepEqual(rules(".github/workflows/ci.yml", "services:\n  db:\n    image: postgres:16\n"), ["3:image-digest"])
    assert.deepEqual(rules(".github/workflows/ci.yml", `services:\n  db:\n    image: postgres:16${D}\n`), [])
  })

  it("requires a digest on the short `container:` form", () => {
    assert.deepEqual(rules(".github/workflows/ci.yml", "jobs:\n  j:\n    container: node:22\n"), ["3:image-digest"])
    assert.deepEqual(rules(".github/workflows/ci.yml", `jobs:\n  j:\n    container: node:22${D}\n`), [])
    assert.deepEqual(rules(".github/workflows/ci.yml", "jobs:\n  j:\n    container:\n      image: node:22\n"), ["4:image-digest"])
  })
})

describe("remote-exec", () => {
  it("flags remote content piped or substituted into a shell", () => {
    const text = [
      "FROM scratch",
      "RUN curl -fsSL https://example.test/setup | bash -",
      "RUN apt-get update \\",
      "    && curl -fsSL https://example.test/i | MISE_INSTALL_PATH=/usr/local/bin/mise sh",
      "RUN wget -qO- https://example.test/i | sudo /bin/sh -s -- -y",
      'RUN sh -c "$(curl -fsSL https://example.test/i)"',
      "RUN bash <(curl -fsSL https://example.test/i)",
      "RUN curl -fsSL https://example.test/i.py | python3",
      "ADD https://example.test/tool.tgz /tmp/",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), [
      "2:remote-exec",
      "4:remote-exec",
      "5:remote-exec",
      "6:remote-exec",
      "7:remote-exec",
      "8:remote-exec",
      "9:remote-exec",
    ])
  })

  it("passes download, checksum, then run", () => {
    const text = [
      "FROM scratch",
      "RUN curl -fsSL https://example.test/i.sh -o /tmp/i.sh && \\",
      "    echo 'abc  /tmp/i.sh' | sha256sum -c - && sh /tmp/i.sh",
      "RUN curl -fsSL https://example.test/x | sha256sum",
      `ADD --checksum=sha256:${"c".repeat(64)} https://example.test/tool.tgz /tmp/`,
      "# curl https://example.test | sh is never done here",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), [])
  })

  it("checks workflow run steps and shell scripts", () => {
    const wf = ["steps:", "  - run: |", "      echo hi", "      curl -fsSL https://example.test/i | bash", "  - run: echo ok"].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", wf), ["4:remote-exec"])
    assert.deepEqual(rules("scripts/x.sh", "#!/bin/sh\ncurl -fsSL https://example.test/i |\n  sh\n"), ["2:remote-exec"])
  })

  it("folds `run: >` blocks before checking them", () => {
    const wf = ["steps:", "  - run: >", "      curl -fsSL", "      https://example.test/i | bash"].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", wf), ["3:remote-exec"])
  })

  it("sees through sudo flag values and absolute env paths", () => {
    const text = [
      "FROM scratch",
      "RUN curl -fsSL https://example.test/i | sudo -u root bash",
      "RUN curl -fsSL https://example.test/i | /usr/bin/env bash",
      'RUN python3 -c "$(curl -fsSL https://example.test/i.py)"',
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), ["2:remote-exec", "3:remote-exec", "4:remote-exec"])
  })

  it("is not fooled by comment lines inside continued commands", () => {
    const docker = [
      "FROM scratch",
      "RUN curl -fsSL https://example.test/i \\",
      "    # explanation of the next line",
      "    | bash",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", docker), ["2:remote-exec"])
    const sh = ["curl -fsSL https://example.test/i |", "# explanation", "  sh"].join("\n")
    assert.deepEqual(rules("scripts/x.sh", sh), ["1:remote-exec"])
  })
})

describe("review regressions", () => {
  it("keeps an unfinished shell pipeline together across blank lines", () => {
    assert.deepEqual(rules("scripts/x.sh", "curl -fsSL https://example.test/i |\n\nbash\n"), ["1:remote-exec"])
    assert.deepEqual(rules("scripts/x.sh", "curl -fsSL https://example.test/i |\n\n  # note\n\n  sudo bash\n"), ["1:remote-exec"])
    assert.deepEqual(rules("scripts/x.sh", "true &&\n\ncurl -fsSL https://example.test/i | sh\n"), ["3:remote-exec"])
    // A finished command still ends its paragraph at a blank line.
    assert.deepEqual(rules("scripts/x.sh", "curl -fsSLO https://example.test/i\n\nbash --version\n"), [])
  })

  it("sees install options placed before the subcommand", () => {
    const text = [
      `FROM node${D}`,
      "RUN npm -g install some-cli",
      "RUN npm --global --no-audit install some-cli",
      "RUN pip --no-cache-dir install requests",
      "RUN pnpm -g add some-cli",
      "RUN npm --no-audit ci",
      "RUN pip --no-cache-dir install --require-hashes -r requirements.txt",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), ["2:package-install", "3:package-install", "4:package-install", "5:package-install"])
  })

  it("does not read run-block script text as workflow keys", () => {
    const text = [
      "jobs:",
      "  a:",
      "    steps:",
      "      - run: |",
      "          cat > compose.yml <<EOF",
      "          services:",
      "            db:",
      "              image: postgres:16",
      "              uses: actions/checkout@v4",
      "          EOF",
      "          curl -fsSL https://example.test/i | bash",
      "      - uses: actions/checkout@v4",
      "    container: node:22",
    ].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", text), ["11:remote-exec", "12:action-pin", "13:image-digest"])
  })
})

describe("review regressions, second round", () => {
  const BT = "`"

  it("parses an exec-form RUN that follows BuildKit flags", () => {
    const text = `FROM node${D}\nRUN --mount=type=cache,target=/root/.npm --network=default ["npm", "install", "-g", "some-cli"]`
    assert.deepEqual(rules("Dockerfile", text), ["2:package-install"])
  })

  it("flags a saved download whose URL is on a continued line or in a variable", () => {
    assert.deepEqual(rules("Dockerfile", "FROM scratch\nRUN curl -fsSL -o t.tgz \\\n      https://example.test/t.tgz && tar -xzf t.tgz"), ["2:unverified-archive"])
    assert.deepEqual(rules("scripts/x.sh", 'curl -fsSL -o t.tgz "$URL"\ntar -xzf t.tgz\n'), ["1:unverified-archive"])
    // A download with no extraction, and an extraction with no download, still pass.
    assert.deepEqual(rules("scripts/x.sh", 'curl -fsSL -o t.json "$URL"\n\ntar -xzf local.tgz\n'), [])
  })

  it("sees tar extraction when other options come first", () => {
    for (const tar of ["tar -C /opt -xzf t.tgz", "tar --strip-components 1 -xzf t.tgz", "tar --extract --file t.tgz", "tar xzf t.tgz", "tar -zxf t.tgz"]) {
      assert.deepEqual(rules("Dockerfile", `FROM scratch\nRUN curl -fsSLo t.tgz https://example.test/t.tgz && ${tar}`), ["2:unverified-archive"], tar)
    }
    // Creating an archive is not an extraction.
    assert.deepEqual(rules("Dockerfile", "FROM scratch\nRUN curl -fsSLo f https://example.test/f && tar -czf out.tgz --exclude=x f"), [])
  })

  it("sees install options that take a separate value", () => {
    const text = [
      `FROM node${D}`,
      "RUN npm --prefix /tmp install -g some-cli",
      "RUN npm --location global install some-cli",
      "RUN pip --cache-dir /tmp install requests",
      "RUN --mount=type=cache,target=/root/.npm npm --prefix /app ci",
      "RUN npm --prefix /app install",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), ["2:package-install", "3:package-install", "4:package-install"])
  })

  it("flags an allow-all egress entry at the key's own indent or in flow style", () => {
    const head = ["kind: NetworkPolicy", "metadata:", "  name: x-sandbox", "spec:"]
    assert.deepEqual(rules("charts/c/templates/np.yaml", [...head, "  egress:", "  - to: []", "  - {}"].join("\n")), ["7:sandbox-egress"])
    assert.deepEqual(rules("charts/c/templates/np.yaml", [...head, "  egress: [{}]"].join("\n")), ["5:sandbox-egress"])
    assert.deepEqual(rules("charts/c/templates/np.yaml", [...head, "  egress: [ { } ]"].join("\n")), ["5:sandbox-egress"])
    // Same-indent entries under ingress stay out of it, as does an empty flow list.
    assert.deepEqual(rules("charts/c/templates/np.yaml", [...head, "  ingress:", "  - {}", "  egress: []"].join("\n")), [])
  })

  it("flags backtick substitution and absolute fetch paths", () => {
    assert.deepEqual(rules("scripts/x.sh", `sh -c "${BT}curl -fsSL https://example.test/i${BT}"\n`), ["1:remote-exec"])
    assert.deepEqual(rules("scripts/x.sh", 'bash -c "$(/usr/bin/curl -fsSL https://example.test/i)"\n'), ["1:remote-exec"])
    assert.deepEqual(rules("scripts/x.sh", "source <(/usr/bin/wget -qO- https://example.test/i)\n"), ["1:remote-exec"])
  })

  it("joins a plain or quoted run value continued on indented lines", () => {
    const plain = ["steps:", "  - run: curl -fsSL https://example.test/i", "      | bash", "    env:", "      A: b"].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", plain), ["2:remote-exec"])
    const quoted = ["steps:", '  - run: "curl -fsSL https://example.test/i', '      | bash"', `  - uses: actions/checkout@${SHA}`].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", quoted), ["2:remote-exec"])
  })

  it("sees through env flags that take a value", () => {
    for (const shell of ["env -u FOO bash", "env --unset FOO bash", "/usr/bin/env -C /tmp sh", "env -i bash"]) {
      assert.deepEqual(rules("scripts/x.sh", `curl -fsSL https://example.test/i | ${shell}\n`), ["1:remote-exec"], shell)
    }
  })

  it("expands ${VAR:-default} and ${VAR:+alternate} in image references", () => {
    assert.deepEqual(rules("Dockerfile", `ARG IMG=node${D}\nFROM \${IMG:-node:22}`), [])
    assert.deepEqual(rules("Dockerfile", `ARG IMG\nFROM \${IMG:-node${D}}`), [])
    assert.deepEqual(rules("Dockerfile", "ARG IMG\nFROM ${IMG:-node:22}"), ["2:image-digest"])
    assert.deepEqual(rules("Dockerfile", "ARG IMG=node:22\nFROM ${IMG:-other:1}"), ["1:image-digest"])
    assert.deepEqual(rules("Dockerfile", `ARG IMG=x\nFROM \${IMG:+node${D}}`), [])
  })

  it("resolves a commit default that names another variable", () => {
    const script = [
      `DEFAULT_COMMIT="${SHA}"`,
      'COMMIT="${COMMIT:-$DEFAULT_COMMIT}"',
      "",
      'curl -fsSL -o a.tgz "https://github.com/o/r/archive/$COMMIT.tar.gz"',
      "sha256sum -c a.tgz.sha256",
      "tar -xzf a.tgz",
    ].join("\n")
    assert.deepEqual(rules("scripts/x.sh", script), [])
    assert.deepEqual(rules("scripts/x.sh", script.replace(SHA, "v1.2.3")), ["4:mutable-download"])
  })

  it("keeps a pinned global ARG default after a bare redeclaration inside a stage", () => {
    const text = [`ARG BASE=node${D}`, "FROM ${BASE} AS one", "ARG BASE", "RUN true", "FROM ${BASE} AS two"].join("\n")
    assert.deepEqual(rules("Dockerfile", text), [])
    assert.deepEqual(rules("Dockerfile", ["ARG BASE=node:22", "FROM ${BASE} AS one", "ARG BASE", "FROM ${BASE} AS two"].join("\n")), ["1:image-digest", "1:image-digest"])
  })
})

describe("review regressions, third round", () => {
  it("sees a tar archive name attached to -f", () => {
    assert.deepEqual(rules("Dockerfile", "FROM scratch\nRUN curl -fsSLo /tmp/a.tgz https://example.test/a.tgz && tar -xzf/tmp/a.tgz"), ["2:unverified-archive"])
    // Letters after f are the file name, so creating `x.tar` is not an extraction.
    assert.deepEqual(rules("Dockerfile", "FROM scratch\nRUN curl -fsSLo f https://example.test/f && tar -cfx.tar f"), [])
  })

  it("flags only an empty entry at the outer level of a flow-style egress list", () => {
    const head = ["kind: NetworkPolicy", "metadata:", "  name: x-sandbox", "spec:"]
    const check = (egress) => rules("charts/c/templates/np.yaml", [...head, `  egress: ${egress}`].join("\n"))
    assert.deepEqual(check("[{to: [{podSelector: {}}]}]"), [])
    assert.deepEqual(check("[{to: [{podSelector: {}}]}, {}]"), ["5:sandbox-egress"])
    assert.deepEqual(check("[{ports: [{port: 53}]}, { }] # note {}"), ["5:sandbox-egress"])
    assert.deepEqual(check("[] # {}"), [])
  })

  it("accepts an empty ARG as an optional image prefix", () => {
    assert.deepEqual(rules("Dockerfile", `ARG PREFIX=\nFROM \${PREFIX}node${D}`), [])
    assert.deepEqual(rules("Dockerfile", "ARG PREFIX=\nFROM ${PREFIX}node:22"), ["1:image-digest"])
    // With a colon an empty value falls back to the default; without one it does not.
    assert.deepEqual(rules("Dockerfile", `ARG IMG=\nFROM \${IMG:-node${D}}`), [])
    assert.deepEqual(rules("Dockerfile", `ARG IMG\nFROM \${IMG-node${D}}`), [])
  })

  it("reads the real subcommand, not a script or package named install", () => {
    const text = [
      `FROM node${D}`,
      "RUN npm run install -- -g",
      "RUN npm exec install -g",
      "RUN pip download install",
      "RUN npm --prefix /tmp install -g some-cli",
      // An option value that is also a command name is not the subcommand.
      "RUN pip --cache-dir download install requests",
      "RUN npm --prefix run install -g some-cli",
      "RUN npm --prefix=run ci",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), ["5:package-install", "6:package-install", "7:package-install"])
  })

  it("scopes ARGs the way Docker does", () => {
    // A stage-local default is not visible to a later FROM; the global default is.
    const local = [`ARG BASE=node${D}`, "FROM ${BASE} AS one", "ARG BASE=node:22", "FROM ${BASE} AS two"].join("\n")
    assert.deepEqual(rules("Dockerfile", local), [])
    // Inside a stage, a bare ARG restores the global default and a valued ARG overrides it.
    const copy = [`ARG TOOLS=busybox${D}`, "FROM scratch AS one", "ARG TOOLS=busybox:1", "COPY --from=${TOOLS} /bin/sh /sh", "FROM scratch AS two", "ARG TOOLS", "COPY --from=${TOOLS} /bin/sh /sh"].join("\n")
    assert.deepEqual(rules("Dockerfile", copy), ["3:image-digest"])
  })
})

describe("unverified-archive", () => {
  it("flags a download piped into tar without a checksum in the same unit", () => {
    assert.deepEqual(rules("Dockerfile", "FROM scratch\nRUN curl -fsSL https://example.test/t.tgz | tar -xz -C /opt"), ["2:unverified-archive"])
    const wf = ["steps:", "  - run: |", "      curl -fsSL https://example.test/t.tgz | tar -xz", "  - run: sha256sum -c sums.txt"].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", wf), ["3:unverified-archive"])
    assert.deepEqual(rules("scripts/x.sh", 'curl -fsSL "$url" |\n  tar -xz -C "$dir"\n\nsha256sum -c sums\n'), ["1:unverified-archive"])
  })

  it("passes when the same unit verifies a sha256/sha512 checksum", () => {
    const wf = [
      "steps:",
      "  - run: |",
      "      curl -fsSLo t.tgz https://example.test/t.tgz",
      "      echo \"abc  t.tgz\" | sha256sum -c -",
      "      tar -xzf t.tgz",
    ].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", wf), [])
    assert.deepEqual(rules("Dockerfile", "FROM scratch\nRUN curl -fsSL https://example.test/t | tar -x && shasum -a 512 -c s"), [])
  })

  it("flags a saved download extracted without a checksum", () => {
    const wf = [
      "steps:",
      "  - run: |",
      "      curl -fsSLo t.tgz https://example.test/t.tgz",
      "      tar -xzf t.tgz",
    ].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", wf), ["3:unverified-archive"])
    assert.deepEqual(rules("Dockerfile", "FROM scratch\nRUN wget -qO t.tgz https://example.test/t.tgz && tar xzf t.tgz"), ["2:unverified-archive"])
  })
})

describe("package-install", () => {
  it("flags global installs, npx --yes and unhashed pip installs in Dockerfiles", () => {
    const text = [
      "FROM scratch",
      "RUN npm install -g --no-audit \\",
      "      some-cli@1.0.0",
      "RUN npm i some-cli --global",
      "RUN npx -y some-cli",
      "RUN pip install requests",
      "RUN python3 -m pip install -r requirements.txt",
      "RUN yarn global add some-cli",
      'RUN ["npm", "install", "-g", "some-cli@1.0.0"]',
      "RUN npm install \\",
      "    # why this tool",
      "    -g some-cli",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), [
      "2:package-install",
      "4:package-install",
      "5:package-install",
      "6:package-install",
      "7:package-install",
      "8:package-install",
      "9:package-install",
      "10:package-install",
    ])
  })

  it("passes lockfile installs and hashed pip installs", () => {
    const text = [
      "FROM scratch",
      "RUN npm ci --omit=dev && npm install --no-save left-pad && npm run build",
      "RUN pip install --require-hashes -r requirements.txt",
      "RUN python3 -m pip --version && npx tsc -p .",
    ].join("\n")
    assert.deepEqual(rules("Dockerfile", text), [])
  })
})

describe("action-pin", () => {
  it("flags tag and branch refs", () => {
    const wf = ["steps:", "  - uses: actions/checkout@v4", "  - uses: 'owner/repo/path@main'", "  - uses: docker://alpine:3"].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", wf), ["2:action-pin", "3:action-pin", "4:action-pin"])
  })

  it("passes commit SHAs, local actions and digest-pinned docker actions", () => {
    const wf = [
      "jobs:",
      `  call:\n    uses: owner/repo/.github/workflows/x.yml@${SHA}`,
      "  j:",
      "    steps:",
      `      - uses: actions/checkout@${SHA} # v4.4.0`,
      "      - uses: ./.github/actions/local",
      `      - uses: docker://alpine${D}`,
    ].join("\n")
    assert.deepEqual(rules(".github/workflows/ci.yml", wf), [])
  })
})

describe("mutable-download", () => {
  it("flags archive downloads by tag or without a following checksum", () => {
    const sh = [
      'VERSION="${VERSION:-1.2.3}"',
      "",
      'curl -fsSLo "$t" "https://github.com/o/r/archive/refs/tags/v$VERSION.tar.gz"',
      'tar -xzf "$t"',
      "",
      `curl -fsSLo "$t" "https://codeload.github.com/o/r/tar.gz/${SHA}"`,
      'tar -xzf "$t"',
    ].join("\n")
    assert.deepEqual(rules("scripts/install.sh", sh), [
      "3:unverified-archive", "3:mutable-download",
      "6:unverified-archive", "6:mutable-download",
    ])
  })

  it("passes a commit SHA (literal or variable default) followed by a checksum", () => {
    const sh = [
      `REF="\${REF:-${SHA}}"`,
      "",
      'curl -fsSLo "$t" "https://github.com/o/r/archive/$REF.tar.gz"',
      'echo "$SUM  $t" | sha256sum -c -',
      'tar -xzf "$t"',
    ].join("\n")
    assert.deepEqual(rules("scripts/install.sh", sh), [])
  })
})

describe("sandbox-egress", () => {
  const server = ["kind: NetworkPolicy", "metadata:", "  name: {{ .Release.Name }}", "spec:", "  egress:", "    - {}"]
  const sandbox = ["kind: NetworkPolicy", "metadata:", "  name: {{ .Release.Name }}-sandbox-acp", "spec:", "  egress:"]

  it("flags an allow-all rule only in the sandbox policy", () => {
    const text = [...server, "---", ...sandbox, "    - to: []", "    - {}"].join("\n")
    assert.deepEqual(rules("charts/moyai/templates/networkpolicy.yaml", text), ["14:sandbox-egress"])
  })

  it("ignores an allow-all entry under ingress", () => {
    const text = [...sandbox.slice(0, 4), "  ingress:", "    - {}", "  egress: []"].join("\n")
    assert.deepEqual(rules("charts/moyai/templates/networkpolicy.yaml", text), [])
    const flagged = [...sandbox.slice(0, 4), "  ingress:", "    - {}", "  egress:", "    - {}"].join("\n")
    assert.deepEqual(rules("charts/moyai/templates/networkpolicy.yaml", flagged), ["8:sandbox-egress"])
  })

  it("passes a configurable server default and a scoped sandbox policy", () => {
    const text = [...server, "---", ...sandbox, "    - to:", "        - podSelector: {}"].join("\n")
    assert.deepEqual(rules("charts/moyai/templates/networkpolicy.yaml", text), [])
  })
})

describe("suppression", () => {
  it("suppresses one finding with a reason and reports it", () => {
    const text = [
      "FROM scratch",
      "# supply-chain-allow: vendor installer verified out of band in release checklist",
      "RUN curl -fsSL https://example.test/i | sh",
      "RUN curl -fsSL https://example.test/j | sh",
    ].join("\n")
    const result = checkFile("Dockerfile", text)
    assert.deepEqual(result.findings.map((f) => f.line), [4])
    assert.equal(result.suppressed.length, 1)
    assert.equal(result.suppressed[0].line, 3)
    assert.match(result.suppressed[0].reason, /verified out of band/)
  })

  it("accepts a same-line comment and the // form", () => {
    const wf = "steps:\n  - uses: actions/checkout@v4 # supply-chain-allow: temporary, tracked in release notes\n"
    assert.equal(checkFile(".github/workflows/ci.yml", wf).suppressed.length, 1)
    const yaml = ["kind: NetworkPolicy", "metadata:", "  name: x-sandbox", "spec:", "  egress:", "    // supply-chain-allow: test fixture", "    - {}"].join("\n")
    assert.equal(checkFile("charts/c/templates/np.yaml", yaml).suppressed.length, 1)
  })

  it("consumes each allow comment for exactly one finding", () => {
    const one = [
      "FROM scratch",
      "# supply-chain-allow: installer reviewed by release admins",
      "RUN curl -fsSL https://example.test/i | sh && npm install -g some-cli",
    ].join("\n")
    const partial = checkFile("Dockerfile", one)
    assert.equal(partial.suppressed.length, 1)
    assert.deepEqual(partial.findings.map((f) => f.rule), ["package-install"])

    const two = [
      "FROM scratch",
      "# supply-chain-allow: installer reviewed by release admins",
      "RUN curl -fsSL https://example.test/i | sh && npm install -g some-cli # supply-chain-allow: lockfile tracked in LIT-12202",
    ].join("\n")
    const full = checkFile("Dockerfile", two)
    assert.equal(full.suppressed.length, 2)
    assert.deepEqual(full.findings, [])
  })

  it("ignores a suppression without a reason or on a code line above", () => {
    assert.equal(rules("Dockerfile", "FROM scratch\n# supply-chain-allow:\nRUN curl -fsSL https://e.test | sh").length, 1)
    const text = "FROM scratch\nRUN true # supply-chain-allow: unrelated\nRUN curl -fsSL https://e.test | sh"
    assert.equal(rules("Dockerfile", text).length, 1)
  })
})

describe("checkRepo", () => {
  it("walks the tree, skipping node_modules", () => {
    const root = mkdtempSync(join(tmpdir(), "supply-chain-"))
    const files = {
      "Dockerfile": "FROM node:22\n",
      "node_modules/x/Dockerfile": "FROM node:22\n",
      ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@${SHA}\n`,
      "docs/notes.sh": "curl https://e.test | sh\n",
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    const { findings } = checkRepo(root)
    assert.deepEqual(findings.map((f) => `${f.file}:${f.line}:${f.rule}`), ["Dockerfile:1:image-digest"])
  })
})
