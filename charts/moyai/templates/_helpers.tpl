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
{{- if or (not $reference) (eq $reference $defaultReference) -}}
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
{{- printf "%s:%s" $repository (.Values.image.tag | toString) -}}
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

{{- define "moyai.secretProxyName" -}}
{{- /* Leaves room for "-keys", because a Job name is limited to 63 characters. */ -}}
{{- printf "%s-secret-proxy" (include "moyai.fullname" . | trunc 45 | trimSuffix "-") -}}
{{- end -}}

{{- define "moyai.secretProxyKeys" -}}
{{- .Values.secretProxy.existingSecret | default (printf "%s-keys" (include "moyai.secretProxyName" .)) -}}
{{- end -}}
