{{- define "moyai.permissionsInit" -}}
- name: permissions
  image: {{ include "moyai.image" . }}
  command: [/app/.venv/bin/python, -c]
  args:
    - |
      import os
      import stat

      for path, mode in (("/data", 0o700), ("/data/ingress", 0o755)):
          fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
          try:
              os.fchown(fd, 10001, 10001)
              os.fchmod(fd, mode)
          finally:
              os.close(fd)
      # Repair files broadened by older charts without following links or rewriting keys.
      try:
          fd = os.open("/data/installation.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
      except FileNotFoundError:
          pass
      else:
          try:
              info = os.fstat(fd)
              if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                  raise SystemExit("installation.json must be a regular file with no links")
              os.fchown(fd, 10001, 10001)
              os.fchmod(fd, 0o600)
          finally:
              os.close(fd)
  securityContext:
    runAsNonRoot: false
    runAsUser: 0
    allowPrivilegeEscalation: false
    capabilities: {drop: [ALL], add: [CHOWN, FOWNER, DAC_OVERRIDE]}
  {{- include "moyai.mounts" (dict "root" .) | nindent 2 }}
{{- end -}}

{{- define "moyai.prepareReplica" -}}
- name: prepare-replica
  command: [/app/.venv/bin/python, -m, moyai.kubernetes_runtime, prepare-replica]
  image: {{ include "moyai.image" . }}
  imagePullPolicy: {{ .Values.image.pullPolicy }}
  {{- include "moyai.env" (dict "root" .) | nindent 2 }}
  {{- include "moyai.security" . | nindent 2 }}
  volumeMounts:
    - {name: state, mountPath: /data}
    - {name: installation, mountPath: /installation, readOnly: true}
{{- end -}}

{{- define "moyai.replicaSpread" -}}
topologySpreadConstraints:
  {{- range $key := list "kubernetes.io/hostname" "topology.kubernetes.io/zone" }}
  - maxSkew: 1
    minDomains: 2
    topologyKey: {{ $key }}
    whenUnsatisfiable: DoNotSchedule
    labelSelector:
      matchLabels: {{ $ }}
  {{- end }}
{{- end -}}

{{- define "moyai.roleContainer" -}}
{{- $role := .role -}}
{{- $port := .port -}}
{{- $ha := eq .root.Values.application.mode "highAvailability" -}}
- name: {{ $role }}
  command: [/app/.venv/bin/python, -m, moyai.kubernetes_runtime, {{ $role }}{{ if .separate }}, --separate-worker{{ end }}]
  {{- include "moyai.applicationContainer" (dict "root" .root "pullPolicy" true "role" $role) | nindent 2 }}
  ports: [{name: {{ $role }}, containerPort: {{ $port }}}]
  startupProbe:
    {{- if $ha }}
    httpGet: {path: /health, port: {{ $role }}, httpHeaders: [{name: Host, value: {{ (urlParse .root.Values.publicUrl).host | quote }}}]}
    {{- else }}
    exec: {command: [/app/.venv/bin/python, -m, moyai.kubernetes_runtime, probe, {{ $role }}]}
    {{- end }}
    periodSeconds: 5
    timeoutSeconds: 5
    failureThreshold: 180
  readinessProbe:
    {{- if $ha }}
    httpGet: {path: /health, port: {{ $role }}, httpHeaders: [{name: Host, value: {{ (urlParse .root.Values.publicUrl).host | quote }}}]}
    {{- else }}
    exec: {command: [/app/.venv/bin/python, -m, moyai.kubernetes_runtime, probe, {{ $role }}]}
    {{- end }}
    timeoutSeconds: 5
  {{- if not .separate }}
  lifecycle:
    preStop:
      exec: {command: [/app/.venv/bin/python, -m, moyai.kubernetes_runtime, close-ingress]}
  {{- end }}
{{- end -}}
