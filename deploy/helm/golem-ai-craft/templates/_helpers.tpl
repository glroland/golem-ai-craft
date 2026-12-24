{{- define "agent.fullname" -}}
{{- printf "%s-%s" .release .key | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent.selector" -}}
app.kubernetes.io/name: golem-ai-craft
app.kubernetes.io/instance: {{ .release }}
app.kubernetes.io/component: {{ .key }}
{{- end -}}

{{/*
The agent's mission file: the shared "config" block, overridden by the agent's
own keys. "enabled" is chart-only and is not passed to the agent.
*/}}
{{- define "agent.missionFile" -}}
{{- $config := mergeOverwrite (deepCopy .root.Values.config) (omit (deepCopy .agent) "enabled") -}}
{{- $_ := required (printf "agents.%s.name is required" .key) $config.name -}}
{{- $_ := required (printf "agents.%s.mission is required" .key) $config.mission -}}
{{- if .root.Values.apiKeySecret.name -}}
{{- $_ := set $config.llm "apiKeyEnv" "LLM_API_KEY" -}}
{{- end -}}
{{- if and .root.Values.contextSecret.name $config.context -}}
{{- $_ := set $config.context "secretFile" "/app/split-brain/agent.secret" -}}
{{- end -}}
{{- if .root.Values.rconSecret.name -}}
{{- $_ := set $config "rcon" ($config.rcon | default dict) -}}
{{- $_ := set $config.rcon "passwordEnv" "RCON_PASSWORD" -}}
{{- end -}}
{{- toYaml $config -}}
{{- end -}}

{{/* The agent's Split Brain name, or nothing if it has no secret to mount. */}}
{{- define "agent.splitBrain" -}}
{{- $config := mergeOverwrite (deepCopy .root.Values.config) (omit (deepCopy .agent) "enabled") -}}
{{- if and .root.Values.contextSecret.name $config.context -}}
{{- $config.context.agent | default "golem-dev" -}}
{{- end -}}
{{- end -}}
