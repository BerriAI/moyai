# Creates the secret proxy's keys once. An existing Secret is never changed.
set -euo pipefail
account=${ACCOUNT_DIR:-/var/run/secrets/kubernetes.io/serviceaccount}
url="${API_SERVER:-https://kubernetes.default.svc}/api/v1/namespaces/$NAMESPACE/secrets"
request() {
  curl -sS --max-time 30 --retry 5 --retry-connrefused --cacert "$account/ca.crt" \
    -H @<(printf 'Authorization: Bearer %s' "$(cat "$account/token")") -o /dev/null -w '%{http_code}' "$@"
}

status=$(request "$url/$SECRET_NAME")
if [ "$status" = 200 ]; then echo "Keys already exist."; exit 0; fi
if [ "$status" != 404 ]; then echo "Could not check for the keys: HTTP $status" >&2; exit 1; fi

umask 077
cd "$(mktemp -d)"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
  -keyout ca.key -out ca.crt -subj "/CN=Moyai secret proxy" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign"
openssl genpkey -algorithm ed25519 -out signing.key
openssl pkey -in signing.key -pubout -out signing.pub
openssl rand -hex 32 | tr -d '\n' > token
{
  printf '{"apiVersion":"v1","kind":"Secret","type":"Opaque","metadata":{"name":"%s"},"data":{' "$SECRET_NAME"
  separator=
  for key in ca.crt ca.key signing.key signing.pub token; do
    printf '%s"%s":"%s"' "$separator" "$key" "$(openssl base64 -A -in "$key")"
    separator=,
  done
  printf '}}'
} > secret.json
status=$(request -H 'Content-Type: application/json' --data-binary @secret.json "$url")
case $status in
  201) echo "Created the keys." ;;
  409) echo "Keys already exist." ;;
  *) echo "Could not save the keys: HTTP $status" >&2; exit 1 ;;
esac
