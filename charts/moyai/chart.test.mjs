import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createTlsServer } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const chartDir = fileURLToPath(new URL(".", import.meta.url))
const gatewayUrl = "https://gateway.example.test"
const pauseImage = "registry.k8s.io/pause:3.10.1@sha256:278fb9dbcca9518083ad1e11276933a2e96f23de604a3a08cc3c80002767d24c"
const pauseReference = pauseImage.split("/").slice(1).join("/")

function renderTemplate(template, sets = [], flags = []) {
  return execFileSync(
    "helm",
    ["template", "moyai", chartDir, ...(template ? ["--show-only", `templates/${template}.yaml`] : []), ...sets.flatMap((s) => ["--set", s]), ...flags],
    { encoding: "utf8" },
  )
}

function renderDeployment(sets) {
  return renderTemplate("deployment", sets)
}

it("references chart-wide registry pull secrets in the server pod spec only when configured", () => {
  assert.doesNotMatch(renderDeployment([]), /imagePullSecrets:/)
  const deployment = renderDeployment(["imagePullSecrets[0].name=regcred", "imagePullSecrets[1].name=other-regcred"])
  assert.match(deployment, /^ {6}imagePullSecrets:\n {8}- name: regcred\n {8}- name: other-regcred$/m)
})

it("renders the advertised A2A base URL only when configured", () => {
  assert.doesNotMatch(renderDeployment([]), /MOYAI_A2A_ADVERTISED_BASE_URL/)
  assert.doesNotMatch(renderDeployment(["a2a=null"]), /MOYAI_A2A_ADVERTISED_BASE_URL/)
  assert.match(renderDeployment(["a2a.advertisedBaseUrl=http://moyai.internal:8787"]),
    /name: MOYAI_A2A_ADVERTISED_BASE_URL\n\s+value: "http:\/\/moyai\.internal:8787"/)
})

it("sets the spoken Moyai voice only when configured", () => {
  assert.doesNotMatch(renderDeployment([]), /MOYAI_VOICE/)
  const deployment = renderDeployment(["voice.model=openai/tts-1-hd", "voice.name=sage"])
  assert.match(deployment, /name: MOYAI_VOICE\n\s+value: "sage"/)
  assert.match(deployment, /name: MOYAI_VOICE_MODEL\n\s+value: "openai\/tts-1-hd"/)
  assert.doesNotMatch(deployment, /MOYAI_VOICE_STYLE/)
})

it("keeps app-level settings out of the Deployment env so the admin UI owns them", () => {
  const deployment = renderDeployment(["auth.mode=accounts"])
  for (const name of [
    "MOYAI_DEFAULT_MODEL",
    "MOYAI_GATEWAY_REQUEST_TAGS_ENABLED",
    "MOYAI_GATEWAY_EXTRA_REQUEST_TAGS",
    "MOYAI_GATEWAY_LOGIN_REGISTRATION",
    "MOYAI_HINDSIGHT_MCP",
    "MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS",
    "MOYAI_OPENSANDBOX_WARM_POOL_SIZE",
    "MOYAI_OPENSANDBOX_WARM_POOL_MIN",
    "MOYAI_OPENSANDBOX_WARM_POOL_MAX",
    "MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES",
    "MOYAI_BLUEPRINT_RESOURCES",
    "MOYAI_BLUEPRINT_PREPARE_COMMANDS",
    "MOYAI_BLUEPRINT_IDLE_TIMEOUTS",
    "MOYAI_RELEASE_TASK_SANDBOXES_AFTER_TURN",
    "MOYAI_SANDBOX_IDLE_TIMEOUT_SECONDS",
    "MOYAI_CHECKPOINT_MAX_BYTES",
  ]) {
    assert.doesNotMatch(deployment, new RegExp(`name: ${name}\\b`))
  }
})

it("references an existing runner bind signing Secret only when configured", () => {
  assert.doesNotMatch(renderDeployment([]), /MOYAI_RUNNER_BIND_PRIVATE_KEY/)
  assert.match(renderDeployment(["runnerBind.existingSecret=runner-bind", "runnerBind.secretKey=signing.pem"]),
    /MOYAI_RUNNER_BIND_PRIVATE_KEY\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "runner-bind"\n\s+key: "signing.pem"/)
})

it("renders the database pool environment value only when configured", () => {
  assert.match(renderDeployment(["database.poolMax=24"]), /name: MOYAI_DATABASE_POOL_MAX\n\s+value: "24"/)
  assert.doesNotMatch(renderDeployment(["database.poolMax=null"]), /MOYAI_DATABASE_POOL_MAX/)
})

it("makes strict OpenSandbox runner identity opt-in", () => {
  const domain = "opensandbox.domain=opensandbox.example.test"
  assert.match(renderDeployment([domain]), /name: MOYAI_OPENSANDBOX_REQUIRE_RUNNER_SANDBOX_ID\n\s+value: "false"/)
  assert.match(renderDeployment([domain, "opensandbox.requireRunnerSandboxId=true"]),
    /name: MOYAI_OPENSANDBOX_REQUIRE_RUNNER_SANDBOX_ID\n\s+value: "true"/)
})

it("mounts only the configured PostgreSQL CA bundle read-only in the server", () => {
  assert.doesNotMatch(renderDeployment([]), /database-tls/)
  const sets = ["auth.mode=accounts", "database.existingSecret=moyai-db", "database.caSecretName=moyai-db"]
  assert.match(renderDeployment(sets), /items:\n\s+- key: "ca\.pem"\n\s+path: ca\.pem/)
  const deployment = renderDeployment([...sets, "database.caSecretKey=global-bundle.pem"])
  assert.match(deployment, /volumes:\n\s+- name: database-tls\n\s+secret:\n\s+secretName: "moyai-db"\n\s+items:\n\s+- key: "global-bundle\.pem"\n\s+path: ca\.pem/)
  assert.match(deployment, /volumeMounts:\n\s+- name: database-tls\n\s+mountPath: \/etc\/moyai\/database-tls\n\s+readOnly: true/)
})

describe("Moyai Helm chart node drain protection", () => {
  const serverSelector = /matchLabels:\n\s+app\.kubernetes\.io\/name: moyai\n\s+app\.kubernetes\.io\/instance: moyai\n\s+app\.kubernetes\.io\/component: server/

  it("blocks voluntary eviction of a single server without restricting its placement", () => {
    const budget = renderTemplate("poddisruptionbudget")
    assert.match(budget, /kind: PodDisruptionBudget[\s\S]+minAvailable: 1\n/)
    assert.match(budget, serverSelector)
    assert.doesNotMatch(renderDeployment([]), /topologySpreadConstraints:/)
  })

  it("allows one evacuation with multiple replicas and spreads replicas across eligible nodes", () => {
    const sets = ["auth.mode=accounts", "replicaCount=3", "storage.s3Bucket=moyai-checkpoints"]
    const budget = renderTemplate("poddisruptionbudget", sets)
    assert.match(budget, /minAvailable: 2\n/)
    assert.match(budget, serverSelector)
    const deployment = renderDeployment(sets)
    assert.match(deployment, /replicas: 3\n/)
    assert.match(deployment, /minDomains: 2\n\s+topologyKey: kubernetes\.io\/hostname\n\s+whenUnsatisfiable: DoNotSchedule\n\s+nodeTaintsPolicy: Honor/)
    assert.match(deployment, /topologyKey: topology\.kubernetes\.io\/zone\n\s+whenUnsatisfiable: ScheduleAnyway/)
    assert.equal([...deployment.matchAll(new RegExp(serverSelector, "g"))].length, 3)
  })

  it("does not create a budget for a paused release", () => {
    assert.doesNotMatch(renderTemplate(undefined, ["replicaCount=0"]), /kind: PodDisruptionBudget/)
  })
})

