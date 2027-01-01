# Sandbox Plugins: Vision

## The user problem

Every team that adopts Moyai runs sessions on the same sandbox. That breaks down quickly:

- A finance team needs a locked-down environment: no root, no sudo, no external
  egress, and a pod that is destroyed after every turn.
- A JVM backend team needs Java, Maven, and internal CLIs available in turn 1,
  not installed by hand at the start of every session.
- A platform team already maintains a golden image (often a GitHub Actions
  runner image) that is patched, scanned, and trusted. They do not want a
  second image lineage to maintain just for Moyai, and they will not accept an
  agent platform that owns the OS their code runs on.

Today none of these teams can express their requirements. The sandbox is a
deployment-wide constant chosen by whoever installed Moyai.

## Principles

1. **Admins and users choose the sandbox type.** Which environment a session
   runs on is a first-class, per-team / per-bot / per-session choice, not a
   deployment constant. Admins curate the options; users pick from them.
2. **Blueprints configure sessions, they don't own the OS.** A blueprint's job
   is to execute commands at the start of a new session and provide context to
   the agent. It is configuration — declared security posture, placement,
   lifecycle, prepare commands — layered on top of an image, not a fork of it.
3. **Moyai does not manage the sandbox image.** Users bring their own images.
   Moyai defines a small runner contract an image must satisfy and enforces
   security guarantees at the platform layer (pod security context, fail-closed
   runner checks, egress policy), so the guarantees hold regardless of what is
   baked into the image.

## How we envision this coming in

- A **Sandbox Plugin is a plain Git repository** with one required file,
  `sandbox.yaml`. Admins install it from a Git URL, test it with a dry-run
  boot, and assign it to bots and teams; users select it when starting a
  session. No proprietary packaging, no registry lock-in — review it like any
  other code.
- **Config-only by default.** Most plugins should be a single `sandbox.yaml`
  that layers security (`runAsRoot`, `allowSudo`, privilege escalation),
  placement (node pool, `runtimeClassName` such as gVisor), network egress
  allowlists, lifecycle (idle timeout vs delete-after-turn, warm pools), and
  `prepareCommands` on top of an existing image.
- **Bring your own image.** Any image that satisfies the runner contract
  (Node.js 22+, the Moyai runner entrypoint, a writable `/workspace`) works,
  including private registries via existing Kubernetes image pull secrets —
  credentials never pass through Moyai.
- **Security is enforced by the platform, not trusted to the image.**
  `allowSudo: false` holds even on an image that ships passwordless sudo:
  privilege escalation is disabled on the pod and the runner strips or refuses
  at startup, failing closed.

## What we are deliberately not doing

- Not building or hosting sandbox images as a product. Templates in this repo
  are references and starting points, not a maintained OS distribution.
- Not inventing a plugin package format. Git is the distribution mechanism;
  YAML is the manifest.
- Not trusting image contents for security guarantees.

## Open questions

- **Context, not just commands.** Blueprints run `prepareCommands` today but do
  not yet provide agent-facing context (instructions, environment docs) to the
  session. That is the missing half of principle 2.
- **Maintained Dockerfiles.** Resolved: the repo no longer ships per-template
  Dockerfiles. Built-in templates are config-only and run the main
  `ghcr.io/berriai/moyai` image; `sandboxes/starter-template` remains as the
  reference for custom plugins.
