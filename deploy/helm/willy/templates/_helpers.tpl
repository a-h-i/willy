{{/* The release's base name: the release name, with "-willy" unless it already holds "willy". */}}
{{- define "willy.fullname" -}}
{{- if contains "willy" .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-willy" .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "willy.selectorLabels" -}}
app.kubernetes.io/name: willy
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "willy.labels" -}}
{{ include "willy.selectorLabels" . }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version }}
{{- end -}}

{{/* The installer's labels of a component's pods: podLabels, then componentPodLabels, then for web webService.selectorLabels. */}}
{{- define "willy.extraPodLabels" -}}
{{- $v := .root.Values -}}
{{- $labels := mergeOverwrite (dict) $v.podLabels (index $v.componentPodLabels .component | default dict) -}}
{{- if eq .component "web" -}}
{{- $labels = mergeOverwrite $labels $v.webService.selectorLabels -}}
{{- end -}}
{{- with $labels }}{{ toYaml . }}{{ end -}}
{{- end -}}

{{/* Labels of a pod: the component's labels plus the installer's. */}}
{{- define "willy.podLabels" -}}
{{ include "willy.labels" . }}
{{- with include "willy.extraPodLabels" . }}
{{ . }}
{{- end }}
{{- end -}}

{{- define "willy.image" -}}
{{- printf "%s/willy-%s:%s" .root.Values.image.registry .name (.root.Values.image.tag | default .root.Chart.AppVersion) -}}
{{- end -}}

{{- define "willy.originHost" -}}
{{- regexReplaceAll ":[0-9]+$" (regexReplaceAll "^https?://" .Values.origin "") "" -}}
{{- end -}}

{{- define "willy.natsWsUrl" -}}
{{- printf "%s/nats" (regexReplaceAll "^http" .Values.origin "ws") -}}
{{- end -}}

{{- define "willy.natsSeedsSecret" -}}
{{- .Values.nats.seeds.existingSecret | default (printf "%s-nats-seeds" (include "willy.fullname" .)) -}}
{{- end -}}

{{- define "willy.postgresCluster" -}}
{{- printf "%s-postgres" (include "willy.fullname" .) -}}
{{- end -}}

{{/* Pod security for the restricted standard; images name their users, so the uid is given. */}}
{{- define "willy.podSecurity" -}}
securityContext:
  runAsNonRoot: true
  runAsUser: {{ .uid }}
  runAsGroup: {{ .uid }}
  fsGroup: {{ .uid }}
  seccompProfile:
    type: RuntimeDefault
{{- end -}}

{{- define "willy.containerSecurity" -}}
securityContext:
  allowPrivilegeEscalation: false
  capabilities:
    drop: ["ALL"]
{{- end -}}

{{/* Environment of the API image's processes. */}}
{{- define "willy.appEnv" -}}
{{- $v := .Values -}}
{{- $seeds := include "willy.natsSeedsSecret" . -}}
- name: POD_IP
  valueFrom:
    fieldRef:
      fieldPath: status.podIP
{{ include "willy.databaseUrlEnv" . }}
- name: WILLY_WEB_ORIGIN
  value: {{ $v.origin | quote }}
- name: WILLY_ALLOWED_HOSTS
  value: {{ printf "%s,$(POD_IP)" (include "willy.originHost" .) | quote }}
- name: WILLY_LOG_LEVEL
  value: {{ $v.logLevel | quote }}
- name: WILLY_METRICS
  value: {{ ternary "1" "0" $v.metrics.podMonitor.enabled | quote }}
- name: WILLY_NATS_URL
  value: {{ printf "nats://%s-nats:4222" (include "willy.fullname" .) | quote }}
- name: WILLY_NATS_WS_URL
  value: {{ include "willy.natsWsUrl" . | quote }}
- name: WILLY_NATS_SIGNING_SEED
  valueFrom:
    secretKeyRef:
      name: {{ $seeds }}
      key: WILLY_NATS_SIGNING_SEED
- name: WILLY_NATS_ACCOUNT
  valueFrom:
    secretKeyRef:
      name: {{ $seeds }}
      key: WILLY_NATS_ACCOUNT
{{ include "willy.storageEnv" . }}
- name: WILLY_PASSWORD_LOGIN
  value: {{ ternary "1" "0" $v.passwordLogin | quote }}
{{- if $v.oidc.issuer }}
- name: WILLY_OIDC_ISSUER
  value: {{ $v.oidc.issuer | quote }}
- name: WILLY_OIDC_CLIENT_ID
  value: {{ $v.oidc.clientId | quote }}
- name: WILLY_OIDC_CLIENT_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ $v.oidc.clientSecret.name }}
      key: {{ $v.oidc.clientSecret.key }}
- name: WILLY_OIDC_NAME
  value: {{ $v.oidc.name | quote }}
- name: WILLY_OIDC_ALLOWED_DOMAINS
  value: {{ join "," $v.oidc.allowedDomains | quote }}
- name: WILLY_OIDC_GROUPS_CLAIM
  value: {{ $v.oidc.groupsClaim | quote }}