describe("Moyai Helm chart image wiring", () => {
  it("keeps production mode on the server instead of inheriting it in sandbox shells", () => {
    const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8")
    assert.doesNotMatch(dockerfile, /^ENV\b[^\n]*\bNODE_ENV(?:=|\s)/m)
    assert.match(dockerfile, /^CMD \["env", "NODE_ENV=production", "node", "\/app\/packages\/server\/dist\/index\.js"\]$/m)
    assert.match(renderDeployment([]), /name: NODE_ENV\n\s+value: "production"/)
  })

  it("selects the server command and passes the same image to OpenSandbox by default", () => {
    const defaults = renderDeployment([])
    const image = defaults.match(/image: "(ghcr\.io\/berriai\/moyai:[^"]+)"/)?.[1]
    assert.ok(image)
    assert.match(defaults, /command: \["node", "\/app\/packages\/server\/dist\/index\.js"\]/)
    assert.equal(defaults.match(/name: MOYAI_SANDBOX_IMAGE\n\s+value: "([^"]+)"/)?.[1], image)

    const custom = renderDeployment(["image.repository=registry.example.test/moyai", "image.tag=canary"])
    assert.match(custom, /image: "registry\.example\.test\/moyai:canary"/)
    assert.match(custom, /name: MOYAI_SANDBOX_IMAGE\n\s+value: "registry\.example\.test\/moyai:canary"/)
  })

  it("preserves explicit sandbox image overrides", () => {
    const custom = renderDeployment(["opensandbox.sandboxImage=registry.example.test/custom-sandbox:canary"])
    assert.match(custom, /image: "ghcr\.io\/berriai\/moyai:/)
    assert.match(custom, /name: MOYAI_SANDBOX_IMAGE\n\s+value: "registry\.example\.test\/custom-sandbox:canary"/)
  })

  it("uses a numeric image tag for both roles", () => {
    const numericTag = renderDeployment(["image.tag=42"])
    assert.match(numericTag, /image: "ghcr\.io\/berriai\/moyai:42"/)
    assert.match(numericTag, /name: MOYAI_SANDBOX_IMAGE\n\s+value: "ghcr\.io\/berriai\/moyai:42"/)
    assert.match(renderDeployment(["image.tag=0"]), /image: "ghcr\.io\/berriai\/moyai:0"/)
  })

  it("keeps blueprint image overrides out of the server environment", () => {
    const deployment = renderDeployment(["opensandbox.blueprintImages.portable-default=registry.example.test/runner:amd64"])
    assert.doesNotMatch(deployment, /MOYAI_BLUEPRINT_IMAGES|registry\.example\.test\/runner:amd64/)
  })
})

