#!/usr/bin/env bash
# Install Moyai on Kubernetes with Helm: Temporal, OpenSandbox, and Moyai itself.
# See docs/deploy.md for what each piece does and how to size it.
set -euo pipefail

SCRIPT_NAME="${0##*/}"
case "$SCRIPT_NAME" in bash | sh | -bash | "") SCRIPT_NAME="install.sh" ;; esac
# Empty when the script is piped into bash rather than run from a checkout.
SCRIPT_DIR=""
case "${BASH_SOURCE[0]:-}" in
  */*) SCRIPT_DIR="${BASH_SOURCE[0]%/*}" ;;
  ?*) SCRIPT_DIR="." ;;
esac

# ---------------------------------------------------------------------------
# Settings. Every value can come from the environment or from a flag.
# ---------------------------------------------------------------------------
KUBE_CONTEXT="${KUBE_CONTEXT:-}"
COMPONENTS="${MOYAI_COMPONENTS:-temporal,opensandbox,moyai}"
ACTION="install"
ASSUME_YES="${MOYAI_ASSUME_YES:-false}"
DRY_RUN="false"
TIMEOUT="${MOYAI_TIMEOUT:-15m}"

# Moyai
MOYAI_NAMESPACE="${MOYAI_NAMESPACE:-moyai}"
MOYAI_RELEASE="${MOYAI_RELEASE:-moyai}"
MOYAI_CHART="${MOYAI_CHART:-oci://ghcr.io/berriai/charts/moyai}"
MOYAI_VERSION="${MOYAI_VERSION:-}"
MOYAI_PUBLIC_URL="${MOYAI_PUBLIC_URL:-}"
MOYAI_REPLICAS="${MOYAI_REPLICAS:-}"
MOYAI_MIN_REPLICAS="${MOYAI_MIN_REPLICAS:-2}"
MOYAI_MAX_REPLICAS="${MOYAI_MAX_REPLICAS:-5}"
MOYAI_STORAGE_BACKEND="${MOYAI_STORAGE_BACKEND:-postgres}"
MOYAI_S3_BUCKET="${MOYAI_S3_BUCKET:-}"
MOYAI_S3_REGION="${MOYAI_S3_REGION:-}"
MOYAI_S3_ENDPOINT="${MOYAI_S3_ENDPOINT:-}"
MOYAI_INGRESS_HOST="${MOYAI_INGRESS_HOST:-}"
MOYAI_INGRESS_CLASS="${MOYAI_INGRESS_CLASS:-}"
MOYAI_OTEL_ENDPOINT="${MOYAI_OTEL_ENDPOINT:-}"
MOYAI_WARM_POOL_MIN="${MOYAI_WARM_POOL_MIN:-}"
MOYAI_WARM_POOL_MAX="${MOYAI_WARM_POOL_MAX:-}"
MOYAI_PREPULL="${MOYAI_PREPULL:-false}"
MOYAI_VALUES_FILES=()
MOYAI_SETS=()

# Gateway and single sign-on
GATEWAY_URL="${GATEWAY_URL:-}"
GATEWAY_DEFAULT_MODEL="${GATEWAY_DEFAULT_MODEL:-}"
SSO_ISSUER="${SSO_ISSUER:-}"
SSO_CLIENT_ID="${SSO_CLIENT_ID:-}"

# PostgreSQL
POSTGRES_NAMESPACE="${POSTGRES_NAMESPACE:-}"
POSTGRES_IMAGE="${POSTGRES_IMAGE:-postgres:17}"
POSTGRES_STORAGE="${POSTGRES_STORAGE:-20Gi}"
POSTGRES_STORAGE_CLASS="${POSTGRES_STORAGE_CLASS:-}"

# Temporal
TEMPORAL_NAMESPACE="${TEMPORAL_NAMESPACE:-temporal}"
TEMPORAL_CHART="${TEMPORAL_CHART:-}"
TEMPORAL_CHART_VERSION="${TEMPORAL_CHART_VERSION:-1.9.0}"
TEMPORAL_ADDRESS="${TEMPORAL_ADDRESS:-}"
TEMPORAL_WORKFLOW_NAMESPACE="${TEMPORAL_WORKFLOW_NAMESPACE:-moyai}"
TEMPORAL_DB_ADDR="${TEMPORAL_DB_ADDR:-}"
TEMPORAL_DB_USER="${TEMPORAL_DB_USER:-}"
TEMPORAL_DB_NAME="${TEMPORAL_DB_NAME:-temporal}"
TEMPORAL_VISIBILITY_DB_NAME="${TEMPORAL_VISIBILITY_DB_NAME:-temporal_visibility}"
TEMPORAL_VALUES_FILES=()

# OpenSandbox
OPENSANDBOX_NAMESPACE="${OPENSANDBOX_NAMESPACE:-opensandbox-system}"
SANDBOX_NAMESPACE="${SANDBOX_NAMESPACE:-opensandbox}"
OPENSANDBOX_VERSION="${OPENSANDBOX_VERSION:-1.3.1}"
OPENSANDBOX_CHART="${OPENSANDBOX_CHART:-}"
OPENSANDBOX_IMAGE_REGISTRY="${OPENSANDBOX_IMAGE_REGISTRY:-docker.io}"
OPENSANDBOX_SCOPED_RBAC="${OPENSANDBOX_SCOPED_RBAC:-false}"
OPENSANDBOX_DOMAIN="${OPENSANDBOX_DOMAIN:-}"
OPENSANDBOX_PROTOCOL="${OPENSANDBOX_PROTOCOL:-http}"
OPENSANDBOX_VALUES_FILES=()

# The OpenSandbox release this script installs by default. Its chart is vendored
# in charts/vendor/opensandbox (see UPSTREAM.md there). Without a checkout, the
# same commit is downloaded and checked against the archive checksum.
OSB_PINNED_VERSION="1.3.1"
OSB_PINNED_COMMIT="0ffc3cf1b75b88027dd208582366944e7bb0dd2d"
OSB_SOURCE_SHA256="7f5597d9ca7cc52f771300e0d95b42afcffae0b4ddf2d6bcea26dc2308358f12"
# Image index digests of the release-$OSB_PINNED_VERSION images. They are the same
# on the upstream registry and on Docker Hub (docker.io/opensandbox/*).
osb_digest() {
  case "$1" in
    server) printf 'sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985' ;;
    controller) printf 'sha256:fd5d485a4c3e409f72971812f4c3634a8b266acc4c26ce6537baa39bc3cc9b18' ;;
    execd) printf 'sha256:773e18fdef801f446f084bda3ed38271731e79549abf27e505a3e8cc8915cda8' ;;
    egress) printf 'sha256:848590c0e39639f6054337834b200bbc610e3cb3a0769bad5faf978b2956c9dd' ;;
    image-committer) printf 'sha256:35df1271820ecc4afced80165107e2f19c583e2420c2db2c5e4ece0fb790e649' ;;
  esac
}

# Fixed Secret names, matching docs/deploy.md.
DB_SECRET="moyai-db"
SESSION_SECRET="moyai-session"
MOYAI_OSB_SECRET="moyai-opensandbox"
GATEWAY_SECRET="moyai-gateway"
SSO_SECRET="moyai-okta"
TEMPORAL_DB_SECRET="temporal-db"
OSB_KEY_SECRET="opensandbox-api-key"
POSTGRES_NAME="moyai-postgres"
POSTGRES_USER="moyai"

usage() {
  cat <<EOF
Install Moyai on Kubernetes: Temporal, OpenSandbox, and the Moyai Helm chart.

Usage:
  $SCRIPT_NAME [options]

Quick start (evaluation, in-cluster PostgreSQL, reached with a port-forward):
  $SCRIPT_NAME --with-postgres

Production (your own PostgreSQL, see "Secrets" below):
  DATABASE_URL=postgres://moyai:...@db.example.com:5432/moyai \\
  TEMPORAL_DB_PASSWORD=... \\
  $SCRIPT_NAME --public-url https://moyai.example.com \\
    --temporal-db-addr db.example.com:5432 --temporal-db-user temporal \\
    --gateway-url https://gateway.example.com --default-model my-model

What to install:
  --components LIST          Comma-separated: postgres, temporal, opensandbox, moyai.
                             Default: temporal,opensandbox,moyai
  --with-postgres            Add an in-cluster PostgreSQL for Moyai and Temporal.
                             One pod, one volume, no backups: for evaluation only.
  --skip LIST                Remove components from the list, e.g. --skip opensandbox
  --uninstall                Remove the Helm releases of the selected components.
                             Namespaces, Secrets, volumes and CRDs are kept.

Cluster:
  --context NAME             kubectl context. Default: the current context.
  --timeout DURATION         Wait this long for each release. Default: $TIMEOUT
  -y, --yes                  Do not ask for confirmation.
  --dry-run                  Print the plan and the Helm values, change nothing.

Moyai:
  -n, --namespace NS         Default: moyai
  --release NAME             Helm release name. Default: moyai
  --version VERSION          Chart version. Default: the latest release, looked
                             up once and printed in the plan. Pass it to repeat
                             the same install.
  --chart REF                Chart reference or local path.
                             Default: oci://ghcr.io/berriai/charts/moyai
  --public-url URL           URL users open in the browser. Default:
                             http://localhost:8787, for use with a port-forward.
  --replicas N               Fixed replica count, without autoscaling.
  --min-replicas N           Autoscaling minimum. Default: 2
  --max-replicas N           Autoscaling maximum. Default: 5
  --storage-backend KIND     Checkpoint storage: postgres or s3. Default: postgres
  --s3-bucket NAME           With --storage-backend s3.
  --s3-region REGION         With --storage-backend s3.
  --s3-endpoint URL          For S3-compatible storage.
  --ingress-host HOST        Create an AWS ALB Ingress for this host. For other
                             ingress controllers, route to the Service yourself.
  --ingress-class NAME       Ingress class. Default: alb
  --warm-pool-min N          Idle sandboxes kept ready. Default: 2
  --warm-pool-max N          Default: 10. Set both to 0 to disable prewarming.
  --prepull                  Cache the sandbox image on nodes with a DaemonSet. Set
                             sandboxImagePrepull.nodeSelector in a values file to
                             match your sandbox nodes.
  --otel-endpoint URL        OTLP endpoint for telemetry. Default: none.
  -f, --values FILE          Extra Moyai values file. Repeatable; applied last.
  --set KEY=VALUE            Extra Moyai chart value. Repeatable; applied last.

Gateway and single sign-on (both can also be set later in Moyai's settings):
  --gateway-url URL          LiteLLM gateway URL.
  --default-model NAME       Model used when the user has not chosen one.
  --sso-issuer URL           OIDC issuer, e.g. https://example.okta.com/oauth2/default
  --sso-client-id ID         OIDC client ID. Needs MOYAI_SSO_CLIENT_SECRET.

PostgreSQL (--with-postgres):
  --postgres-namespace NS    Default: the Moyai namespace.
  --postgres-storage SIZE    Volume size. Default: 20Gi
  --postgres-storage-class C Default: the cluster's default StorageClass.
  --postgres-image IMAGE     Default: postgres:17

Temporal:
  --temporal-namespace NS    Kubernetes namespace. Default: temporal
  --temporal-chart REF       Chart path or OCI reference, e.g. a mirror.
                             Default: temporal from https://temporalio.github.io/helm-charts
  --temporal-chart-version V Default: $TEMPORAL_CHART_VERSION
  --temporal-db-addr H:PORT  PostgreSQL holding the two Temporal databases.
  --temporal-db-user USER    Owner of those databases. Needs TEMPORAL_DB_PASSWORD.
  --temporal-db-name NAME    Default: temporal
  --temporal-visibility-db-name NAME
                             Default: temporal_visibility
  --temporal-workflow-namespace NAME
                             Temporal namespace Moyai runs in. Default: moyai
  --temporal-values FILE     Extra Temporal values file. Repeatable.
  --temporal-address H:PORT  Use a Temporal you already run. Implies --skip temporal.

OpenSandbox:
  --opensandbox-namespace NS Controller and server namespace.
                             Default: opensandbox-system
  --sandbox-namespace NS     Namespace sandbox Pods run in. Default: opensandbox
  --opensandbox-version V    Default: $OSB_PINNED_VERSION. Another version needs
                             --opensandbox-chart, and its images are not
                             pinned by digest.
  --opensandbox-chart REF    Umbrella chart directory, .tgz or OCI reference,
                             e.g. a mirror. Default: the vendored chart in
                             charts/vendor/opensandbox, or the same commit
                             downloaded and checksum-verified.
  --opensandbox-image-registry HOST[/PATH]
                             Pull OpenSandbox images from this registry, as
                             HOST[/PATH]/opensandbox/NAME. Default:
                             $OPENSANDBOX_IMAGE_REGISTRY
  --opensandbox-scoped-rbac  Grant OpenSandbox secrets and pods/exec access in
                             the sandbox namespace only, instead of cluster-wide.
                             Needs a checkout of this repository, node and Helm 3.
  --opensandbox-values FILE  Extra OpenSandbox values file. Repeatable.
  --opensandbox-domain H:PORT
                             Use an OpenSandbox server you already run. Implies
                             --skip opensandbox. Needs OPENSANDBOX_API_KEY.
  --opensandbox-protocol P   http or https. Default: http

Secrets are read from the environment, never from flags. Each one is stored in a
Kubernetes Secret; leave a variable unset to keep a Secret that already exists.
  DATABASE_URL               Moyai PostgreSQL URL            -> $DB_SECRET
  TEMPORAL_DB_PASSWORD       Temporal database password      -> $TEMPORAL_DB_SECRET
  OPENSANDBOX_API_KEY        Generated when not set          -> $OSB_KEY_SECRET, $MOYAI_OSB_SECRET
  LITELLM_API_KEY            Optional shared gateway key     -> $GATEWAY_SECRET
  MOYAI_SSO_CLIENT_SECRET    OIDC client secret              -> $SSO_SECRET
  MOYAI_SESSION_SECRET       Generated when not set          -> $SESSION_SECRET

Every flag also has an environment variable, e.g. MOYAI_NAMESPACE, MOYAI_VERSION,
TEMPORAL_NAMESPACE, OPENSANDBOX_NAMESPACE, SANDBOX_NAMESPACE, KUBE_CONTEXT.
EOF
}

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
if [ -t 1 ]; then BOLD=$'\033[1m' DIM=$'\033[2m' RED=$'\033[31m' YELLOW=$'\033[33m' RESET=$'\033[0m'; else BOLD="" DIM="" RED="" YELLOW="" RESET=""; fi
step() { printf '\n%s==> %s%s\n' "$BOLD" "$*" "$RESET"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '%swarning:%s %s\n' "$YELLOW" "$RESET" "$*" >&2; }
die() { printf '%serror:%s %s\n' "$RED" "$RESET" "$*" >&2; exit 1; }

k() { if [ -n "$KUBE_CONTEXT" ]; then kubectl --context "$KUBE_CONTEXT" "$@"; else kubectl "$@"; fi; }
h() { if [ -n "$KUBE_CONTEXT" ]; then helm --kube-context "$KUBE_CONTEXT" "$@"; else helm "$@"; fi; }

# Run a command that changes the cluster, or print it with --dry-run.
run() {
  if [ "$DRY_RUN" != "true" ]; then "$@"; return; fi
  local tool="$1"
  shift
  case "$tool" in k) tool="kubectl" ;; h) tool="helm" ;; esac
  printf '    %s[dry-run] %s %s%s\n' "$DIM" "$tool" "$*" "$RESET"
}

has() { case ",$COMPONENTS," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }
drop_component() {
  local c out=""
  for c in $(printf '%s' "$COMPONENTS" | tr ',' ' '); do
    [ "$c" = "$1" ] || out="${out:+$out,}$c"
  done
  COMPONENTS="$out"
}

ensure_namespace() {
  k get namespace "$1" >/dev/null 2>&1 || run k create namespace "$1" >/dev/null
}
secret_exists() { k -n "$1" get secret "$2" >/dev/null 2>&1; }
secret_value() { k -n "$1" get secret "$2" -o "jsonpath={.data.$3}" | base64 --decode; }

# put_secret NAMESPACE NAME KEY VALUE. The value travels on stdin, not in argv.
put_secret() {
  if [ "$DRY_RUN" = "true" ]; then
    printf '    %s[dry-run] write Secret %s/%s (key %s)%s\n' "$DIM" "$1" "$2" "$3" "$RESET"
    return
  fi
  printf '%s' "$4" |
    k -n "$1" create secret generic "$2" --from-file="$3=/dev/stdin" --dry-run=client -o yaml |
    k apply -f - >/dev/null
}

# keep_or_put_secret NAMESPACE NAME KEY VALUE WHAT. Writes VALUE when given,
# otherwise requires the Secret to exist already.
keep_or_put_secret() {
  if [ -n "$4" ]; then
    put_secret "$1" "$2" "$3" "$4"
  elif ! secret_exists "$1" "$2"; then
    die "$5 is not set and Secret $1/$2 does not exist"
  fi
}

random_hex() { openssl rand -hex 32; }

TMP_DIR=""
cleanup() { if [ -n "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi; }
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Flags
# ---------------------------------------------------------------------------
SKIP=""
while [ $# -gt 0 ]; do
  arg="$1"
  case "$arg" in
    --*=*) val="${arg#*=}"; arg="${arg%%=*}"; has_val="inline" ;;
    *) val="${2:-}"; has_val="next" ;;
  esac
  takes_value="true"
  case "$arg" in
    -h | --help) usage; exit 0 ;;
    -y | --yes) ASSUME_YES="true"; takes_value="false" ;;
    --dry-run) DRY_RUN="true"; takes_value="false" ;;
    --uninstall) ACTION="uninstall"; takes_value="false" ;;
    --with-postgres) has postgres || COMPONENTS="postgres,$COMPONENTS"; takes_value="false" ;;
    --prepull) MOYAI_PREPULL="true"; takes_value="false" ;;
    --opensandbox-scoped-rbac) OPENSANDBOX_SCOPED_RBAC="true"; takes_value="false" ;;
    --components) COMPONENTS="$val" ;;
    --skip) SKIP="${SKIP:+$SKIP,}$val" ;;
    --context) KUBE_CONTEXT="$val" ;;
    --timeout) TIMEOUT="$val" ;;
    -n | --namespace) MOYAI_NAMESPACE="$val" ;;
    --release) MOYAI_RELEASE="$val" ;;
    --version) MOYAI_VERSION="$val" ;;
    --chart) MOYAI_CHART="$val" ;;
    --public-url) MOYAI_PUBLIC_URL="$val" ;;
    --replicas) MOYAI_REPLICAS="$val" ;;
    --min-replicas) MOYAI_MIN_REPLICAS="$val" ;;
    --max-replicas) MOYAI_MAX_REPLICAS="$val" ;;
    --storage-backend) MOYAI_STORAGE_BACKEND="$val" ;;
    --s3-bucket) MOYAI_S3_BUCKET="$val" ;;
    --s3-region) MOYAI_S3_REGION="$val" ;;
    --s3-endpoint) MOYAI_S3_ENDPOINT="$val" ;;
    --ingress-host) MOYAI_INGRESS_HOST="$val" ;;
    --ingress-class) MOYAI_INGRESS_CLASS="$val" ;;
    --warm-pool-min) MOYAI_WARM_POOL_MIN="$val" ;;
    --warm-pool-max) MOYAI_WARM_POOL_MAX="$val" ;;
    --otel-endpoint) MOYAI_OTEL_ENDPOINT="$val" ;;
    -f | --values) MOYAI_VALUES_FILES+=("$val") ;;
    --set) MOYAI_SETS+=("$val") ;;
    --gateway-url) GATEWAY_URL="$val" ;;
    --default-model) GATEWAY_DEFAULT_MODEL="$val" ;;
    --sso-issuer) SSO_ISSUER="$val" ;;
    --sso-client-id) SSO_CLIENT_ID="$val" ;;
    --postgres-namespace) POSTGRES_NAMESPACE="$val" ;;
    --postgres-storage) POSTGRES_STORAGE="$val" ;;
    --postgres-storage-class) POSTGRES_STORAGE_CLASS="$val" ;;
    --postgres-image) POSTGRES_IMAGE="$val" ;;
    --temporal-namespace) TEMPORAL_NAMESPACE="$val" ;;
    --temporal-chart) TEMPORAL_CHART="$val" ;;
    --temporal-chart-version) TEMPORAL_CHART_VERSION="$val" ;;
    --temporal-db-addr) TEMPORAL_DB_ADDR="$val" ;;
    --temporal-db-user) TEMPORAL_DB_USER="$val" ;;
    --temporal-db-name) TEMPORAL_DB_NAME="$val" ;;
    --temporal-visibility-db-name) TEMPORAL_VISIBILITY_DB_NAME="$val" ;;
    --temporal-workflow-namespace) TEMPORAL_WORKFLOW_NAMESPACE="$val" ;;
    --temporal-values) TEMPORAL_VALUES_FILES+=("$val") ;;
    --temporal-address) TEMPORAL_ADDRESS="$val"; SKIP="${SKIP:+$SKIP,}temporal" ;;
    --opensandbox-namespace) OPENSANDBOX_NAMESPACE="$val" ;;
    --sandbox-namespace) SANDBOX_NAMESPACE="$val" ;;
    --opensandbox-version) OPENSANDBOX_VERSION="$val" ;;
    --opensandbox-chart) OPENSANDBOX_CHART="$val" ;;
    --opensandbox-image-registry) OPENSANDBOX_IMAGE_REGISTRY="$val" ;;
    --opensandbox-values) OPENSANDBOX_VALUES_FILES+=("$val") ;;
    --opensandbox-domain) OPENSANDBOX_DOMAIN="$val"; SKIP="${SKIP:+$SKIP,}opensandbox" ;;
    --opensandbox-protocol) OPENSANDBOX_PROTOCOL="$val" ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
  if [ "$takes_value" = "false" ]; then
    [ "$has_val" = "next" ] || die "$arg does not take a value"
    shift
  elif [ "$has_val" = "inline" ]; then
    shift
  else
    [ $# -ge 2 ] || die "$arg needs a value"
    shift 2
  fi
done

COMPONENTS="$(printf '%s' "$COMPONENTS" | tr -d ' ')"
for c in $(printf '%s' "$SKIP" | tr ',' ' '); do drop_component "$c"; done
for c in $(printf '%s' "$COMPONENTS" | tr ',' ' '); do
  case "$c" in
    postgres | temporal | opensandbox | moyai) ;;
    *) die "unknown component: $c (expected postgres, temporal, opensandbox, moyai)" ;;
  esac
done
[ -n "$COMPONENTS" ] || die "nothing to do: every component was skipped"
POSTGRES_NAMESPACE="${POSTGRES_NAMESPACE:-$MOYAI_NAMESPACE}"

for file in ${MOYAI_VALUES_FILES[@]+"${MOYAI_VALUES_FILES[@]}"} \
  ${TEMPORAL_VALUES_FILES[@]+"${TEMPORAL_VALUES_FILES[@]}"} \
  ${OPENSANDBOX_VALUES_FILES[@]+"${OPENSANDBOX_VALUES_FILES[@]}"}; do
  [ -f "$file" ] || die "values file not found: $file"
done

for tool in kubectl helm openssl curl tar base64; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required but was not found on PATH"
done

OSB_POST_RENDERER=""
if has opensandbox && [ "$ACTION" = "install" ]; then
  if [ "$OPENSANDBOX_VERSION" != "$OSB_PINNED_VERSION" ] && [ -z "$OPENSANDBOX_CHART" ]; then
    die "this script installs OpenSandbox $OSB_PINNED_VERSION; for $OPENSANDBOX_VERSION also pass --opensandbox-chart"
  fi
  OPENSANDBOX_IMAGE_REGISTRY="${OPENSANDBOX_IMAGE_REGISTRY%/}"
  [ -n "$OPENSANDBOX_IMAGE_REGISTRY" ] || die "--opensandbox-image-registry cannot be empty"
  case "$OPENSANDBOX_SCOPED_RBAC" in
    true)
      if [ -z "$SCRIPT_DIR" ] || [ ! -f "$SCRIPT_DIR/opensandbox-scoped-rbac.mjs" ]; then
        die "--opensandbox-scoped-rbac needs scripts/opensandbox-scoped-rbac.mjs: run install.sh from a checkout of the Moyai repository"
      fi
      OSB_POST_RENDERER="$(cd "$SCRIPT_DIR" && pwd)/opensandbox-scoped-rbac.mjs"
      command -v node >/dev/null 2>&1 || die "--opensandbox-scoped-rbac needs node on PATH"
      case "$(helm version --template '{{.Version}}' 2>/dev/null)" in
        v3.*) ;;
        *) die "--opensandbox-scoped-rbac needs Helm 3, which runs post-renderers as executables" ;;
      esac
      ;;
    false) ;;
    *) die "OPENSANDBOX_SCOPED_RBAC must be true or false" ;;
  esac
fi
if [ -z "$KUBE_CONTEXT" ]; then
  KUBE_CONTEXT="$(kubectl config current-context 2>/dev/null)" || die "kubectl has no current context; pass --context"
fi
k version --request-timeout=15s >/dev/null 2>&1 || die "cannot reach the cluster for context $KUBE_CONTEXT"

confirm() {
  [ "$ASSUME_YES" = "true" ] && return 0
  [ "$DRY_RUN" = "true" ] && return 0
  local reply=""
  if [ -r /dev/tty ]; then
    printf '\n%s [y/N] ' "$1" >/dev/tty
    read -r reply </dev/tty || reply=""
  else
    die "no terminal to confirm on; pass --yes to proceed"
  fi
  case "$reply" in y | Y | yes | YES) ;; *) die "cancelled" ;; esac
}

# ---------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------
uninstall_release() {
  if h -n "$1" status "$2" >/dev/null 2>&1; then
    run h -n "$1" uninstall "$2" --wait --timeout "$TIMEOUT"
  else
    info "release $2 not found in namespace $1"
  fi
}

if [ "$ACTION" = "uninstall" ]; then
  step "Uninstall from $KUBE_CONTEXT"
  info "components: $COMPONENTS"
  confirm "Remove these Helm releases?"
  if has moyai; then uninstall_release "$MOYAI_NAMESPACE" "$MOYAI_RELEASE"; fi
  if has opensandbox; then uninstall_release "$OPENSANDBOX_NAMESPACE" opensandbox; fi
  if has temporal; then uninstall_release "$TEMPORAL_NAMESPACE" temporal; fi
  if has postgres; then
    run k -n "$POSTGRES_NAMESPACE" delete statefulset,service "$POSTGRES_NAME" --ignore-not-found
  fi
  step "Done"
  info "Namespaces, Secrets, PostgreSQL volumes and OpenSandbox CRDs were kept."
  info "Delete the namespaces to remove them, once nothing else uses them."
  exit 0
fi

# ---------------------------------------------------------------------------
# Resolve how the components reach each other, and check inputs up front.
# ---------------------------------------------------------------------------
POSTGRES_HOST="$POSTGRES_NAME.$POSTGRES_NAMESPACE.svc.cluster.local"

if has temporal; then
  TEMPORAL_ADDRESS="temporal-frontend.$TEMPORAL_NAMESPACE.svc.cluster.local:7233"
  if has postgres; then
    [ -z "$TEMPORAL_DB_ADDR" ] || die "--temporal-db-addr cannot be combined with --with-postgres"
    TEMPORAL_DB_ADDR="$POSTGRES_HOST:5432"
    TEMPORAL_DB_USER="$POSTGRES_USER"
  else
    [ -n "$TEMPORAL_DB_ADDR" ] || die "Temporal needs PostgreSQL: pass --temporal-db-addr and --temporal-db-user, or --with-postgres"
    [ -n "$TEMPORAL_DB_USER" ] || die "--temporal-db-user is required with --temporal-db-addr"
  fi
fi

if has opensandbox; then
  OPENSANDBOX_DOMAIN="opensandbox-server.$OPENSANDBOX_NAMESPACE.svc.cluster.local:80"
  OPENSANDBOX_PROTOCOL="http"
  if ! h -n "$OPENSANDBOX_NAMESPACE" status opensandbox >/dev/null 2>&1 &&
    k get crd batchsandboxes.sandbox.opensandbox.io >/dev/null 2>&1; then
    die "this cluster already has OpenSandbox CRDs from another install. Reuse that install with --opensandbox-domain HOST:PORT and OPENSANDBOX_API_KEY"
  fi
fi

if has moyai; then
  [ -n "$TEMPORAL_ADDRESS" ] || die "Moyai needs Temporal: keep the temporal component or pass --temporal-address"
  [ -n "$OPENSANDBOX_DOMAIN" ] || die "Moyai needs OpenSandbox: keep the opensandbox component or pass --opensandbox-domain"
  case "$MOYAI_STORAGE_BACKEND" in
    postgres) ;;
    s3) [ -n "$MOYAI_S3_BUCKET" ] || die "--storage-backend s3 needs --s3-bucket" ;;
    *) die "--storage-backend must be postgres or s3" ;;
  esac
  if [ -n "$SSO_ISSUER" ] && [ -z "$SSO_CLIENT_ID" ]; then die "--sso-issuer needs --sso-client-id"; fi
  if has postgres && [ -n "${DATABASE_URL:-}" ]; then die "DATABASE_URL cannot be combined with --with-postgres"; fi
  if [ -z "$MOYAI_PUBLIC_URL" ]; then
    if [ -n "$MOYAI_INGRESS_HOST" ]; then MOYAI_PUBLIC_URL="https://$MOYAI_INGRESS_HOST"; else MOYAI_PUBLIC_URL="http://localhost:8787"; fi
  fi
fi

# Install an explicit chart version, so running the script again repeats it.
MOYAI_VERSION_NOTE=""
if has moyai && [ -z "$MOYAI_VERSION" ]; then
  MOYAI_VERSION="$(helm show chart "$MOYAI_CHART" 2>/dev/null | awk '/^version:/ { gsub(/["\047]/, "", $2); print $2; exit }')" || true
  [ -n "$MOYAI_VERSION" ] || die "could not look up the latest version of $MOYAI_CHART; pass --version"
  MOYAI_VERSION_NOTE=" (latest; pass --version $MOYAI_VERSION to repeat this install)"
fi

# ---------------------------------------------------------------------------
# Plan
# ---------------------------------------------------------------------------
step "Plan"
info "cluster:      $KUBE_CONTEXT"
info "components:   $COMPONENTS"
if has postgres; then info "postgres:     namespace $POSTGRES_NAMESPACE, $POSTGRES_IMAGE, $POSTGRES_STORAGE volume (evaluation only)"; fi
if has temporal; then
  info "temporal:     namespace $TEMPORAL_NAMESPACE, chart ${TEMPORAL_CHART:-temporal} $TEMPORAL_CHART_VERSION, database $TEMPORAL_DB_USER@$TEMPORAL_DB_ADDR"
elif has moyai; then
  info "temporal:     existing, $TEMPORAL_ADDRESS"
fi
if has opensandbox; then
  info "opensandbox:  namespace $OPENSANDBOX_NAMESPACE, sandboxes in $SANDBOX_NAMESPACE, version $OPENSANDBOX_VERSION"
  info "              chart ${OPENSANDBOX_CHART:-commit $OSB_PINNED_COMMIT}, images from $OPENSANDBOX_IMAGE_REGISTRY"
  if [ "$OPENSANDBOX_SCOPED_RBAC" = "true" ]; then info "              secrets and pods/exec access limited to $SANDBOX_NAMESPACE"; fi
elif has moyai; then
  info "opensandbox:  existing, $OPENSANDBOX_PROTOCOL://$OPENSANDBOX_DOMAIN"
fi
if has moyai; then
  info "moyai:        namespace $MOYAI_NAMESPACE, release $MOYAI_RELEASE, chart $MOYAI_CHART $MOYAI_VERSION$MOYAI_VERSION_NOTE"
  info "public URL:   $MOYAI_PUBLIC_URL"
fi
confirm "Install into this cluster?"

TMP_DIR="$(mktemp -d)"

# ---------------------------------------------------------------------------
# PostgreSQL (evaluation only)
# ---------------------------------------------------------------------------
POSTGRES_PASSWORD=""

install_postgres() {
  step "PostgreSQL"
  ensure_namespace "$POSTGRES_NAMESPACE"
  if secret_exists "$POSTGRES_NAMESPACE" "$POSTGRES_NAME"; then
    POSTGRES_PASSWORD="$(secret_value "$POSTGRES_NAMESPACE" "$POSTGRES_NAME" password)"
  else
    POSTGRES_PASSWORD="$(random_hex)"
    put_secret "$POSTGRES_NAMESPACE" "$POSTGRES_NAME" password "$POSTGRES_PASSWORD"
  fi

  local storage_class=""
  if [ -n "$POSTGRES_STORAGE_CLASS" ]; then storage_class="storageClassName: \"$POSTGRES_STORAGE_CLASS\""; fi
  cat >"$TMP_DIR/postgres.yaml" <<EOF
apiVersion: v1
kind: Service
metadata:
  name: $POSTGRES_NAME
  labels: {app.kubernetes.io/name: $POSTGRES_NAME}
spec:
  clusterIP: None
  selector: {app.kubernetes.io/name: $POSTGRES_NAME}
  ports:
    - {name: postgres, port: 5432}
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: $POSTGRES_NAME
  labels: {app.kubernetes.io/name: $POSTGRES_NAME}
spec:
  serviceName: $POSTGRES_NAME
  replicas: 1
  selector:
    matchLabels: {app.kubernetes.io/name: $POSTGRES_NAME}
  template:
    metadata:
      labels: {app.kubernetes.io/name: $POSTGRES_NAME}
    spec:
      securityContext: {fsGroup: 999}
      containers:
        - name: postgres
          image: "$POSTGRES_IMAGE"
          args: ["-c", "max_connections=300"]
          ports:
            - {name: postgres, containerPort: 5432}
          env:
            - {name: POSTGRES_USER, value: $POSTGRES_USER}
            - {name: POSTGRES_DB, value: moyai}
            - {name: PGDATA, value: /var/lib/postgresql/data/pgdata}
            - name: POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef: {name: $POSTGRES_NAME, key: password}
          readinessProbe:
            exec: {command: [pg_isready, -U, $POSTGRES_USER, -d, moyai]}
            periodSeconds: 5
          resources:
            requests: {cpu: 250m, memory: 512Mi}
          volumeMounts:
            - {name: data, mountPath: /var/lib/postgresql/data}
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        $storage_class
        resources:
          requests: {storage: $POSTGRES_STORAGE}
EOF
  run k -n "$POSTGRES_NAMESPACE" apply -f "$TMP_DIR/postgres.yaml"
  run k -n "$POSTGRES_NAMESPACE" rollout status "statefulset/$POSTGRES_NAME" --timeout "$TIMEOUT"

  [ "$DRY_RUN" = "true" ] && return 0
  local db
  for db in "$TEMPORAL_DB_NAME" "$TEMPORAL_VISIBILITY_DB_NAME"; do
    if [ "$(k -n "$POSTGRES_NAMESPACE" exec "$POSTGRES_NAME-0" -- psql -U "$POSTGRES_USER" -d moyai -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'")" != "1" ]; then
      k -n "$POSTGRES_NAMESPACE" exec "$POSTGRES_NAME-0" -- createdb -U "$POSTGRES_USER" "$db"
      info "created database $db"
    fi
  done
}

# ---------------------------------------------------------------------------
# Temporal
# ---------------------------------------------------------------------------
install_temporal() {
  step "Temporal"
  ensure_namespace "$TEMPORAL_NAMESPACE"
  local password="${TEMPORAL_DB_PASSWORD:-}"
  if has postgres; then password="$POSTGRES_PASSWORD"; fi
  if [ "$DRY_RUN" != "true" ] || [ -n "$password" ]; then
    keep_or_put_secret "$TEMPORAL_NAMESPACE" "$TEMPORAL_DB_SECRET" password "$password" TEMPORAL_DB_PASSWORD
  fi

  store() {
    cat <<EOF
          sql:
            pluginName: postgres12
            driverName: postgres12
            databaseName: "$1"
            connectAddr: "$TEMPORAL_DB_ADDR"
            connectProtocol: tcp
            user: "$TEMPORAL_DB_USER"
            existingSecret: $TEMPORAL_DB_SECRET
            manageSchema: true
EOF
  }
  {
    cat <<EOF
server:
  config:
    persistence:
      numHistoryShards: 512
      datastores:
        default:
EOF
    store "$TEMPORAL_DB_NAME"
    printf '        visibility:\n'
    store "$TEMPORAL_VISIBILITY_DB_NAME"
    cat <<EOF
    namespaces:
      create: true
      namespace:
        - name: "$TEMPORAL_WORKFLOW_NAMESPACE"
          retention: 3d
EOF
  } >"$TMP_DIR/temporal-values.yaml"

  local args=(-n "$TEMPORAL_NAMESPACE" upgrade --install temporal)
  if [ -n "$TEMPORAL_CHART" ]; then
    args+=("$TEMPORAL_CHART")
  else
    args+=(temporal --repo https://temporalio.github.io/helm-charts)
  fi
  args+=(--version "$TEMPORAL_CHART_VERSION" --wait --timeout "$TIMEOUT" -f "$TMP_DIR/temporal-values.yaml")
  local file
  for file in ${TEMPORAL_VALUES_FILES[@]+"${TEMPORAL_VALUES_FILES[@]}"}; do args+=(-f "$file"); done
  if [ "$DRY_RUN" = "true" ]; then sed 's/^/    /' "$TMP_DIR/temporal-values.yaml"; fi
  run h "${args[@]}"
}

# ---------------------------------------------------------------------------
# OpenSandbox
# ---------------------------------------------------------------------------
OSB_API_KEY="${OPENSANDBOX_API_KEY:-}"

# osb_tag NAME and osb_image NAME: the tag, and the full reference, of an
# OpenSandbox image. The pinned release is also pinned by digest.
osb_tag() {
  if [ "$OPENSANDBOX_VERSION" = "$OSB_PINNED_VERSION" ]; then
    printf 'release-%s@%s' "$OPENSANDBOX_VERSION" "$(osb_digest "$1")"
  else
    printf 'release-%s' "$OPENSANDBOX_VERSION"
  fi
}
osb_image() { printf '%s/opensandbox/%s:%s' "$OPENSANDBOX_IMAGE_REGISTRY" "$1" "$(osb_tag "$1")"; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

# Set OSB_CHART_PATH to a local copy of the OpenSandbox umbrella chart with its
# subcharts in charts/. OpenSandbox publishes the chart in its source tree, not
# in a chart repository.
OSB_CHART_PATH=""
prepare_opensandbox_chart() {
  local root="$TMP_DIR/opensandbox"
  local vendored="${SCRIPT_DIR:+$SCRIPT_DIR/../charts/vendor/opensandbox}"
  mkdir -p "$root"
  case "$OPENSANDBOX_CHART" in
    oci://*)
      info "pulling $OPENSANDBOX_CHART $OPENSANDBOX_VERSION"
      helm pull "$OPENSANDBOX_CHART" --version "$OPENSANDBOX_VERSION" --untar --untardir "$root" >/dev/null
      ;;
    "")
      if [ -n "$vendored" ] && [ -f "$vendored/opensandbox/Chart.yaml" ]; then
        info "using the OpenSandbox chart vendored in charts/vendor/opensandbox"
        cp -R "$vendored/." "$root/"
      else
        info "downloading OpenSandbox $OSB_PINNED_VERSION, commit $OSB_PINNED_COMMIT"
        local archive="$TMP_DIR/opensandbox-src.tar.gz"
        # supply-chain-allow: pinned commit archive, verified against OSB_SOURCE_SHA256 by sha256_of (sha256sum or shasum -a 256) below
        curl -fsSL -o "$archive" "https://github.com/opensandbox-group/OpenSandbox/archive/$OSB_PINNED_COMMIT.tar.gz"
        [ "$(sha256_of "$archive")" = "$OSB_SOURCE_SHA256" ] ||
          die "the OpenSandbox source archive does not match its pinned checksum"
        tar -xzf "$archive" -C "$root" --strip-components 3 "OpenSandbox-$OSB_PINNED_COMMIT/manifests/charts"
      fi
      ;;
    *)
      if [ -d "$OPENSANDBOX_CHART" ]; then
        # Used in place: an unpackaged umbrella chart finds its subcharts in ../
        OSB_CHART_PATH="${OPENSANDBOX_CHART%/}"
        if [ ! -d "$OSB_CHART_PATH/charts" ]; then helm dependency build "$OSB_CHART_PATH" >/dev/null; fi
        return
      fi
      [ -f "$OPENSANDBOX_CHART" ] || die "OpenSandbox chart not found: $OPENSANDBOX_CHART"
      tar -xzf "$OPENSANDBOX_CHART" -C "$root"
      ;;
  esac
  local found
  found="$(find "$root" -mindepth 2 -maxdepth 2 -name Chart.yaml -exec grep -l '^name: opensandbox$' {} + | head -n 1)"
  [ -n "$found" ] || die "no opensandbox umbrella chart in ${OPENSANDBOX_CHART:-the OpenSandbox source}"
  OSB_CHART_PATH="${found%/Chart.yaml}"
  if [ ! -d "$OSB_CHART_PATH/charts" ]; then helm dependency build "$OSB_CHART_PATH" >/dev/null; fi
}

install_opensandbox() {
  step "OpenSandbox"
  ensure_namespace "$OPENSANDBOX_NAMESPACE"
  ensure_namespace "$SANDBOX_NAMESPACE"
  if [ -z "$OSB_API_KEY" ]; then
    if secret_exists "$OPENSANDBOX_NAMESPACE" "$OSB_KEY_SECRET"; then
      OSB_API_KEY="$(secret_value "$OPENSANDBOX_NAMESPACE" "$OSB_KEY_SECRET" OPENSANDBOX_API_KEY)"
    else
      OSB_API_KEY="$(random_hex)"
    fi
  fi
  put_secret "$OPENSANDBOX_NAMESPACE" "$OSB_KEY_SECRET" OPENSANDBOX_API_KEY "$OSB_API_KEY"

  prepare_opensandbox_chart
  local chart="$OSB_CHART_PATH"
  local server
  server="$(find "$chart/charts" -maxdepth 1 -name 'opensandbox-server*' 2>/dev/null | head -n 1)"
  [ -n "$server" ] || die "the OpenSandbox chart at $chart has no opensandbox-server subchart"

  cat >"$TMP_DIR/opensandbox-values.yaml" <<EOF
base:
  fastSandbox:
    namespaces:
      createSystem: false
      system: "$OPENSANDBOX_NAMESPACE"
opensandbox-controller:
  namespaceOverride: "$OPENSANDBOX_NAMESPACE"
  controller:
    image:
      repository: "$OPENSANDBOX_IMAGE_REGISTRY/opensandbox/controller"
      tag: "$(osb_tag controller)"
    snapshot:
      imageCommitterImage: "$(osb_image image-committer)"
opensandbox-server:
  namespaceOverride: "$OPENSANDBOX_NAMESPACE"
  server:
    image:
      repository: "$OPENSANDBOX_IMAGE_REGISTRY/opensandbox/server"
      tag: "$(osb_tag server)"
    env:
      - name: OPENSANDBOX_SERVER_API_KEY
        valueFrom:
          secretKeyRef:
            name: $OSB_KEY_SECRET
            key: OPENSANDBOX_API_KEY
EOF
  # The sandbox namespace and two of the images live inside the server's TOML
  # config: take the chart's own config and change those lines.
  local toml="$TMP_DIR/opensandbox-config.toml"
  helm show values "$server" | awk '
    /^configToml:/ { on = 1; next }
    on && /^[^[:space:]#]/ { on = 0 }
    on { sub(/^  /, ""); print }' |
    awk -v ns="$SANDBOX_NAMESPACE" -v execd="$(osb_image execd)" -v egress="$(osb_image egress)" '
      /^\[/ { section = $0 }
      section == "[runtime]" && /^execd_image = / { $0 = "execd_image = \"" execd "\""; n_execd++ }
      section == "[kubernetes]" && /^namespace = / { $0 = "namespace = \"" ns "\""; n_ns++ }
      section == "[egress]" && /^image = / { $0 = "image = \"" egress "\""; n_egress++ }
      { print }
      END { if (n_execd != 1 || n_ns != 1 || n_egress != 1) exit 1 }' >"$toml" ||
    die "could not set the sandbox namespace and images in the OpenSandbox $OPENSANDBOX_VERSION server config; set configToml with --opensandbox-values"
  {
    printf '  configToml: |\n'
    sed 's/^/    /' "$toml"
  } >>"$TMP_DIR/opensandbox-values.yaml"

  local args=(-n "$OPENSANDBOX_NAMESPACE" upgrade --install opensandbox "$chart"
    --wait --timeout "$TIMEOUT" -f "$TMP_DIR/opensandbox-values.yaml")
  if [ -n "$OSB_POST_RENDERER" ]; then
    args+=(--post-renderer "$OSB_POST_RENDERER" --post-renderer-args "$SANDBOX_NAMESPACE")
  fi
  local file
  for file in ${OPENSANDBOX_VALUES_FILES[@]+"${OPENSANDBOX_VALUES_FILES[@]}"}; do args+=(-f "$file"); done
  if [ "$DRY_RUN" = "true" ]; then sed 's/^/    /' "$TMP_DIR/opensandbox-values.yaml"; fi
  run h "${args[@]}"
}

# ---------------------------------------------------------------------------
# Moyai
# ---------------------------------------------------------------------------
install_moyai() {
  step "Moyai"
  ensure_namespace "$MOYAI_NAMESPACE"

  local database_url="${DATABASE_URL:-}"
  if has postgres; then
    database_url="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@$POSTGRES_HOST:5432/moyai"
  fi
  if [ "$DRY_RUN" != "true" ] || [ -n "$database_url" ]; then
    keep_or_put_secret "$MOYAI_NAMESPACE" "$DB_SECRET" DATABASE_URL "$database_url" DATABASE_URL
  fi

  # The session secret signs sign-in cookies: keep the one already in the cluster.
  if [ -n "${MOYAI_SESSION_SECRET:-}" ]; then
    put_secret "$MOYAI_NAMESPACE" "$SESSION_SECRET" MOYAI_SESSION_SECRET "$MOYAI_SESSION_SECRET"
  elif ! secret_exists "$MOYAI_NAMESPACE" "$SESSION_SECRET"; then
    put_secret "$MOYAI_NAMESPACE" "$SESSION_SECRET" MOYAI_SESSION_SECRET "$(random_hex)"
  fi

  if [ "$DRY_RUN" != "true" ] || [ -n "$OSB_API_KEY" ]; then
    keep_or_put_secret "$MOYAI_NAMESPACE" "$MOYAI_OSB_SECRET" OPENSANDBOX_API_KEY "$OSB_API_KEY" OPENSANDBOX_API_KEY
  fi

  local gateway_secret=""
  if [ -n "${LITELLM_API_KEY:-}" ]; then
    put_secret "$MOYAI_NAMESPACE" "$GATEWAY_SECRET" LITELLM_API_KEY "$LITELLM_API_KEY"
    gateway_secret="$GATEWAY_SECRET"
  elif secret_exists "$MOYAI_NAMESPACE" "$GATEWAY_SECRET"; then
    gateway_secret="$GATEWAY_SECRET"
  fi

  if [ -n "$SSO_ISSUER" ] && { [ "$DRY_RUN" != "true" ] || [ -n "${MOYAI_SSO_CLIENT_SECRET:-}" ]; }; then
    keep_or_put_secret "$MOYAI_NAMESPACE" "$SSO_SECRET" MOYAI_SSO_CLIENT_SECRET "${MOYAI_SSO_CLIENT_SECRET:-}" MOYAI_SSO_CLIENT_SECRET
  fi

  local values="$TMP_DIR/moyai-values.yaml"
  {
    cat <<EOF
publicUrl: "$MOYAI_PUBLIC_URL"
database:
  existingSecret: $DB_SECRET
storage:
  backend: $MOYAI_STORAGE_BACKEND
EOF
    if [ -n "$MOYAI_S3_BUCKET" ]; then printf '  s3Bucket: "%s"\n' "$MOYAI_S3_BUCKET"; fi
    if [ -n "$MOYAI_S3_REGION" ]; then printf '  s3Region: "%s"\n' "$MOYAI_S3_REGION"; fi
    if [ -n "$MOYAI_S3_ENDPOINT" ]; then printf '  s3Endpoint: "%s"\n' "$MOYAI_S3_ENDPOINT"; fi
    if [ -n "$MOYAI_REPLICAS" ]; then
      printf 'replicaCount: %s\nautoscaling:\n  enabled: false\n' "$MOYAI_REPLICAS"
    else
      printf 'autoscaling:\n  enabled: true\n  minReplicas: %s\n  maxReplicas: %s\n' "$MOYAI_MIN_REPLICAS" "$MOYAI_MAX_REPLICAS"
    fi
    cat <<EOF
opensandbox:
  domain: "$OPENSANDBOX_DOMAIN"
  protocol: $OPENSANDBOX_PROTOCOL
  apiKeyExistingSecret: $MOYAI_OSB_SECRET
EOF
    if [ -n "$MOYAI_WARM_POOL_MIN" ]; then printf '  warmPoolMin: %s\n' "$MOYAI_WARM_POOL_MIN"; fi
    if [ -n "$MOYAI_WARM_POOL_MAX" ]; then printf '  warmPoolMax: %s\n' "$MOYAI_WARM_POOL_MAX"; fi
    cat <<EOF
temporal:
  address: "$TEMPORAL_ADDRESS"
  namespace: "$TEMPORAL_WORKFLOW_NAMESPACE"
auth:
  mode: accounts
  sessionSecretExistingSecret: $SESSION_SECRET
EOF
    if [ -n "$SSO_ISSUER" ]; then
      printf '  sso:\n    issuer: "%s"\n    clientId: "%s"\n    clientSecretExistingSecret: %s\n' "$SSO_ISSUER" "$SSO_CLIENT_ID" "$SSO_SECRET"
    fi
    if [ -n "$GATEWAY_URL$GATEWAY_DEFAULT_MODEL$gateway_secret" ]; then
      printf 'gateway:\n'
      if [ -n "$GATEWAY_URL" ]; then printf '  apiBase: "%s"\n' "$GATEWAY_URL"; fi
      if [ -n "$GATEWAY_DEFAULT_MODEL" ]; then printf '  defaultModel: "%s"\n' "$GATEWAY_DEFAULT_MODEL"; fi
      if [ -n "$gateway_secret" ]; then printf '  existingSecret: %s\n' "$gateway_secret"; fi
    fi
    printf 'otel:\n  endpoint: "%s"\n' "$MOYAI_OTEL_ENDPOINT"
    if [ "$MOYAI_PREPULL" = "true" ]; then printf 'sandboxImagePrepull:\n  enabled: true\n'; fi
    if [ -n "$MOYAI_INGRESS_HOST" ]; then
      printf 'ingress:\n  enabled: true\n  host: "%s"\n' "$MOYAI_INGRESS_HOST"
      if [ -n "$MOYAI_INGRESS_CLASS" ]; then printf '  className: "%s"\n' "$MOYAI_INGRESS_CLASS"; fi
    fi
  } >"$values"

  local args=(-n "$MOYAI_NAMESPACE" upgrade --install "$MOYAI_RELEASE" "$MOYAI_CHART"
    --version "$MOYAI_VERSION" --wait --timeout "$TIMEOUT" -f "$values")
  local item
  for item in ${MOYAI_VALUES_FILES[@]+"${MOYAI_VALUES_FILES[@]}"}; do args+=(-f "$item"); done
  for item in ${MOYAI_SETS[@]+"${MOYAI_SETS[@]}"}; do args+=(--set "$item"); done
  if [ "$DRY_RUN" = "true" ]; then sed 's/^/    /' "$values"; fi
  run h "${args[@]}"
}

if has postgres; then install_postgres; fi
if has temporal; then install_temporal; fi
if has opensandbox; then install_opensandbox; fi
if has moyai; then install_moyai; fi

# ---------------------------------------------------------------------------
# Next steps
# ---------------------------------------------------------------------------
step "Done"
[ "$DRY_RUN" = "true" ] && { info "Dry run: nothing was changed."; exit 0; }
if has moyai; then
  service="$(k -n "$MOYAI_NAMESPACE" get service -l "app.kubernetes.io/instance=$MOYAI_RELEASE,app.kubernetes.io/name=moyai" -o name 2>/dev/null | head -n 1)"
  case "$MOYAI_PUBLIC_URL" in
    http://localhost:*)
      info "Reach Moyai with a port-forward, then open $MOYAI_PUBLIC_URL"
      info "  kubectl --context $KUBE_CONTEXT -n $MOYAI_NAMESPACE port-forward ${service:-service/$MOYAI_RELEASE} ${MOYAI_PUBLIC_URL##*:}:8787"
      ;;
    *)
      if [ -z "$MOYAI_INGRESS_HOST" ]; then
        info "Route $MOYAI_PUBLIC_URL to ${service:-the Moyai Service} port 8787 in namespace $MOYAI_NAMESPACE."
      fi
      info "Open $MOYAI_PUBLIC_URL"
      ;;
  esac
  info "The first visitor creates the admin account. Restrict access until you have."
  if [ -z "$GATEWAY_URL" ]; then info "No gateway was set: connect one in Settings before starting a session."; fi
  info "Then connect Okta, LiteLLM, GitHub and Slack from Settings: docs/deploy.md"
fi
