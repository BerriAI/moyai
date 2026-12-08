{{/* Workload metadata and placement share validation, never selector identity. */}}
{{- define "moyai.validateLabelMap" -}}
{{- $path := .path -}}
{{- if not (kindIs "map" .values) }}{{ fail (printf "%s must be a string map" $path) }}{{ end -}}
{{- range $key, $value := .values -}}
  {{- $parts := splitList "/" $key -}}
  {{- $name := last $parts -}}
  {{- if or (gt (len $parts) 2) (gt (len $name) 63) (not (regexMatch "^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$" $name)) -}}
    {{- fail (printf "%s contains an invalid Kubernetes label key" $path) -}}
  {{- end -}}
  {{- if eq (len $parts) 2 -}}
    {{- $prefix := first $parts -}}
    {{- if or (gt (len $prefix) 253) (not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$" $prefix)) -}}
      {{- fail (printf "%s contains an invalid Kubernetes label prefix" $path) -}}
    {{- end -}}
  {{- end -}}
  {{- if not (kindIs "string" $value) }}{{ fail (printf "%s values must be strings" $path) }}{{ end -}}
  {{- if or (gt (len $value) 63) (not (regexMatch "^$|^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$" $value)) -}}
    {{- fail (printf "%s contains an invalid Kubernetes label value" $path) -}}
  {{- end -}}
  {{- if and $.reserved (or (has $key (list "app" "app.kubernetes.io/instance" "app.kubernetes.io/component" "pod-template-hash")) (hasPrefix "moyai.ai/" $key)) -}}
    {{- fail (printf "%s uses reserved workload label %s" $path $key) -}}
  {{- end -}}
{{- end -}}
{{- end -}}

{{- define "moyai.extraLabels" -}}
{{- $workload := .workload -}}
{{- if not (has $workload (list "application" "temporal" "postgresql")) }}{{ fail "unknown chart workload" }}{{ end -}}
{{- $common := .root.Values.commonLabels -}}
{{- $specific := (index .root.Values $workload).labels -}}
{{- include "moyai.validateLabelMap" (dict "path" "commonLabels" "values" $common "reserved" true) -}}
{{- include "moyai.validateLabelMap" (dict "path" (printf "%s.labels" $workload) "values" $specific "reserved" true) -}}
{{- mergeOverwrite (deepCopy $common) $specific | toJson -}}
{{- end -}}

{{- define "moyai.podPlacement" -}}
{{- $workload := .workload -}}
{{- if not (has $workload (list "application" "temporal" "postgresql")) }}{{ fail "unknown chart workload" }}{{ end -}}
{{- $values := index .root.Values $workload -}}
{{- if eq $workload "application" }}{{ $values = .root.Values }}{{ end -}}
{{- include "moyai.validateLabelMap" (dict "path" (printf "%s nodeSelector" $workload) "values" $values.nodeSelector "reserved" false) -}}
{{- range $key := list "nodeSelector" "tolerations" "affinity" -}}
  {{- if or (eq $workload "application") (index $values $key) }}
{{ $key }}: {{ index $values $key | toJson }}
  {{- end -}}
{{- end -}}
{{- end -}}

{{- define "moyai.validateValues" -}}
{{- if eq .Values.application.mode "highAvailability" -}}
  {{- $secret := .Values.application.highAvailability.installationSecret -}}
  {{- if or (not $secret) (has $secret (list .Values.databaseSecret .Values.runtimeSecret .Values.lambdaGuest.supervisorSecret)) -}}
    {{- fail "highAvailability requires a dedicated application.highAvailability.installationSecret containing the activated installation.json" -}}
  {{- end -}}
  {{- if or .Values.postgresql.enabled (and .Values.temporal.bundled (lt (int .Values.temporal.replicas) 2)) -}}
    {{- fail "highAvailability requires external highly available PostgreSQL, and external Temporal or temporal.replicas of at least 2" -}}
  {{- end -}}
{{- end -}}
{{- if and (gt (int .Values.temporal.replicas) 1) (not .Values.temporal.persistence) -}}
  {{- fail "temporal.replicas above 1 requires temporal.persistence" -}}
{{- end -}}
{{- with .Values.lambdaGuest.supervisorSecret -}}
  {{- if has . (list $.Values.runtimeSecret $.Values.databaseSecret) -}}
    {{- fail "lambdaGuest.supervisorSecret must be separate from the runtime and database Secrets" -}}
  {{- end -}}
  {{- if or $.Values.kubernetesSandbox.enabled (ne (get $.Values.config "SANDBOX_PROVIDER") "lambda") -}}
    {{- fail "lambdaGuest.supervisorSecret requires config.SANDBOX_PROVIDER=lambda and kubernetesSandbox.enabled=false" -}}
  {{- end -}}
{{- end -}}
{{- range $workload := list "application" "temporal" "postgresql" -}}
  {{- $_ := include "moyai.extraLabels" (dict "root" $ "workload" $workload) -}}
  {{- $_ := include "moyai.podPlacement" (dict "root" $ "workload" $workload) -}}
{{- end -}}
{{- if and .Values.application.suspended (ne .Values.application.mode "singlePod") -}}
  {{- fail "application.suspended requires application.mode=singlePod" -}}
{{- end -}}
{{- with .Values.temporal.persistence -}}
  {{- $persistence := . -}}
  {{- if not $.Values.temporal.bundled }}{{ fail "temporal.persistence requires temporal.bundled=true" }}{{ end -}}
  {{- if eq $.Values.application.mode "externalFleets" }}{{ fail "temporal.persistence requires application.mode=singlePod or highAvailability" }}{{ end -}}
  {{- if eq .database .visibilityDatabase }}{{ fail "temporal.persistence.database and visibilityDatabase must be distinct" }}{{ end -}}
  {{- range $key := list "database" "visibilityDatabase" "user" -}}
    {{- if gt (len (index $persistence $key)) 63 }}{{ fail "temporal.persistence database/user names must be at most 63 UTF-8 bytes" }}{{ end -}}
  {{- end -}}
  {{- range $key := list "database" "visibilityDatabase" -}}
    {{- if regexMatch "[%?#\\x00-\\x1f\\x7f]" (index $persistence $key) -}}
      {{- fail (printf "temporal.persistence.%s: pinned Temporal 1.32.1 PostgreSQL plugin cannot safely represent database names containing %%, ?, #, ASCII controls (0x00-0x1f) or DEL (0x7f); use a compatible database name" $key) -}}
    {{- end -}}
  {{- end -}}
  {{- range $ref := list .passwordSecretRef .tls.caSecretRef -}}
    {{- if or (eq $ref.key ".") (hasPrefix ".." $ref.key) }}{{ fail "temporal.persistence Secret keys must not be . or begin with .." }}{{ end -}}
  {{- end -}}
  {{- range $part := splitList "." .host -}}
    {{- if gt (len $part) 63 }}{{ fail "temporal.persistence.host DNS labels must be at most 63 bytes" }}{{ end -}}
  {{- end -}}
  {{- if regexMatch "^[0-9.]+$" .host -}}
    {{- $parts := splitList "." .host -}}
    {{- if ne (len $parts) 4 }}{{ fail "temporal.persistence.host must be a DNS hostname or IPv4 address" }}{{ end -}}
    {{- range $part := $parts -}}
      {{- if or (not (regexMatch "^(0|[1-9][0-9]{0,2})$" $part)) (gt (int $part) 255) }}{{ fail "temporal.persistence.host must be a DNS hostname or IPv4 address" }}{{ end -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- end -}}