describe("Moyai Helm chart sandbox image pre-pull", () => {
  const enabled = "sandboxImagePrepull.enabled=true"
  const sandboxImage = deployment => deployment.match(/name: MOYAI_SANDBOX_IMAGE\n\s+value: "([^"]+)"/)?.[1]
  const initImage = daemonSet => daemonSet.match(/initContainers:\n\s+- name: sandbox-image\n\s+image: "([^"]+)"/)?.[1]
  const images = manifest => [...manifest.matchAll(/^\s+image: "([^"]+)"$/gm)].map(match => match[1])

  it("does not render a DaemonSet by default", () => {
    assert.doesNotMatch(renderTemplate(undefined), /kind: DaemonSet/)
  })

  it("renders the server without a DaemonSet when sandboxImagePrepull is absent", () => {
    const rendered = renderTemplate(undefined, ["sandboxImagePrepull=null"])
    assert.match(rendered, /kind: Deployment/)
    assert.doesNotMatch(rendered, /kind: DaemonSet/)
  })

  it("defaults to rolling updates with 25% unavailable and no surge", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [enabled])
    assert.match(rendered, /^  updateStrategy:\n    type: RollingUpdate\n    rollingUpdate:\n      maxSurge: 0\n      maxUnavailable: ("?)25%\1$/m)
  })

  it("keeps the parallel rollout default when upgrading with old values", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.updateStrategy=null"], ["--is-upgrade"])
    assert.match(rendered, /^  updateStrategy:\n    type: RollingUpdate\n    rollingUpdate:\n      maxSurge: 0\n      maxUnavailable: ("?)25%\1$/m)
  })

  it("renders custom integer and percentage rollout limits", () => {
    const integer = renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.updateStrategy.rollingUpdate.maxUnavailable=3"])
    assert.match(integer, /^      maxUnavailable: 3$/m)
    const percentage = renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.updateStrategy.rollingUpdate.maxUnavailable=50%"])
    assert.match(percentage, /^      maxUnavailable: ("?)50%\1$/m)
    const surge = renderTemplate("sandbox-image-prepull", [
      enabled, "sandboxImagePrepull.updateStrategy.rollingUpdate.maxUnavailable=0",
      "sandboxImagePrepull.updateStrategy.rollingUpdate.maxSurge=2",
    ])
    assert.match(surge, /^      maxSurge: 2\n      maxUnavailable: 0$/m)
  })

  it("omits the rolling update settings for OnDelete", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.updateStrategy.type=OnDelete"])
    assert.match(rendered, /^  updateStrategy:\n    type: OnDelete$/m)
    assert.doesNotMatch(rendered, /rollingUpdate:/)
  })

  it("rejects invalid update strategy values", () => {
    for (const [property, value] of [
      ["type", "Recreate"],
      ["rollingUpdate.maxUnavailable", "-1"],
      ["rollingUpdate.maxUnavailable", "many%"],
      ["rollingUpdate.maxUnavailable", "101%"],
      ["rollingUpdate.maxSurge", "-1"],
      ["rollingUpdate.maxSurge", "101%"],
    ]) {
      assert.throws(() => renderTemplate("sandbox-image-prepull", [enabled, `sandboxImagePrepull.updateStrategy.${property}=${value}`]),
        /values don't meet the specifications/)
    }
  })

  it("requires exactly one non-zero rolling update limit", () => {
    for (const limit of ["maxSurge=1", "maxUnavailable=0%"]) {
      assert.throws(() => renderTemplate("sandbox-image-prepull", [enabled, `sandboxImagePrepull.updateStrategy.rollingUpdate.${limit}`]),
        /exactly one of rollingUpdate\.maxUnavailable and rollingUpdate\.maxSurge must be non-zero/)
    }
  })

  it("shares the sandbox reference for a server image fallback and a digest-pinned override", () => {
    const fallback = ["image.repository=registry.example.test/moyai", "image.tag=canary"]
    const override = `opensandbox.sandboxImage=registry.example.test/runner@sha256:${"a".repeat(64)}`
    const before = renderTemplate("sandbox-image-prepull", [enabled, ...fallback])
    const after = renderTemplate("sandbox-image-prepull", [enabled, ...fallback, override])
    assert.equal(initImage(before), "registry.example.test/moyai:canary")
    assert.equal(initImage(before), sandboxImage(renderDeployment(fallback)))
    assert.equal(initImage(after), override.split("=")[1])
    assert.equal(initImage(after), sandboxImage(renderDeployment([...fallback, override])))
    assert.match(after, /kind: DaemonSet/)
    assert.match(after, /imagePullPolicy: IfNotPresent/)
    assert.equal(images(after).at(-1), pauseImage)
  })

  it("pulls the pre-pull pause container from an explicit registry mirror", () => {
    const mirror = "registry.example.test/moyai/pause:3.10.1"
    const runner = "registry.example.test/moyai/runner:canary"
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled, `sandboxImagePrepull.pauseImage=${mirror}`, `opensandbox.sandboxImage=${runner}`,
      "imagePullSecrets[0].name=regcred",
    ])
    assert.equal(initImage(rendered), runner)
    assert.match(rendered, /name: pause\n\s+image: "registry\.example\.test\/moyai\/pause:3\.10\.1"/)
    assert.match(rendered, /^ {6}imagePullSecrets:\n {8}- name: regcred$/m)
    assert.doesNotMatch(rendered, /registry\.k8s\.io/)
  })

  it("uses the global mirror for built-in images and unqualified pre-pull extras", () => {
    const sets = [
      enabled, "sandboxImagePrepull.startupTaintKey=example.com/sandbox-prepull",
      "image.tag=canary", "sandboxImagePrepull.extraImages[0]=runner:previous",
    ]
    const deployment = renderDeployment(sets)
    assert.deepEqual(images(deployment), ["ghcr.io/berriai/moyai:canary"])
    assert.equal(sandboxImage(deployment), "ghcr.io/berriai/moyai:canary")
    assert.deepEqual(images(renderTemplate("sandbox-image-prepull", sets)), [
      "runner:previous", "ghcr.io/berriai/moyai:canary", "ghcr.io/berriai/moyai:canary", pauseImage,
    ])

    const mirror = "registry.example.test/mirror"
    const mirroredSets = [...sets, `global.imageRegistry=${mirror}`]
    const mirroredDeployment = renderDeployment(mirroredSets)
    const runner = `${mirror}/berriai/moyai:canary`
    assert.deepEqual(images(mirroredDeployment), [runner])
    assert.equal(sandboxImage(mirroredDeployment), runner)
    assert.deepEqual(images(renderTemplate("sandbox-image-prepull", mirroredSets)), [
      `${mirror}/runner:previous`, runner, runner, `${mirror}/${pauseReference}`,
    ])
  })

  it("prefixes only unqualified overrides when a global mirror is configured", () => {
    const mirror = "registry.example.test"
    const digest = `sha256:${"a".repeat(64)}`
    const sets = [
      enabled, `global.imageRegistry=${mirror}`, "image.repository=custom/server", "image.tag=test",
      `opensandbox.sandboxImage=runner@${digest}`, "sandboxImagePrepull.pauseImage=custom/pause:test",
      "sandboxImagePrepull.extraImages[0]=other-registry.example.test/extra:test",
    ]
    const deployment = renderDeployment(sets)
    assert.deepEqual(images(deployment), [`${mirror}/custom/server:test`])
    assert.equal(sandboxImage(deployment), `${mirror}/runner@${digest}`)
    assert.deepEqual(images(renderTemplate("sandbox-image-prepull", sets)), [
      "other-registry.example.test/extra:test", `${mirror}/runner@${digest}`, `${mirror}/custom/pause:test`,
    ])

    const qualifiedSets = [
      ...sets, "image.repository=local-registry:5050/server",
      `opensandbox.sandboxImage=other-registry.example.test/runner@${digest}`,
      "sandboxImagePrepull.pauseImage=localhost/pause:test",
    ]
    const qualifiedDeployment = renderDeployment(qualifiedSets)
    assert.deepEqual(images(qualifiedDeployment), ["local-registry:5050/server:test"])
    assert.equal(sandboxImage(qualifiedDeployment), `other-registry.example.test/runner@${digest}`)
    assert.deepEqual(images(renderTemplate("sandbox-image-prepull", qualifiedSets)), [
      "other-registry.example.test/extra:test", `other-registry.example.test/runner@${digest}`, "localhost/pause:test",
    ])
  })

  it("mirrors legacy chart defaults carried forward by an upgrade", () => {
    const mirror = "registry.example.test"
    const sets = [
      enabled, `global.imageRegistry=${mirror}`, "image.repository=ghcr.io/berriai/moyai", "image.tag=canary",
      "sandboxImagePrepull.pauseImage=registry.k8s.io/pause:3.10.1",
    ]
    const deployment = renderTemplate("deployment", sets, ["--is-upgrade"])
    const server = `${mirror}/berriai/moyai:canary`
    assert.deepEqual(images(deployment), [server])
    assert.equal(sandboxImage(deployment), server)
    assert.deepEqual(images(renderTemplate("sandbox-image-prepull", sets, ["--is-upgrade"])), [
      server, `${mirror}/${pauseReference}`,
    ])

    const withLegacyRunner = [...sets, "opensandbox.sandboxImage=ghcr.io/berriai/moyai-runner:2.0.0"]
    const legacyRunner = `${mirror}/berriai/moyai-runner:2.0.0`
    assert.equal(sandboxImage(renderTemplate("deployment", withLegacyRunner, ["--is-upgrade"])), legacyRunner)
    assert.deepEqual(images(renderTemplate("sandbox-image-prepull", withLegacyRunner, ["--is-upgrade"])), [
      legacyRunner, `${mirror}/${pauseReference}`,
    ])
  })

  it("defaults placement to the reference sandbox NodePool when enabled bare", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [enabled])
    assert.match(rendered, /nodeSelector:\n\s+karpenter\.sh\/nodepool: opensandbox-sandboxes/)
    assert.match(rendered, /tolerations:\n\s+- key: workload\.litellm\.ai\/opensandbox\n\s+operator: Exists\n\s+effect: NoSchedule/)
  })

  it("replaces the default placement entirely once any placement value is set", () => {
    const sets = [
      ["sandboxImagePrepull.nodeSelector.pool=sandboxes"],
      ["sandboxImagePrepull.tolerations[0].key=sandbox", "sandboxImagePrepull.tolerations[0].operator=Exists"],
    ]
    for (const set of sets) {
      const rendered = renderTemplate("sandbox-image-prepull", [enabled, ...set])
      assert.doesNotMatch(rendered, /karpenter\.sh\/nodepool|workload\.litellm\.ai\/opensandbox/)
    }
  })

  it("appends the startup taint toleration to the default placement", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.startupTaintKey=example.com/sandbox-prepull"])
    assert.match(rendered, /tolerations:\n\s+- key: workload\.litellm\.ai\/opensandbox\n\s+operator: Exists\n\s+effect: NoSchedule\n\s+- key: "example\.com\/sandbox-prepull"/)
  })

  it("waits for node readiness before removing the startup taint", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.startupTaintKey=example.com/sandbox-prepull"])
    assert.match(rendered, /condition\.type === "Ready" && condition\.status === "True"/)
  })

  it("configures sandbox-node placement and keeps the pre-pull pods out of the server selector", () => {
    const daemonSet = renderTemplate("sandbox-image-prepull", [
      enabled,
      "sandboxImagePrepull.nodeSelector.pool=sandboxes",
      "sandboxImagePrepull.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].weight=1",
      "sandboxImagePrepull.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].preference.matchExpressions[0].key=pool",
      "sandboxImagePrepull.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].preference.matchExpressions[0].operator=Exists",
      "sandboxImagePrepull.tolerations[0].key=sandbox",
      "sandboxImagePrepull.tolerations[0].operator=Exists",
      "sandboxImagePrepull.priorityClassName=prepull",
      "sandboxImagePrepull.resources.requests.cpu=10m",
    ])
    assert.match(daemonSet, /nodeSelector:\n\s+pool: sandboxes/)
    assert.match(daemonSet, /affinity:\n\s+nodeAffinity:/)
    assert.match(daemonSet, /tolerations:\n\s+- key: sandbox/)
    assert.match(daemonSet, /priorityClassName: "prepull"/)
    assert.equal([...daemonSet.matchAll(/cpu: 10m/g)].length, 2)
    assert.match(daemonSet, /app\.kubernetes\.io\/component: sandbox-image-prepull/)
    assert.match(renderTemplate("service"), /app\.kubernetes\.io\/component: server/)
  })

  it("references registry pull secrets when configured", () => {
    assert.doesNotMatch(renderTemplate("sandbox-image-prepull", [enabled]), /imagePullSecrets:/)
    const daemonSet = renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.imagePullSecrets[0].name=registry-credentials"])
    assert.match(daemonSet, /imagePullSecrets:\n\s+- name: registry-credentials/)
  })

  it("inherits the chart-wide registry pull secrets unless the DaemonSet overrides them", () => {
    const sets = [enabled, "imagePullSecrets[0].name=regcred"]
    const inherited = renderTemplate("sandbox-image-prepull", sets)
    assert.match(inherited, /^ {6}imagePullSecrets:\n {8}- name: regcred$/m)
    const overridden = renderTemplate("sandbox-image-prepull", [...sets, "sandboxImagePrepull.imagePullSecrets[0].name=runner-regcred"])
    assert.match(overridden, /^ {6}imagePullSecrets:\n {8}- name: runner-regcred$/m)
    assert.doesNotMatch(overridden, /- name: regcred\b/)
  })

  it("renders no node credentials or taint helper without a startup taint key", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [enabled])
    assert.doesNotMatch(rendered, /remove-startup-taint|kind: ServiceAccount|kind: ClusterRole|serviceAccountName:/)
  })

  it("gates nodes on the startup taint using the runner image as the pull proof", () => {
    const gate = "sandboxImagePrepull.startupTaintKey=example.com/sandbox-prepull"
    const override = `opensandbox.sandboxImage=registry.example.test/runner@sha256:${"b".repeat(64)}`
    const rendered = renderTemplate("sandbox-image-prepull", [enabled, gate, override])
    // The untaint step runs on the exact runner reference, after the pre-pull step.
    assert.match(rendered, new RegExp(`- name: remove-startup-taint\\n\\s+image: "${override.split("=")[1]}"\\n\\s+imagePullPolicy: IfNotPresent`))
    assert.ok(rendered.indexOf("name: sandbox-image") < rendered.indexOf("name: remove-startup-taint"))
    // The DaemonSet tolerates the taint it removes and names the key for the helper.
    assert.match(rendered, /- key: "example\.com\/sandbox-prepull"\n\s+operator: Exists\n\s+effect: NoSchedule/)
    assert.match(rendered, /name: STARTUP_TAINT_KEY\n\s+value: "example\.com\/sandbox-prepull"/)
    assert.match(rendered, /name: NODE_NAME\n\s+valueFrom:\n\s+fieldRef:\n\s+fieldPath: spec\.nodeName/)
    // Credentials: projected token only, bound to get/patch on nodes.
    assert.match(rendered, /serviceAccountName: moyai-sandbox-prepull\n\s+automountServiceAccountToken: false/)
    assert.match(rendered, /kind: ClusterRole[\s\S]+resources: \["nodes"\]\n\s+verbs: \["get", "patch"\]/)
    assert.match(rendered, /kind: ClusterRoleBinding[\s\S]+- kind: ServiceAccount\n\s+name: moyai-sandbox-prepull/)
    assert.match(rendered, /projected:\n\s+sources:\n\s+- serviceAccountToken:/)
  })

  it("keeps operator tolerations alongside the startup taint toleration", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled,
      "sandboxImagePrepull.startupTaintKey=example.com/sandbox-prepull",
      "sandboxImagePrepull.tolerations[0].key=sandbox",
      "sandboxImagePrepull.tolerations[0].operator=Exists",
    ])
    assert.match(rendered, /tolerations:\n\s+- key: sandbox\n\s+operator: Exists\n\s+- key: "example\.com\/sandbox-prepull"/)
  })

  it("caches extra images before the runner image and the taint removal", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled,
      "sandboxImagePrepull.startupTaintKey=example.com/sandbox-prepull",
      `sandboxImagePrepull.extraImages[0]=registry.example.test/runner@sha256:${"c".repeat(64)}`,
    ])
    assert.match(rendered, new RegExp(`- name: extra-image-0\\n\\s+image: "registry.example.test/runner@sha256:${"c".repeat(64)}"\\n\\s+imagePullPolicy: IfNotPresent\\n\\s+command: \\["/bin/true"\\]`))
    assert.ok(rendered.indexOf("name: extra-image-0") < rendered.indexOf("name: sandbox-image"))
    assert.ok(rendered.indexOf("name: sandbox-image") < rendered.indexOf("name: remove-startup-taint"))
  })
})

