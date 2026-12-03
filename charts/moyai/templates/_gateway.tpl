{{- define "moyai.validateGateway" -}}
{{- $gateway := .Values.gatewayConnection -}}
{{- if eq $gateway.mode "connected" -}}
  {{- if ne .Values.application.mode "singlePod" }}{{ fail "gatewayConnection requires application.mode=singlePod" }}{{ end -}}
  {{- if not (regexMatch "^https://[^/?#@]+(?:/[A-Za-z0-9_-]+)*/*$" $gateway.baseUrl) }}{{ fail "gatewayConnection.baseUrl requires a canonical HTTPS Gateway URL" }}{{ end -}}
  {{- if and (eq $gateway.keySource "existingSecret") (not $gateway.existingSecret) }}{{ fail "gatewayConnection.existingSecret is required for keySource=existingSecret" }}{{ end -}}
  {{- if and (eq $gateway.keySource "persistentFile") $gateway.existingSecret }}{{ fail "gatewayConnection.existingSecret requires keySource=existingSecret" }}{{ end -}}
{{- else if or $gateway.baseUrl $gateway.clientId $gateway.existingSecret $gateway.caBundleConfigMap -}}
  {{- fail "gatewayConnection settings require mode=connected" -}}
{{- end -}}
{{- end -}}

{{- define "moyai.gatewayKeyInit" -}}
- name: gateway-key-permissions
  image: {{ include "moyai.image" . }}
  command: [/app/.venv/bin/python, -c]
  args:
    - |
      import os
      from pathlib import Path
      from uuid import UUID
      from moyai.connected_apps.keys import InstallationKeys
      from moyai.deployment_config import read_private_json, write_private_json

      source = Path("/source/keys.json").resolve(strict=True)
      record = read_private_json(source)
      InstallationKeys.read(source, UUID(record["installation_id"]), projected_secret=True)
      target = Path("/keys/keys.json")
      write_private_json(target, record)
      os.chown(target, 10001, 10001)
      os.chmod(target, 0o400)
      os.chown("/keys", 10001, 10001)
      os.chmod("/keys", 0o700)
  securityContext:
    runAsNonRoot: false
    runAsUser: 0
    allowPrivilegeEscalation: false
    capabilities: {drop: [ALL], add: [CHOWN, FOWNER, DAC_OVERRIDE]}
  volumeMounts:
    - {name: gateway-key-source, mountPath: /source, readOnly: true}
    - {name: gateway-keys, mountPath: /keys}
{{- end -}}
