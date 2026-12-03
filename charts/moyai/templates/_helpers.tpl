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
{{- dict "app.kubernetes.io/instance" .Release.Name "app.kubernetes.io/component" "moyai" | toJson -}}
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
{{ include "moyai.env" .root }}
{{ include "moyai.mounts" . }}
{{ include "moyai.security" .root }}
resources: {{ .root.Values.resources | toJson }}
{{- end -}}
{{- define "moyai.env" -}}
envFrom:
  - secretRef: {name: {{ .Values.runtimeSecret | quote }}}
  - configMapRef: {name: {{ include "moyai.name" . }}-config}
env:
  - name: MOYAI_DATABASE_URL
    valueFrom:
      secretKeyRef: {name: {{ .Values.databaseSecret | quote }}, key: MOYAI_DATABASE_URL}
{{- end -}}
{{- define "moyai.mounts" -}}
volumeMounts:
  - {name: state, mountPath: /data}
  {{- if and (eq .root.Values.gatewayConnection.mode "connected") .root.Values.gatewayConnection.existingSecret }}
  - {name: gateway-keys, mountPath: /var/run/moyai-gateway, readOnly: true}
  {{- end }}
  {{- if and (eq .root.Values.gatewayConnection.mode "connected") .root.Values.gatewayConnection.caBundleConfigMap }}
  - {name: gateway-ca, mountPath: /var/run/moyai-gateway-ca, readOnly: true}
  {{- end }}
  {{- if not .operation }}
  - {name: ingress, mountPath: /data/ingress}
  {{- end }}
  {{- if and .root.Values.kubernetesSandbox.enabled (or (not .operation) (eq .operation "recover-setup")) }}
  - {name: kubernetes-api, mountPath: /var/run/secrets/moyai-kubernetes, readOnly: true}
  {{- end }}
{{- end -}}
{{- define "moyai.applicationVolumes" -}}
{{- if and (eq .root.Values.gatewayConnection.mode "connected") .root.Values.gatewayConnection.existingSecret }}
- name: gateway-key-source
  secret:
    secretName: {{ .root.Values.gatewayConnection.existingSecret | quote }}
    defaultMode: 256
    items: [{key: keys.json, path: keys.json}]
- name: gateway-keys
  emptyDir: {medium: Memory}
{{- end }}
{{- if and (eq .root.Values.gatewayConnection.mode "connected") .root.Values.gatewayConnection.caBundleConfigMap }}
- name: gateway-ca
  configMap:
    name: {{ .root.Values.gatewayConnection.caBundleConfigMap | quote }}
    items: [{key: ca.crt, path: ca.crt}]
{{- end }}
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
- name: state
  persistentVolumeClaim:
    claimName: {{ default (printf "%s-state" (include "moyai.name" .root)) .root.Values.persistence.existingClaim }}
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
