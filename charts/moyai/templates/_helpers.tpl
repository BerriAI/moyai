{{- define "moyai.name" -}}
{{- printf "%s-moyai" .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- define "moyai.image" -}}
{{- printf "%s@%s" .Values.image.repository (required "image.digest must pin a Moyai release containing this chart's runtime" .Values.image.digest) -}}
{{- end -}}
{{- define "moyai.path" -}}
{{- trimSuffix "/" ((urlParse .Values.publicUrl).path) -}}
{{- end -}}
{{- define "moyai.account" -}}
{{- default (include "moyai.name" .) .Values.serviceAccount.name -}}
{{- end -}}
{{- define "moyai.applicationSelector" -}}
{{- $component := ternary "moyai-ha" "moyai" (eq .Values.application.mode "highAvailability") -}}
{{- dict "app.kubernetes.io/instance" .Release.Name "app.kubernetes.io/component" $component | toJson -}}
{{- end -}}
{{- define "moyai.applicationPodSettings" -}}
serviceAccountName: {{ include "moyai.account" . }}
automountServiceAccountToken: false
terminationGracePeriodSeconds: 300
imagePullSecrets: {{ .Values.imagePullSecrets | toJson }}
{{ include "moyai.podPlacement" (dict "root" . "workload" "application") }}
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  runAsGroup: 10001
  # The init container owns volume permissions; fsGroup broadens private files on remount.
  seccompProfile: {type: RuntimeDefault}
{{- end -}}
{{/* Deployment and offline Job containers use the same image/config/security. */}}
{{- define "moyai.applicationContainer" -}}
image: {{ include "moyai.image" .root }}
{{- if .pullPolicy }}
imagePullPolicy: {{ .root.Values.image.pullPolicy }}
{{- end }}
{{ include "moyai.env" . }}
{{ include "moyai.mounts" . }}
{{ include "moyai.security" .root }}
resources: {{ .root.Values.resources | toJson }}
{{- end -}}
{{- define "moyai.env" -}}
envFrom:
  - secretRef: {name: {{ .root.Values.runtimeSecret | quote }}}
  - configMapRef: {name: {{ include "moyai.name" .root }}-config}
env:
  - name: MOYAI_DATABASE_URL
    valueFrom:
      secretKeyRef: {name: {{ .root.Values.databaseSecret | quote }}, key: MOYAI_DATABASE_URL}
{{- if and (eq .role "worker") .root.Values.lambdaGuest.supervisorSecret }}
{{- $secret := .root.Values.lambdaGuest.supervisorSecret }}
{{- range $key := list "MOYAI_GUEST_TEMPORAL_ADMIN_KEY" "MOYAI_GUEST_TEMPORAL_SIGNING_KEY" }}
  - name: {{ $key }}
    valueFrom:
      secretKeyRef: {name: {{ $secret | quote }}, key: {{ $key }}}
{{- end }}
{{- end }}
{{- end -}}
{{- define "moyai.mounts" -}}
volumeMounts:
  - {name: state, mountPath: /data}
  {{- if not .operation }}
  - {name: ingress, mountPath: /data/ingress}
  {{- end }}
  {{- if and .root.Values.kubernetesSandbox.enabled (or (not .operation) (eq .operation "recover-setup")) }}
  - {name: kubernetes-api, mountPath: /var/run/secrets/moyai-kubernetes, readOnly: true}
  {{- end }}
{{- end -}}
{{- define "moyai.applicationVolumes" -}}
{{- if and .root.Values.kubernetesSandbox.enabled (or (not .operation) (eq .operation "recover-setup")) }}
- name: kubernetes-api
  projected:
    defaultMode: 420
    sources:
      - serviceAccountToken: {path: token, expirationSeconds: 3600}
      - configMap:
          name: kube-root-ca.crt
          items: [{key: ca.crt, path: ca.crt}]
{{- end }}
{{- if eq .root.Values.application.mode "highAvailability" }}
- name: state
  emptyDir: {}
- name: installation
  secret:
    secretName: {{ .root.Values.application.highAvailability.installationSecret | quote }}
    items: [{key: installation.json, path: installation.json}]
{{- else }}
- name: state
  persistentVolumeClaim:
    claimName: {{ default (printf "%s-state" (include "moyai.name" .root)) .root.Values.persistence.existingClaim }}
{{- end }}
{{- if not .operation }}
- name: ingress
  emptyDir: {}
- name: scripts
  configMap: {name: {{ include "moyai.name" .root }}-scripts}
{{- end }}
{{- end -}}
{{- define "moyai.security" -}}
securityContext:
  allowPrivilegeEscalation: false
  capabilities: {drop: [ALL]}
{{- end -}}
{{- define "moyai.sandboxNamespace" -}}
{{- default (printf "%s-sandboxes" (include "moyai.name" .)) .Values.kubernetesSandbox.namespace -}}
{{- end -}}

{{- define "moyai.sandboxRuntimeClass" -}}
{{- /* Older installs can reuse values that predate runtime selection. */ -}}
{{- $class := default "isolated-sandbox" .Values.kubernetesSandbox.runtimeClass -}}
{{- if not (has $class (list "isolated-sandbox" "gvisor")) -}}
{{- fail "kubernetesSandbox.runtimeClass must be isolated-sandbox or gvisor" -}}
{{- end -}}
{{- $class -}}
{{- end -}}