- name: WILLY_OIDC_ALLOWED_GROUPS
  value: {{ join "," $v.oidc.allowedGroups | quote }}
- name: WILLY_OIDC_TRUST_EMAIL
  value: {{ ternary "1" "0" $v.oidc.trustEmail | quote }}
{{- end }}
{{- end -}}

{{- define "willy.databaseUrlEnv" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
{{- if eq .Values.postgres.mode "external" }}
      name: {{ .Values.postgres.external.secret.name }}
      key: {{ .Values.postgres.external.secret.key }}
{{- else }}
      name: {{ include "willy.postgresCluster" . }}-app
      key: uri
{{- end }}
{{- end -}}

{{- define "willy.storageEnv" -}}
{{- $s := .Values.storage -}}
- name: WILLY_S3_ENDPOINT
  value: {{ $s.endpoint | quote }}
- name: WILLY_S3_INTERNAL_ENDPOINT
  value: {{ $s.internalEndpoint | default $s.endpoint | quote }}
- name: WILLY_S3_BUCKET
  value: {{ $s.bucket | quote }}
- name: WILLY_S3_REGION
  value: {{ $s.region | quote }}
- name: WILLY_S3_VIRTUAL_HOSTED
  value: {{ ternary "1" "0" $s.virtualHosted | quote }}
- name: WILLY_S3_ACCESS_KEY_ID
  valueFrom:
    secretKeyRef:
      name: {{ $s.credentials.name }}
      key: access-key-id
- name: WILLY_S3_SECRET_ACCESS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ $s.credentials.name }}
      key: secret-access-key
{{- end -}}

{{/* Refuses values that would run broken, each with one sentence naming the value. */}}
{{- define "willy.validate" -}}
{{- $v := .Values -}}
{{- if and (not $v.image.tag) (eq .Chart.AppVersion "0.0.0-dev") -}}
{{- fail "image.tag is required when installing the chart from the repository: a release version like 0.1.0, or sha-<commit> or latest for main" -}}
{{- end -}}
{{- if not $v.origin -}}
{{- fail "origin is required: the address users open, like https://willy.example.com" -}}
{{- end -}}
{{- if ne $v.origin (lower $v.origin) -}}
{{- fail (printf "origin must be lowercase, as browsers send it: %s" $v.origin) -}}
{{- end -}}
{{- if not (regexMatch "^https?://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$" $v.origin) -}}
{{- fail (printf "origin must be a bare http(s) origin without a path, trailing slash, query or user, like https://willy.example.com: %s" $v.origin) -}}
{{- end -}}
{{- $port := regexFind "[0-9]+$" (regexFind ":[0-9]+$" $v.origin) -}}
{{- if and $port (or (gt (atoi $port) 65535) (lt (atoi $port) 1)) -}}
{{- fail (printf "origin's port must be 1 to 65535: %s" $v.origin) -}}
{{- end -}}
{{- if $v.route.enabled -}}
{{- if not (hasPrefix "https://" $v.origin) -}}
{{- fail (printf "origin must be https when route.enabled: %s" $v.origin) -}}
{{- end -}}
{{- if not $v.route.parentRefs -}}
{{- fail "route.parentRefs is required when route.enabled: the Gateway the route attaches to" -}}
{{- end -}}
{{- end -}}
{{- if and (not $v.passwordLogin) (not $v.oidc.issuer) -}}
{{- fail "passwordLogin: false needs oidc.issuer, or no one could sign in" -}}
{{- end -}}
{{- if $v.oidc.issuer -}}
{{- if not (hasPrefix "https://" $v.oidc.issuer) -}}
{{- fail (printf "oidc.issuer must be an https URL, as the provider's discovery document names it: %s" $v.oidc.issuer) -}}
{{- end -}}
{{- if not $v.oidc.clientId -}}
{{- fail "oidc.clientId is required when oidc.issuer is set" -}}
{{- end -}}
{{- if not $v.oidc.clientSecret.name -}}
{{- fail "oidc.clientSecret.name is required when oidc.issuer is set" -}}
{{- end -}}
{{- end -}}
{{- range $key := list "endpoint" "bucket" "region" -}}
{{- if not (index $v.storage $key) -}}
{{- fail (printf "storage.%s is required" $key) -}}
{{- end -}}
{{- end -}}
{{- if not $v.storage.credentials.name -}}
{{- fail "storage.credentials.name is required: a Secret with access-key-id and secret-access-key" -}}
{{- end -}}
{{- if eq $v.postgres.mode "external" -}}
{{- if not $v.postgres.external.secret.name -}}
{{- fail "postgres.external.secret.name is required in external mode: a Secret holding the connection string" -}}
{{- end -}}
{{- else if $v.postgres.cloudnativepg.backup.enabled -}}
{{- $b := $v.postgres.cloudnativepg.backup -}}
{{- if or (not $b.destinationPath) (not $b.credentials.name) -}}
{{- fail "postgres.cloudnativepg.backup needs destinationPath and credentials.name when enabled" -}}
{{- end -}}
{{- end -}}
{{- end -}}