describe("Moyai Helm chart sandbox image pre-pull pools", () => {
  const enabled = "sandboxImagePrepull.enabled=true"
  const pools = [
    "sandboxImagePrepull.pools[0].name=amd64",
    "sandboxImagePrepull.pools[0].nodeSelector.pool=sandboxes-amd64",
    "sandboxImagePrepull.pools[1].name=arm64",
    "sandboxImagePrepull.pools[1].nodeSelector.pool=sandboxes-arm64",
    "sandboxImagePrepull.pools[1].images[0]=registry.example.test/runner:arm64",
  ]

  it("renders one DaemonSet per pool with its own placement, images, and selector", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [enabled, ...pools])
    assert.equal([...rendered.matchAll(/kind: DaemonSet/g)].length, 2)
    assert.match(rendered, /name: moyai-sandbox-prepull-amd64/)
    assert.match(rendered, /name: moyai-sandbox-prepull-arm64/)
    assert.match(rendered, /nodeSelector:\n\s+pool: sandboxes-amd64/)
    assert.match(rendered, /nodeSelector:\n\s+pool: sandboxes-arm64/)
    assert.doesNotMatch(rendered, /karpenter\.sh\/nodepool|workload\.litellm\.ai\/opensandbox/)
    // A pool without images caches the chart sandbox image; one with images uses its own list.
    assert.match(rendered, /- name: sandbox-image\n\s+image: "ghcr\.io\/berriai\/moyai:[^"]+"/)
    assert.match(rendered, /- name: sandbox-image\n\s+image: "registry\.example\.test\/runner:arm64"/)
    // Each DaemonSet selects only its own pods.
    assert.match(rendered, /app\.kubernetes\.io\/component: sandbox-image-prepull-amd64/)
    assert.match(rendered, /app\.kubernetes\.io\/component: sandbox-image-prepull-arm64/)
    assert.doesNotMatch(rendered, /app\.kubernetes\.io\/component: sandbox-image-prepull\n/)
  })

  it("caches a pool's images in order with the last as the runner image", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled,
      "sandboxImagePrepull.pools[0].name=amd64",
      "sandboxImagePrepull.pools[0].images[0]=registry.example.test/outgoing:previous",
      "sandboxImagePrepull.pools[0].images[1]=registry.example.test/runner:next",
    ])
    assert.match(rendered, /- name: extra-image-0\n\s+image: "registry\.example\.test\/outgoing:previous"/)
    assert.match(rendered, /- name: sandbox-image\n\s+image: "registry\.example\.test\/runner:next"/)
    assert.ok(rendered.indexOf("name: extra-image-0") < rendered.indexOf("name: sandbox-image"))
  })

  it("uses the global mirror for unqualified pool images and preserves qualified overrides", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled, ...pools,
      "global.imageRegistry=mirror.example.test/cache",
      "sandboxImagePrepull.pools[1].images[1]=team/runner:next",
      "sandboxImagePrepull.pools[1].startupTaintKey=example.com/arm64-prepull",
    ])
    assert.deepEqual([...rendered.matchAll(/^\s+image: "([^"]+)"$/gm)].map(match => match[1]), [
      "mirror.example.test/cache/berriai/moyai:2.0.0", `mirror.example.test/cache/${pauseReference}`,
      "registry.example.test/runner:arm64", "mirror.example.test/cache/team/runner:next",
      "mirror.example.test/cache/team/runner:next", `mirror.example.test/cache/${pauseReference}`,
    ])
  })

  it("defaults a pool without placement to the reference sandbox NodePool", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.pools[0].name=default"])
    assert.match(rendered, /nodeSelector:\n\s+karpenter\.sh\/nodepool: opensandbox-sandboxes/)
    assert.match(rendered, /tolerations:\n\s+- key: workload\.litellm\.ai\/opensandbox\n\s+operator: Exists\n\s+effect: NoSchedule/)
  })

  it("shares pull secrets and resources across pools", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled, ...pools,
      "sandboxImagePrepull.imagePullSecrets[0].name=registry-credentials",
      "sandboxImagePrepull.resources.requests.cpu=10m",
    ])
    assert.equal([...rendered.matchAll(/imagePullSecrets:\n\s+- name: registry-credentials/g)].length, 2)
    assert.ok([...rendered.matchAll(/cpu: 10m/g)].length >= 4)
  })

  it("lets a pool override the shared pull secrets and resources", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled, ...pools,
      "imagePullSecrets[0].name=chart-credentials",
      "sandboxImagePrepull.imagePullSecrets[0].name=shared-credentials",
      "sandboxImagePrepull.resources.requests.cpu=10m",
      "sandboxImagePrepull.pools[1].imagePullSecrets[0].name=arm64-credentials",
      "sandboxImagePrepull.pools[1].resources.requests.cpu=20m",
    ])
    // The first pool keeps the shared values; the second uses its own.
    assert.equal([...rendered.matchAll(/imagePullSecrets:\n\s+- name: shared-credentials/g)].length, 1)
    assert.equal([...rendered.matchAll(/imagePullSecrets:\n\s+- name: arm64-credentials/g)].length, 1)
    assert.doesNotMatch(rendered, /chart-credentials/)
    assert.equal([...rendered.matchAll(/cpu: 10m/g)].length, 2)
    assert.equal([...rendered.matchAll(/cpu: 20m/g)].length, 2)
  })

  it("defaults pools to the chart-wide pull secrets unless explicitly overridden", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled, ...pools, "imagePullSecrets[0].name=chart-credentials",
    ], ["--set-json", 'sandboxImagePrepull.pools[1].imagePullSecrets=[]'])
    const daemons = rendered.split(/^---$/m).filter(doc => doc.includes("kind: DaemonSet"))
    assert.equal(daemons.length, 2)
    assert.match(daemons[0], /imagePullSecrets:\n\s+- name: chart-credentials/)
    assert.doesNotMatch(daemons[1], /imagePullSecrets:/)
  })

  it("rejects pools combined with the single-pool placement fields", () => {
    for (const conflict of [
      "sandboxImagePrepull.nodeSelector.pool=sandboxes",
      "sandboxImagePrepull.tolerations[0].key=sandbox",
      `sandboxImagePrepull.extraImages[0]=registry.example.test/runner@sha256:${"d".repeat(64)}`,
    ]) {
      assert.throws(
        () => renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.pools[0].name=amd64", conflict]),
        /pools replaces the single-pool fields/,
      )
    }
  })

  it("rejects missing, invalid, and duplicate pool names", () => {
    assert.throws(() => renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.pools[0].nodeSelector.pool=x"]),
      /lowercase DNS label/)
    assert.throws(() => renderTemplate("sandbox-image-prepull", [enabled, "sandboxImagePrepull.pools[0].name=Bad_Name"]),
      /lowercase DNS label/)
    assert.throws(() => renderTemplate("sandbox-image-prepull", [
      enabled, "sandboxImagePrepull.pools[0].name=amd64", "sandboxImagePrepull.pools[1].name=amd64",
    ]), /duplicate name/)
  })

  it("inherits the startup taint key, lets a pool opt out, and shares one node credential", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled,
      "sandboxImagePrepull.startupTaintKey=example.com/sandbox-prepull",
      ...pools,
      "sandboxImagePrepull.pools[1].startupTaintKey=",
    ])
    // Only the inheriting pool runs the taint helper, on its own runner image.
    assert.equal([...rendered.matchAll(/- name: remove-startup-taint/g)].length, 1)
    assert.match(rendered, /- name: remove-startup-taint\n\s+image: "ghcr\.io\/berriai\/moyai:[^"]+"/)
    assert.equal([...rendered.matchAll(/serviceAccountName: moyai-sandbox-prepull\n/g)].length, 1)
    // The ServiceAccount, ClusterRole, and binding render once for the release.
    assert.equal([...rendered.matchAll(/\nkind: ServiceAccount\n/g)].length, 1)
    assert.equal([...rendered.matchAll(/\nkind: ClusterRole\n/g)].length, 1)
    assert.equal([...rendered.matchAll(/\nkind: ClusterRoleBinding\n/g)].length, 1)
  })

  it("runs the taint helper on a pool's own runner image", () => {
    const rendered = renderTemplate("sandbox-image-prepull", [
      enabled, ...pools,
      "sandboxImagePrepull.pools[1].startupTaintKey=example.com/arm64-prepull",
    ])
    assert.equal([...rendered.matchAll(/- name: remove-startup-taint/g)].length, 1)
    assert.match(rendered, /- name: remove-startup-taint\n\s+image: "registry\.example\.test\/runner:arm64"/)
    assert.match(rendered, /name: STARTUP_TAINT_KEY\n\s+value: "example\.com\/arm64-prepull"/)
  })
})

