{{- define "moyai.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "moyai.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "moyai.selectorLabels" -}}
app.kubernetes.io/name: {{ include "moyai.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "moyai.labels" -}}
{{ include "moyai.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}
{{- define "moyai.imageReference" -}}
{{- $registry := dig "imageRegistry" "" (.root.Values.global | default dict) | trimSuffix "/" -}}
{{- $defaultReference := .defaultReference | default "" -}}
{{- $reference := .reference -}}
{{- if or (not $reference) (eq $reference $defaultReference) (has $reference (.legacyReferences | default list)) -}}
  {{- $reference = $defaultReference -}}
  {{- if $registry -}}
    {{- $reference = splitList "/" $reference | rest | join "/" -}}
  {{- end -}}
{{- end -}}
{{- $first := first (splitList "/" $reference) -}}
{{- $qualified := and (contains "/" $reference) (or (contains "." $first) (contains ":" $first) (eq $first "localhost")) -}}
{{- if and $registry (not $qualified) -}}
  {{- printf "%s/%s" $registry $reference -}}
{{- else -}}
  {{- $reference -}}
{{- end -}}
{{- end -}}

{{- define "moyai.image" -}}
{{- $repository := include "moyai.imageReference" (dict "root" . "reference" .Values.image.repository "defaultReference" "ghcr.io/berriai/moyai") -}}
{{- $tag := "" -}}
{{- if not (kindIs "invalid" .Values.image.tag) -}}
{{- $tag = toString .Values.image.tag -}}
{{- end -}}
{{- $digest := .Values.image.digest | default "" -}}
{{- if $digest -}}
  {{- if not (regexMatch "^sha256:[a-f0-9]{64}$" $digest) -}}
    {{- fail "image.digest must be a full sha256:<64 hex> digest" -}}
  {{- end -}}
  {{- if $tag -}}
    {{- printf "%s:%s@%s" $repository $tag $digest -}}
  {{- else -}}
    {{- printf "%s@%s" $repository $digest -}}
  {{- end -}}
{{- else -}}
  {{- printf "%s:%s" $repository $tag -}}
{{- end -}}
{{- end -}}

{{- define "moyai.pauseImage" -}}
{{- $prepull := .Values.sandboxImagePrepull | default dict -}}
{{- include "moyai.imageReference" (dict "root" . "reference" $prepull.pauseImage "defaultReference" "registry.k8s.io/pause:3.10.1@sha256:278fb9dbcca9518083ad1e11276933a2e96f23de604a3a08cc3c80002767d24c" "legacyReferences" (list "registry.k8s.io/pause:3.10.1")) -}}
{{- end -}}

{{- define "moyai.sandboxImage" -}}
{{- if .Values.opensandbox.sandboxImage -}}
  {{- include "moyai.imageReference" (dict "root" . "reference" .Values.opensandbox.sandboxImage "defaultReference" "ghcr.io/berriai/moyai-runner:2.0.0") -}}
{{- else -}}
  {{- include "moyai.image" . -}}
{{- end -}}
{{- end -}}

{{- define "moyai.imagePullSecrets" -}}
{{- with . -}}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end -}}
{{- end -}}

{{- define "moyai.minReplicas" -}}
{{- if .Values.autoscaling.enabled -}}
{{- .Values.autoscaling.minReplicas -}}
{{- else -}}
{{- .Values.replicaCount -}}
{{- end -}}
{{- end -}}
