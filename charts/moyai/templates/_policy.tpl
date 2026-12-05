{{/* Generated from application Settings metadata; no chart-maintained key lists. */}}
{{- define "moyai.configPolicy" -}}
{{- $json := required "chart is missing its generated configuration policy; rebuild the matching release package" (.Files.Get "files/config-policy.json") -}}
{{- $policy := mustFromJson $json -}}
{{- if ne (int $policy.version) 1 }}{{ fail "unsupported chart configuration policy version" }}{{ end -}}
{{- $json -}}
{{- end -}}

{{- define "moyai.validateConfig" -}}
{{- $config := .root.Values.config -}}
{{- if not (kindIs "map" $config) }}{{ fail "config must be a map of environment keys to scalar values" }}{{ end -}}
{{- $normalized := dict -}}
{{- range $key, $value := $config -}}
  {{- if not (regexMatch "^[A-Za-z_][A-Za-z0-9_]*$" $key) }}{{ fail "config contains an invalid environment key" }}{{ end -}}
  {{- if or (kindIs "map" $value) (kindIs "slice" $value) (kindIs "invalid" $value) }}{{ fail (printf "config.%s must be a non-null scalar" $key) }}{{ end -}}
  {{- $upper := upper $key -}}
  {{- $text := toString $value -}}
  {{- if and (hasKey $normalized $upper) (ne (get $normalized $upper) $text) }}{{ fail (printf "config has conflicting case variants for %s" $upper) }}{{ end -}}
  {{- $_ := set $normalized $upper $text -}}
{{- end -}}
{{- $policy := include "moyai.configPolicy" .root | fromJson -}}
{{- $groups := concat $policy.fields $policy.inputs -}}
{{- $credentials := dict -}}
{{- range $group := $groups -}}
  {{- if eq $group.kind "credential" -}}
    {{- range $name := $group.names }}{{ $_ := set $credentials $name true }}{{ end -}}
  {{- end -}}
{{- end -}}
{{- range $key, $_ := $config -}}
  {{- if hasKey $credentials (upper $key) }}{{ fail (printf "config.%s is a credential input; use runtimeSecret or databaseSecret" $key) }}{{ end -}}
{{- end -}}
{{/* Exact generated keys retain the established overwrite behavior. Case
     variants and other names of the same consumed field may not bypass it. */}}
{{- range $authority, $expected := .generated -}}
  {{- $names := list $authority -}}
  {{- range $group := $groups -}}
    {{- if has $authority $group.names }}{{ $names = concat $names $group.names }}{{ end -}}
  {{- end -}}
  {{- range $key, $value := $config -}}
    {{- $canonicalDuplicate := and (eq (upper $key) $authority) (hasKey $config $authority) -}}
    {{- if and (ne $key $authority) (not $canonicalDuplicate) (has (upper $key) $names) (ne (toString $value) (toString $expected)) -}}
      {{- fail (printf "config.%s conflicts with chart-owned %s; use its chart value" $key $authority) -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- end -}}

{{- define "moyai.applicationEnv" -}}
{{- $generated := include "moyai.generatedEnv" . | fromJson -}}
{{- include "moyai.validateConfig" (dict "root" . "generated" $generated) -}}
{{- $config := deepCopy .Values.config -}}
{{/* Collapse equal case duplicates before canonical overwrite, or a lowercase
     duplicate could retain the old value and conflict at application startup. */}}
{{- $seen := dict -}}
{{- range $key := keys $config | sortAlpha -}}
  {{- $upper := upper $key -}}
  {{- if or (and (ne $key $upper) (hasKey $config $upper)) (hasKey $seen $upper) -}}
    {{- $_ := unset $config $key -}}
  {{- else -}}
    {{- $_ := set $seen $upper true -}}
  {{- end -}}
{{- end -}}
{{- mergeOverwrite $config $generated | toJson -}}
{{- end -}}

{{- define "moyai.temporalDynamicConfig" -}}
{}
{{- end -}}

{{- define "moyai.consumerConfig" -}}
{{- if eq .consumer "application" -}}
  {{- dict "env" (include "moyai.applicationEnv" .root | fromJson) "routing" (include "moyai.proxyConfig" .root) "policy" (include "moyai.configPolicy" .root | fromJson) | toJson -}}
{{- else if eq .consumer "temporal" -}}
  {{- $native := "" -}}
  {{- if .root.Values.temporal.persistence }}{{ $native = .root.Files.Get "files/temporal-postgres.yaml" }}{{ end -}}
  {{- dict "native" $native "dynamic" (include "moyai.temporalDynamicConfig" .root) | toJson -}}
{{- else -}}
  {{- fail "unknown configuration consumer" -}}
{{- end -}}
{{- end -}}