describe("Moyai Helm chart rolling availability", () => {
  it("requires a Kubernetes version that enables lifecycle sleep by default", () => {
    assert.throws(() => renderTemplate("deployment", [], ["--kube-version", "1.29.9"]), /incompatible with Kubernetes/)
    assert.match(renderTemplate("deployment", [], ["--kube-version", "v1.30.0-eks-test"]), /preStop:\s+sleep:/)
  })

  it("keeps the old replica serving while its replacement starts and allows time to drain", () => {
    const deployment = renderDeployment(["auth.mode=accounts", "database.existingSecret=moyai-database"])
    assert.match(deployment, /type: RollingUpdate\s+rollingUpdate:\s+maxSurge: 1\s+maxUnavailable: 0/)
    assert.match(deployment, /minReadySeconds: 10/)
    assert.match(deployment, /terminationGracePeriodSeconds: 100/)
    assert.match(deployment, /preStop:\s+sleep:\s+seconds: 35/)
    assert.match(deployment, /startupProbe:\s+httpGet:\s+path: \/api\/health/)
  })

  it("recreates deployments with pod-local checkpoints without a surge pod", () => {
    const deployment = renderDeployment([])
    assert.match(deployment, /strategy:\s+type: Recreate/)
    assert.doesNotMatch(deployment, /rollingUpdate:/)
  })

  it("routes an opt-in IP ALB to the service with a consistent drain budget", () => {
    assert.doesNotMatch(renderTemplate(undefined), /kind: Ingress/)
    const sets = ["auth.mode=accounts", "ingress.enabled=true", "ingress.host=moyai.example.test"]
    const ingress = renderTemplate("ingress", sets)
    assert.match(ingress, /target-type: ip/)
    assert.match(ingress, /healthcheck-path: \/api\/health/)
    assert.match(ingress, /healthcheck-interval-seconds: "10"/)
    assert.match(ingress, /target-group-attributes: deregistration_delay.timeout_seconds=30/)
    assert.match(ingress, /load-balancer-attributes: idle_timeout.timeout_seconds=600/)
    assert.match(ingress, /service:\s+name: moyai\s+port:\s+name: http/)
    assert.throws(() => renderTemplate("ingress", [...sets, "rollout.preStopSeconds=30"]), /preStopSeconds must exceed/)
  })

  it("keeps the load balancer idle timeout above silent model thinking and preserves operator attributes", () => {
    const sets = ["auth.mode=accounts", "ingress.enabled=true", "ingress.host=moyai.example.test"]
    const annotation = "ingress.annotations.alb\\.ingress\\.kubernetes\\.io/load-balancer-attributes"
    const ingress = renderTemplate("ingress", [...sets, "ingress.alb.idleTimeoutSeconds=900"],
      ["--set-string", `${annotation}=routing.http2.enabled=true\\, idle_timeout.timeout_seconds=60`])
    const attributes = ingress.match(/load-balancer-attributes: (.+)/)?.[1].split(",")
    assert.deepEqual(new Set(attributes), new Set([
      "routing.http2.enabled=true",
      "idle_timeout.timeout_seconds=900",
    ]))
    assert.throws(() => renderTemplate("ingress", [...sets, "ingress.alb.idleTimeoutSeconds=0"]), /idleTimeoutSeconds must be between/)
    assert.throws(() => renderTemplate("ingress", [...sets, "ingress.alb.idleTimeoutSeconds=4001"]), /idleTimeoutSeconds must be between/)
    // Reused values from a release older than the key still render the default.
    assert.match(renderTemplate("ingress", [...sets, "ingress.alb.idleTimeoutSeconds=null"]),
      /load-balancer-attributes: idle_timeout.timeout_seconds=600/)
  })

  it("passes the configured HTTP drain timeout and reserves time for cleanup", () => {
    const sets = ["rollout.preStopSeconds=35", "rollout.drainSeconds=20"]
    assert.match(renderDeployment([...sets, "rollout.terminationGracePeriodSeconds=65"]), /name: MOYAI_HTTP_DRAIN_SECONDS\s+value: "20"/)
    assert.throws(() => renderDeployment([...sets, "rollout.terminationGracePeriodSeconds=64"]), /10 seconds for cleanup/)
  })

  it("preserves operator target group attributes and enforces the configured deregistration delay", () => {
    const annotation = "ingress.annotations.alb\\.ingress\\.kubernetes\\.io/target-group-attributes"
    const ingress = renderTemplate("ingress", [
      "auth.mode=accounts",
      "ingress.enabled=true",
      "ingress.host=moyai.example.test",
      "ingress.alb.deregistrationDelaySeconds=20",
    ], ["--set-string", `${annotation}=stickiness.enabled=true\\, deregistration_delay.timeout_seconds=90\\,load_balancing.algorithm.type=least_outstanding_requests`])
    const attributes = ingress.match(/target-group-attributes: (.+)/)?.[1].split(",")
    assert.deepEqual(new Set(attributes), new Set([
      "stickiness.enabled=true",
      "load_balancing.algorithm.type=least_outstanding_requests",
      "deregistration_delay.timeout_seconds=20",
    ]))
  })
})

