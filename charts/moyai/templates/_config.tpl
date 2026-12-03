{{- define "moyai.generatedEnv" -}}
{{- $name := include "moyai.name" . -}}
{{- $fixed := dict "DATA_DIR" "/data" "MOYAI_INSTALL_TOPOLOGY" "split" "MOYAI_CORE" "pydantic" "MOYAI_COLOCATED_ROLES" "true" "MOYAI_INSTALLATION_ID" .Values.installationId "MOYAI_PUBLIC_URL" (trimSuffix "/" .Values.publicUrl) "MOYAI_BROKER_URL" (trimSuffix "/" (default .Values.publicUrl .Values.brokerUrl)) "TEMPORAL_NAMESPACE" .Values.temporal.namespace "MOYAI_TEMPORAL_MODE" (ternary "bundled" "external" .Values.temporal.bundled) "TEMPORAL_TLS" (ternary "false" (toString .Values.temporal.tls) .Values.temporal.bundled) -}}
{{- $_ := set $fixed "TEMPORAL_ADDRESS" (ternary (printf "%s-temporal:7233" $name) .Values.temporal.address .Values.temporal.bundled) -}}
{{- if eq .Values.gatewayConnection.mode "connected" -}}
{{- $_ := set $fixed "MOYAI_GATEWAY_CONNECTION_MODE" .Values.gatewayConnection.mode -}}
{{- $_ := set $fixed "MOYAI_GATEWAY_CONNECTION_BASE_URL" (trimSuffix "/" .Values.gatewayConnection.baseUrl) -}}
{{- $_ := set $fixed "MOYAI_GATEWAY_CONNECTION_CLIENT_ID" .Values.gatewayConnection.clientId -}}
{{- $_ := set $fixed "MOYAI_GATEWAY_CONNECTION_ALLOW_PERSONAL" (toString .Values.gatewayConnection.allowPersonalContext) -}}
{{- $_ := set $fixed "MOYAI_GATEWAY_CONNECTION_KEY_SOURCE" .Values.gatewayConnection.keySource -}}
{{- if eq .Values.gatewayConnection.keySource "existingSecret" }}{{ $_ := set $fixed "MOYAI_GATEWAY_CONNECTION_KEY_FILE" "/var/run/moyai-gateway/keys.json" }}{{ end -}}
{{- if .Values.gatewayConnection.caBundleConfigMap }}{{ $_ := set $fixed "MOYAI_GATEWAY_CONNECTION_CA_BUNDLE" "/var/run/moyai-gateway-ca/ca.crt" }}{{ end -}}
{{- end -}}
{{- if .Values.kubernetesSandbox.enabled -}}
{{- $_ := set $fixed "SANDBOX_PROVIDER" "kubernetes" -}}
{{- $_ := set $fixed "KUBERNETES_SANDBOX_NAMESPACE" (include "moyai.sandboxNamespace" .) -}}
{{- $_ := set $fixed "KUBERNETES_SANDBOX_IMAGE" .Values.kubernetesSandbox.image -}}
{{- $_ := set $fixed "KUBERNETES_SANDBOX_RUNTIME_CLASS" "isolated-sandbox" -}}
{{- $_ := set $fixed "KUBERNETES_SANDBOX_LOCAL_DEVELOPMENT" "false" -}}
{{- $_ := set $fixed "KUBERNETES_SANDBOX_ARCHITECTURE" .Values.kubernetesSandbox.architecture -}}
{{- $_ := set $fixed "KUBERNETES_SANDBOX_CPU" .Values.kubernetesSandbox.cpu -}}
{{- $_ := set $fixed "KUBERNETES_SANDBOX_MEMORY_GIB" .Values.kubernetesSandbox.memoryGiB -}}
{{- $_ := set $fixed "KUBERNETES_SANDBOX_STARTUP_TIMEOUT" .Values.kubernetesSandbox.startupTimeoutSeconds -}}
{{- $_ := set $fixed "KUBERNETES_CHECKPOINT_PREFIX" (default (printf "%s/kubernetes" .Values.installationId) .Values.kubernetesSandbox.checkpointPrefix) -}}
{{- $_ := set $fixed "MOYAI_COMPUTER_TIMEOUT" .Values.kubernetesSandbox.lifetimeSeconds -}}
{{- $_ := set $fixed "MOYAI_COMPUTER_IDLE_TIMEOUT" .Values.kubernetesSandbox.idleTimeoutSeconds -}}
{{- end -}}
{{- if .Values.temporal.bundled }}{{ $_ := set $fixed "TEMPORAL_API_KEY" "" }}{{ end -}}
{{- if not (get $fixed "TEMPORAL_ADDRESS") }}{{ fail "temporal.address is required for external Temporal" }}{{ end -}}
{{- if .Values.temporal.persistence }}{{ $_ := set $fixed "MOYAI_TEMPORAL_REQUIRE_IDENTITY" "true" }}{{ end -}}
{{- $fixed | toJson -}}
{{- end -}}

{{- define "moyai.proxyConfig" -}}
{{- $path := include "moyai.path" . -}}
pid /tmp/nginx.pid;
events {}
http {
  access_log /dev/stdout;
  error_log /dev/stderr warn;
  client_body_temp_path /tmp/client_body;
  proxy_temp_path /tmp/proxy;
  fastcgi_temp_path /tmp/fastcgi;
  uwsgi_temp_path /tmp/uwsgi;
  scgi_temp_path /tmp/scgi;
  map $http_upgrade $connection_upgrade { default upgrade; '' close; }
  server {
    listen 8080;
    server_tokens off;
    client_max_body_size 21m;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    location = /health { proxy_pass http://127.0.0.1:8787/health; }
    {{- if eq .Values.gatewayConnection.mode "connected" }}
    location = {{ $path }}/auth/litellm/callback {
      access_log off;
      if (!-f /ingress/ready) { return 503; }
      proxy_pass http://127.0.0.1:8787;
    }
    {{- end }}
    location = {{ $path }}/broker/health { proxy_pass http://127.0.0.1:8789/health; }
    location {{ $path }}/broker/ { proxy_pass http://127.0.0.1:8789; }
    location {{ $path }}/hooks/ {
      if (!-f /ingress/ready) { return 503; }
      proxy_pass http://127.0.0.1:8788;
    }
    {{- if $path }}
    location = {{ $path }} { return 307 {{ $path }}/$is_args$args; }
    location / { return 404; }
    {{- end }}
    location {{ $path }}/ {
      if (!-f /ingress/ready) { return 503; }
      proxy_pass http://127.0.0.1:8787;
    }
  }
  {{- if .Values.brokerUrl }}
  # The tunnel has no route to the UI, hooks, or readiness marker.
  server {
    listen 8081;
    server_tokens off;
    client_max_body_size 21m;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Connection "";
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    location = {{ $path }}/broker/health { proxy_pass http://127.0.0.1:8789/health; }
    location {{ $path }}/broker/ { proxy_pass http://127.0.0.1:8789; }
    location / { return 404; }
  }
  {{- end }}
}
{{- end -}}