describe("Moyai Helm chart autoscaling", () => {
  it("lets the HPA manage replicas and uses its minimum for placement and eviction protection", () => {
    assert.doesNotMatch(renderTemplate(undefined), /kind: HorizontalPodAutoscaler/)
    const sets = ["auth.mode=accounts", "autoscaling.enabled=true", "autoscaling.minReplicas=3", "replicaCount=0", "storage.s3Bucket=moyai-checkpoints"]
    const hpa = renderTemplate("hpa", sets)
    assert.match(hpa, /apiVersion: autoscaling\/v2/)
    assert.match(hpa, /minReplicas: 3\s+maxReplicas: 5/)
    assert.match(hpa, /name: cpu\s+target:\s+type: Utilization\s+averageUtilization: 70/)
    assert.match(hpa, /name: memory\s+target:\s+type: Utilization\s+averageUtilization: 80/)
    assert.match(hpa, /scaleDown:\s+stabilizationWindowSeconds: 300/)
    const deployment = renderDeployment(sets)
    assert.match(deployment, /\breplicas: 3\n/)
    assert.match(deployment, /topologySpreadConstraints:/)
    assert.match(renderTemplate("poddisruptionbudget", sets), /minAvailable: 2/)
  })

  it("renders the configured replica count when it exceeds the HPA minimum and no live Deployment is available", () => {
    const deployment = renderDeployment(["auth.mode=accounts", "autoscaling.enabled=true", "autoscaling.minReplicas=2", "replicaCount=4", "storage.s3Bucket=moyai-checkpoints"])
    assert.match(deployment, /\breplicas: 4\n/)
  })

  it("caps replicas at the HPA maximum when no live Deployment is available", () => {
    const deployment = renderDeployment(["auth.mode=accounts", "autoscaling.enabled=true", "autoscaling.maxReplicas=5", "replicaCount=7", "storage.s3Bucket=moyai-checkpoints"])
    assert.match(deployment, /\breplicas: 5\n/)
  })

  it("preserves an in-range live replica count and brings out-of-range counts within HPA bounds", async (t) => {
    let replicas
    const groups = { apps: "v1", policy: "v1", autoscaling: "v2" }
    const resources = (groupVersion, kinds) => ({
      groupVersion,
      resources: Object.entries(kinds).map(([name, kind]) => ({ name, kind, namespaced: true })),
    })
    const server = createServer((request, response) => {
      const payload = {
        "/version": { gitVersion: "v1.36.0" },
        "/api": { versions: ["v1"] },
        "/apis": { groups: Object.entries(groups).map(([name, version]) => ({ name, versions: [{ groupVersion: `${name}/${version}`, version }] })) },
        "/api/v1": resources("v1", { serviceaccounts: "ServiceAccount", services: "Service" }),
        "/apis/apps/v1": resources("apps/v1", { deployments: "Deployment" }),
        "/apis/policy/v1": resources("policy/v1", { poddisruptionbudgets: "PodDisruptionBudget" }),
        "/apis/autoscaling/v2": resources("autoscaling/v2", { horizontalpodautoscalers: "HorizontalPodAutoscaler" }),
        "/apis/apps/v1/namespaces/default/deployments/moyai": {
          apiVersion: "apps/v1", kind: "Deployment",
          metadata: {
            name: "moyai", namespace: "default",
            labels: { "app.kubernetes.io/managed-by": "Helm" },
            annotations: { "meta.helm.sh/release-name": "moyai", "meta.helm.sh/release-namespace": "default" },
          },
          spec: { replicas },
        },
      }[new URL(request.url, "http://localhost").pathname]
      response.writeHead(payload ? 200 : 404, { "Content-Type": "application/json" })
      response.end(JSON.stringify(payload ?? {}))
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise((resolve) => server.close(resolve)))
    for (const [live, expected] of [[0, 2], [3, 3], [7, 5]]) {
      replicas = live
      const { stdout } = await promisify(execFile)("helm", [
        "template", "moyai", chartDir, "--show-only", "templates/deployment.yaml",
        "--dry-run=server", "--disable-openapi-validation", "--namespace", "default", "--kubeconfig", "/dev/null",
        "--kube-apiserver", `http://127.0.0.1:${server.address().port}`,
        "--set", "auth.mode=accounts,autoscaling.enabled=true,autoscaling.minReplicas=2,autoscaling.maxReplicas=5,storage.s3Bucket=moyai-checkpoints",
      ])
      assert.match(stdout, new RegExp(`^  replicas: ${expected}$`, "m"), `live replica count: ${live}`)
    }
  })

  it("rejects missing resource requests", () => {
    assert.throws(() => renderTemplate("hpa", ["auth.mode=accounts", "autoscaling.enabled=true", "storage.s3Bucket=moyai-checkpoints", "resources.requests.cpu=null"]), /requires resources.requests.cpu and resources.requests.memory/)
  })
})
describe("Moyai Helm chart gateway env wiring", () => {
  it("forwards SSO users to LITELLM_API_URL in accounts mode and keeps the key for password accounts", () => {
    const accountsWithGatewayAndSecret = renderDeployment([
      "auth.mode=accounts",
      `gateway.apiBase=${gatewayUrl}`,
      "gateway.existingSecret=litellm-gateway-secret",
    ])
    assert.match(accountsWithGatewayAndSecret, /name: LITELLM_API_URL\n\s+value: "https:\/\/gateway\.example\.test"/)
    assert.doesNotMatch(accountsWithGatewayAndSecret, /name: LITELLM_API_BASE\b/)
    assert.match(accountsWithGatewayAndSecret, /name: LITELLM_API_KEY\b/)
    assert.doesNotMatch(accountsWithGatewayAndSecret, /OIDC/)

    const accountsStandalone = renderDeployment(["auth.mode=accounts"])
    assert.doesNotMatch(accountsStandalone, /name: LITELLM_API_URL\b/)
    assert.doesNotMatch(accountsStandalone, /name: LITELLM_API_KEY\b/)

    const proxyWithGatewayAndSecret = renderDeployment([
      "auth.mode=proxy",
      `gateway.apiBase=${gatewayUrl}`,
      "gateway.existingSecret=litellm-gateway-secret",
    ])
    assert.match(proxyWithGatewayAndSecret, /name: LITELLM_API_BASE\n\s+value: "https:\/\/gateway\.example\.test"/)
    assert.match(proxyWithGatewayAndSecret, /name: LITELLM_API_KEY\b/)
    assert.doesNotMatch(proxyWithGatewayAndSecret, /name: LITELLM_API_URL\b/)

    const litellmWithSecret = renderDeployment([
      "auth.mode=litellm",
      `gateway.apiBase=${gatewayUrl}`,
      "gateway.existingSecret=litellm-gateway-secret",
    ])
    assert.match(litellmWithSecret, /name: LITELLM_API_KEY\b/)
  })
})

describe("Moyai Helm chart single sign-on", () => {
  it("passes single sign-on settings to accounts mode only", () => {
    const sso = [
      "auth.sso.issuer=https://example.okta.com",
      "auth.sso.clientId=moyai-web",
      "auth.sso.clientSecretExistingSecret=okta-client",
      "auth.sso.clientSecretKey=MOYAI_OIDC_CLIENT_SECRET",
      "auth.sso.teamClaim=teams",
    ]
    const accounts = renderDeployment(["auth.mode=accounts", ...sso])
    assert.match(accounts, /name: MOYAI_SSO_ISSUER\n\s+value: "https:\/\/example\.okta\.com"/)
    assert.match(accounts, /name: MOYAI_SSO_CLIENT_ID\n\s+value: "moyai-web"/)
    assert.match(accounts, /name: MOYAI_SSO_CLIENT_SECRET\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "okta-client"\n\s+key: "MOYAI_OIDC_CLIENT_SECRET"/)
    assert.match(accounts, /name: MOYAI_SSO_TEAM_CLAIM\n\s+value: "teams"/)
    assert.doesNotMatch(accounts, /MOYAI_SSO_SCOPES|MOYAI_SSO_AUDIENCE/)

    assert.doesNotMatch(renderDeployment(["auth.mode=accounts"]), /MOYAI_SSO_/)
    assert.doesNotMatch(renderDeployment(["auth.mode=litellm", `gateway.apiBase=${gatewayUrl}`, ...sso]), /MOYAI_SSO_/)
    assert.throws(() => renderDeployment(["auth.mode=accounts", "auth.sso.issuer=https://example.okta.com"]), /requires auth\.sso\.clientId/)
  })
})

describe("Moyai Helm chart checkpoint storage", () => {
  const backend = (sets = []) => renderDeployment(sets).match(/name: MOYAI_CHECKPOINT_STORAGE\n\s+value: "([^"]+)"/)?.[1]
  const database = ["auth.mode=accounts", "database.existingSecret=moyai-database"]

  it("selects local for a default install, PostgreSQL with a database, and S3 with a bucket", () => {
    assert.equal(backend(), "local")
    assert.doesNotMatch(renderDeployment([]), /MOYAI_S3_BUCKET/)
    assert.equal(backend(database), "postgres")
    assert.equal(backend(["auth.mode=accounts", "database.url=postgresql://database.example.test/moyai"]), "postgres")
    assert.equal(backend([...database, "storage.s3Bucket=moyai-checkpoints"]), "s3")
    assert.match(renderDeployment(["storage.s3Bucket=moyai-checkpoints"]), /name: MOYAI_S3_BUCKET\n\s+value: "moyai-checkpoints"/)
    assert.equal(backend([...database, "storage.backend=postgres", "replicaCount=2"]), "postgres")
    assert.equal(backend(["storage.backend=local"]), "local")
  })

  it("rejects PostgreSQL checkpoints without a database or a supported signing mode", () => {
    assert.throws(() => renderDeployment(["storage.backend=postgres", "auth.mode=accounts"]), /requires database\.existingSecret or database\.url/)
    assert.throws(() => renderDeployment(["database.existingSecret=moyai-database"]), /auth\.mode=dev is not supported/)
    assert.throws(() => renderDeployment(["storage.backend=postgres", "database.existingSecret=moyai-database"]), /auth\.mode=dev is not supported/)
    assert.throws(() => renderDeployment(["auth.mode=local", "database.existingSecret=moyai-database"]), /requires auth\.mode=proxy, litellm, or accounts.*auth\.mode=local is not supported/)
  })

  it("rejects pod-local checkpoints with several replicas and invalid backends", () => {
    assert.throws(() => renderDeployment(["replicaCount=2"]), /cannot be used with replicaCount > 1/)
    assert.throws(() => renderDeployment(["storage.backend=local", "replicaCount=2"]), /cannot be used with replicaCount > 1/)
    assert.throws(() => renderDeployment(["storage.backend=local", "autoscaling.enabled=true"]), /cannot be used with autoscaling.maxReplicas > 1/)
    assert.throws(() => renderDeployment(["storage.backend=s3"]), /requires storage\.s3Bucket/)
    assert.throws(() => renderDeployment(["storage.backend=disk"]), /(must be postgres, s3 or local|backend)/)
  })
})

describe("remove-startup-taint helper behavior", () => {
  // The helper is plain JavaScript embedded verbatim in the template (no Go
  // templating inside the block scalar), so it can be extracted and executed
  // against a mock TLS Kubernetes API without rendering the chart.
  const template = readFileSync(join(chartDir, "templates", "sandbox-image-prepull.yaml"), "utf8")
  const lines = template.split("\n")
  const container = lines.findIndex((line) => line.includes("- name: remove-startup-taint"))
  const start = lines.findIndex((line, i) => i > container && line.trim() === "- |")
  const end = lines.findIndex((line, i) => i > start && line.trim() === "env:")
  const extracted = lines.slice(start + 1, end).map((line) => line.slice(14)).join("\n")
  assert.match(extracted, /^const fs = require\("fs"\)/, "expected the embedded helper script after the block scalar")

  const credentials = mkdtempSync(join(tmpdir(), "sandbox-prepull-api-"))
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
    "-keyout", join(credentials, "key.pem"), "-out", join(credentials, "ca.crt"),
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
  ], { stdio: "ignore" })
  writeFileSync(join(credentials, "token"), "test-token\n")
  const script = extracted.replace("/var/run/sandbox-prepull-api", credentials)
  const tls = { key: readFileSync(join(credentials, "key.pem")), cert: readFileSync(join(credentials, "ca.crt")) }

  const TAINT = "example.com/sandbox-prepull"
  const OTHER = { key: "example.com/sandboxes", value: "true", effect: "NoSchedule" }

  // One mock API per test: `respond` sees each request plus its parsed body and
  // returns [status, responseObject]; `requests` records the full exchange.
  function serve(respond) {
    const requests = []
    const server = createTlsServer(tls, (request, response) => {
      let body = ""
      request.on("data", (chunk) => { body += chunk })
      request.on("end", () => {
        const record = { method: request.method, url: request.url, auth: request.headers.authorization, type: request.headers["content-type"], body }
        requests.push(record)
        const [status, payload] = respond(record, requests)
        response.statusCode = status
        response.end(JSON.stringify(payload))
      })
    })
    return new Promise((resolve) => server.listen(0, "localhost", () => resolve({
      port: server.address().port,
      requests,
      close: () => new Promise((done) => server.close(done)),
    })))
  }

  function runHelper(port) {
    return new Promise((resolve) => {
      execFile(process.execPath, ["-e", script], {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          NODE_NAME: "test-node",
          STARTUP_TAINT_KEY: TAINT,
          KUBERNETES_SERVICE_HOST: "localhost",
          KUBERNETES_SERVICE_PORT_HTTPS: String(port),
        },
      }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }))
    })
  }

  const node = (taints, ready) => ({ spec: { taints }, status: { conditions: [{ type: "Ready", status: ready ? "True" : "False" }] } })

  it("waits for Ready, then removes only its own taint", async () => {
    let taints = [OTHER, { key: TAINT, value: "true", effect: "NoSchedule" }]
    let polls = 0
    const api = await serve((request) => {
      if (request.method === "GET") return [200, node(taints, ++polls > 2)]
      taints = taints.filter((taint) => taint.key !== TAINT)
      return [200, node(taints, true)]
    })
    try {
      const result = await runHelper(api.port)
      assert.equal(result.code, 0, result.stderr)
      const methods = api.requests.map((request) => request.method)
      assert.equal(methods.indexOf("PATCH"), -1 + methods.length, "patched only after the Ready polls: " + methods)
      assert.ok(polls > 2, "kept polling while the node was NotReady")
      const patch = api.requests.at(-1)
      assert.equal(patch.auth, "Bearer test-token")
      assert.equal(patch.type, "application/json-patch+json")
      assert.deepEqual(JSON.parse(patch.body), [
        { op: "test", path: "/spec/taints/1/key", value: TAINT },
        { op: "remove", path: "/spec/taints/1" },
      ])
      assert.deepEqual(taints, [OTHER], "unrelated taints survive")
    } finally { await api.close() }
  })

  it("re-reads the taint list after a conflicting write and retries the patch", async () => {
    let taints = [{ key: TAINT, value: "true", effect: "NoSchedule" }]
    let patches = 0
    const api = await serve((request) => {
      if (request.method === "GET") return [200, node(taints, true)]
      if (++patches === 1) return [409, { kind: "Status", reason: "Conflict" }]
      taints = []
      return [200, node(taints, true)]
    })
    try {
      const result = await runHelper(api.port)
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(api.requests.map((request) => request.method), ["GET", "PATCH", "GET", "PATCH"])
      assert.deepEqual(taints, [])
    } finally { await api.close() }
  })

  it("no-ops when the startup taint is already absent", async () => {
    const api = await serve((request) => [200, node([OTHER], true)])
    try {
      const result = await runHelper(api.port)
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /absent/)
      assert.ok(api.requests.every((request) => request.method === "GET"), "never patched")
    } finally { await api.close() }
  })

  it("fails closed when the API rejects the patch", async () => {
    const taints = [{ key: TAINT, value: "true", effect: "NoSchedule" }]
    const api = await serve((request) => request.method === "GET" ? [200, node(taints, true)] : [403, { kind: "Status", reason: "Forbidden" }])
    try {
      const result = await runHelper(api.port)
      assert.notEqual(result.code, 0, "a rejected patch must fail the init container so the node stays gated")
      assert.equal(taints.length, 1, "taint untouched")
    } finally { await api.close() }
  })
})

describe("Moyai Helm chart sandbox test services", () => {
  const sets = [
    "testServices.existingSecret=moyai-test-services",
    "testServices.blueprints={fast-sandbox-kvm}",
    "testServices.bots={bot-qa}",
  ]

  it("stays absent by default and requires explicit blueprint and QA bot opt-ins", () => {
    assert.doesNotMatch(renderDeployment([]), /MOYAI_SANDBOX_TEST/)
    assert.throws(() => renderDeployment(["testServices.existingSecret=moyai-test-services"]),
      /testServices\.blueprints and testServices\.bots/)
    assert.throws(() => renderDeployment(sets.slice(0, 2)), /testServices\.bots/)
    assert.throws(() => renderDeployment([sets[0], sets[2]]), /testServices\.blueprints/)
  })

  it("references the existing Secret for both test service values without plaintext", () => {
    const deployment = renderDeployment(sets)
    assert.match(deployment, /name: MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS\n\s+value: "fast-sandbox-kvm"/)
    assert.match(deployment, /name: MOYAI_SANDBOX_TEST_SERVICES_BOTS\n\s+value: "bot-qa"/)
    assert.match(deployment, /name: MOYAI_SANDBOX_TEST_DATABASE_URL\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "moyai-test-services"\n\s+key: "MOYAI_TEST_DATABASE_URL"\n\s+optional: true/)
    assert.match(deployment, /name: MOYAI_SANDBOX_TEST_TEMPORAL_ADDRESS\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "moyai-test-services"\n\s+key: "MOYAI_TEST_TEMPORAL_ADDRESS"\n\s+optional: true/)
    assert.doesNotMatch(deployment, /name: MOYAI_SANDBOX_TEST_DATABASE_URL\n\s+value:/)
  })
})

describe("Moyai Helm chart image digest pinning", () => {
  const digest = `sha256:${"d".repeat(64)}`
  const sandboxImage = deployment => deployment.match(/name: MOYAI_SANDBOX_IMAGE\n\s+value: "([^"]+)"/)?.[1]
  const images = manifest => [...manifest.matchAll(/^\s+image: "([^"]+)"$/gm)].map(match => match[1])

  it("keeps tag-only references when no digest is set", () => {
    const deployment = renderDeployment([])
    assert.deepEqual(images(deployment), ["ghcr.io/berriai/moyai:2.0.0"])
    assert.doesNotMatch(deployment, /@sha256:/)
  })

  it("pins the server image and the default sandbox image by digest", () => {
    const deployment = renderDeployment([`image.digest=${digest}`])
    const pinned = `ghcr.io/berriai/moyai:2.0.0@${digest}`
    assert.deepEqual(images(deployment), [pinned])
    assert.equal(sandboxImage(deployment), pinned)
    assert.equal(sandboxImage(renderDeployment([`image.digest=${digest}`, "opensandbox.sandboxImage=registry.example.test/runner:canary"])),
      "registry.example.test/runner:canary")
    assert.deepEqual(images(renderDeployment([`image.digest=${digest}`, "image.tag="])), [`ghcr.io/berriai/moyai@${digest}`])
  })

  it("keeps the digest through a global registry mirror and the pre-pull DaemonSet", () => {
    const mirror = "registry.example.test/mirror"
    const sets = ["sandboxImagePrepull.enabled=true", `global.imageRegistry=${mirror}`, `image.digest=${digest}`]
    const pinned = `${mirror}/berriai/moyai:2.0.0@${digest}`
    const deployment = renderDeployment(sets)
    assert.deepEqual(images(deployment), [pinned])
    assert.equal(sandboxImage(deployment), pinned)
    assert.deepEqual(images(renderTemplate("sandbox-image-prepull", sets)), [pinned, `${mirror}/${pauseReference}`])
  })

  it("pins the default pre-pull pause image by digest", () => {
    const rendered = renderTemplate("sandbox-image-prepull", ["sandboxImagePrepull.enabled=true"])
    assert.equal(images(rendered).at(-1), pauseImage)
  })

  it("rejects a malformed digest", () => {
    assert.throws(() => renderDeployment(["image.digest=abc123"]), /image\.digest/)
  })
})

describe("Moyai Helm chart network policies", () => {
  const enabled = ["networkPolicy.enabled=true", "networkPolicy.sandbox.enabled=true", "networkPolicy.sandbox.podSelector.app=runner"]
  const policies = sets => renderTemplate("networkpolicy", sets).split(/^---$/m).filter(doc => /kind: NetworkPolicy/.test(doc))
  const egress = doc => doc.slice(doc.indexOf("\n  egress:"))

  it("renders no policies by default", () => {
    assert.doesNotMatch(renderTemplate(undefined), /kind: NetworkPolicy/)
  })

  it("denies sandbox egress except DNS, peer ACP, the server and configured extra rules", () => {
    const [, sandbox] = policies(enabled)
    assert.match(sandbox, /name: moyai-sandbox-acp/)
    assert.doesNotMatch(sandbox, /^\s*- \{\}\s*$/m)
    assert.match(egress(sandbox), /- to:\n\s+- podSelector:\n\s+matchLabels:\n\s+app: runner\n\s+ports:\n\s+- protocol: TCP\n\s+port: 8788/)
    assert.match(egress(sandbox), /component: server\n\s+ports:\n\s+- protocol: TCP\n\s+port: 8787/)
    assert.match(egress(sandbox), /namespaceSelector:\n\s+matchLabels:\n\s+kubernetes\.io\/metadata\.name: kube-system\n\s+podSelector:\n\s+matchLabels:\n\s+k8s-app: kube-dns\n\s+ports:\n\s+- protocol: UDP\n\s+port: 53\n\s+- protocol: TCP\n\s+port: 53/)
    assert.doesNotMatch(egress(sandbox), /ipBlock/)

    const [, extended] = policies([
      ...enabled,
      "networkPolicy.sandbox.dns.namespaceSelector.kubernetes\\.io/metadata\\.name=dns-system",
      "networkPolicy.sandbox.extraEgress[0].to[0].ipBlock.cidr=10.0.0.0/16",
      "networkPolicy.sandbox.extraEgress[0].ports[0].protocol=TCP",
      "networkPolicy.sandbox.extraEgress[0].ports[0].port=443",
    ])
    assert.doesNotMatch(extended, /^\s*- \{\}\s*$/m)
    assert.match(egress(extended), /kubernetes\.io\/metadata\.name: dns-system\n\s+podSelector:\n\s+matchLabels:\n\s+k8s-app: kube-dns/)
    assert.match(egress(extended), /- ports:\n\s+- port: 443\n\s+protocol: TCP\n\s+to:\n\s+- ipBlock:\n\s+cidr: 10\.0\.0\.0\/16/)
  })

  it("replaces the default DNS selectors when an override uses a different label key", () => {
    const [, sandbox] = policies([
      ...enabled,
      "networkPolicy.sandbox.dns.namespaceSelector.team=dns",
      "networkPolicy.sandbox.dns.podSelector.app\\.kubernetes\\.io/name=coredns",
    ])
    assert.match(egress(sandbox), /namespaceSelector:\n\s+matchLabels:\n\s+team: dns\n\s+podSelector:\n\s+matchLabels:\n\s+app\.kubernetes\.io\/name: coredns\n\s+ports:/)
    assert.doesNotMatch(egress(sandbox), /kube-dns|kube-system/)
  })

  it("omits the DNS rule when dns.enabled is false", () => {
    const [, sandbox] = policies([...enabled, "networkPolicy.sandbox.dns.enabled=false"])
    assert.doesNotMatch(egress(sandbox), /port: 53/)
    assert.doesNotMatch(egress(sandbox), /kube-dns/)
    const [, kept] = policies(enabled)
    assert.match(egress(kept), /k8s-app: kube-dns/)
  })

  it("preserves open server egress by default and applies an override", () => {
    const [server] = policies(enabled)
    assert.match(egress(server), /^\n {2}egress:\n {4}- \{\}\n/)
    const [restricted] = policies([
      ...enabled,
      "networkPolicy.server.egress[0].to[0].ipBlock.cidr=10.1.0.0/16",
      "networkPolicy.server.egress[0].ports[0].port=5432",
    ])
    assert.doesNotMatch(restricted, /- \{\}/)
    assert.match(egress(restricted), /- ports:\n\s+- port: 5432\n\s+to:\n\s+- ipBlock:\n\s+cidr: 10\.1\.0\.0\/16/)
    const [reset] = policies(["networkPolicy.enabled=true", "networkPolicy.server.egress=null"])
    assert.match(egress(reset), /^\n {2}egress:\n {4}- \{\}\n/)
    const denied = renderTemplate("networkpolicy", ["networkPolicy.enabled=true"], ["--set-json", "networkPolicy.server.egress=[]"])
    assert.match(egress(denied), /^\n {2}egress:\n {4}\[\]\n/)
  })
})

describe("Moyai Helm chart dev auth guard", () => {
  const ingress = ["ingress.enabled=true", "ingress.host=moyai.example.test"]

  it("renders dev mode for a single local replica", () => {
    assert.match(renderTemplate(undefined), /name: MOYAI_AUTH_MODE\n\s+value: "dev"/)
  })

  it("rejects dev mode behind an ingress or with several replicas", () => {
    assert.throws(() => renderTemplate(undefined, ingress), /auth\.mode=dev .* ingress\.enabled/)
    assert.throws(() => renderTemplate(undefined, ["replicaCount=2", "storage.s3Bucket=moyai-checkpoints"]), /auth\.mode=dev .* single replica/)
    assert.throws(() => renderTemplate(undefined, ["autoscaling.enabled=true", "storage.s3Bucket=moyai-checkpoints"]), /auth\.mode=dev .* single replica/)
  })

  it("rejects dev mode on an externally reachable service type", () => {
    assert.throws(() => renderTemplate(undefined, ["service.type=LoadBalancer"]), /auth\.mode=dev .* service\.type=LoadBalancer/)
    assert.throws(() => renderTemplate(undefined, ["service.type=NodePort"]), /auth\.mode=dev .* service\.type=NodePort/)
    assert.match(renderTemplate("service", ["auth.mode=accounts", "service.type=LoadBalancer"]), /type: LoadBalancer/)
  })

  it("renders authenticated modes behind an ingress", () => {
    for (const mode of [["auth.mode=accounts"], ["auth.mode=proxy"]]) {
      assert.match(renderTemplate(undefined, [...mode, ...ingress, "replicaCount=2", "storage.s3Bucket=moyai-checkpoints"]), /kind: Ingress/)
    }
  })
})
