#!/usr/bin/env bash
# Puts the agents' Split Brain client secrets where the agents read them.
set -euo pipefail

usage() {
  cat <<USAGE
usage: deploy/split-brain-secret.sh [-y] [--force] local|ocp|k3s [agent...]

  local  install into ~/.config/split-brain/<agent>.secret, for "make run" and containers
  ocp    create or update the Kubernetes Secret, using the current kubectl/oc context
  k3s    the same on the "evolved" k3s cluster (kubeconfig as in deploy-k3s.sh)

agent defaults to golem-dev. The cluster Secret gets one "<agent>.secret" key per
agent named, so name every agent that uses it.

  -y       don't ask before changing a cluster
  --force  replace a local secret that differs

Each secret is read from the first of these, else asked for without echo:
  <SECRETS_DIR>/<agent>.secret   default: ../split-brain/target/secrets, where
                                 split-brain's setup-keycloak-agents.sh saves them
  ~/.config/split-brain/<agent>.secret

Optional environment: SECRETS_DIR, NAMESPACE and SECRET_NAME (defaults:
golem-ai-craft, split-brain-agents), KUBECONFIG_FILE (k3s).
USAGE
}

die() { echo "error: $*" >&2; exit 1; }

yes=0 force=0 target="" agents=()
for arg in "$@"; do
  case "$arg" in
    -y) yes=1 ;;
    --force) force=1 ;;
    -h | --help) usage; exit 0 ;;
    -*) usage >&2; exit 2 ;;
    *) if [[ -z "$target" ]]; then target="$arg"; else agents+=("$arg"); fi ;;
  esac
done
case "$target" in
  local | ocp | k3s) ;;
  *) usage >&2; exit 2 ;;
esac
[[ ${#agents[@]} -gt 0 ]] || agents=(golem-dev)
for agent in "${agents[@]}"; do
  [[ "$agent" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || die "not an agent name: $agent"
done

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source_dir="${SECRETS_DIR:-$root/../split-brain/target/secrets}"
local_dir="$HOME/.config/split-brain"

umask 077
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Writes the agent's secret to $work/<agent>.secret. It is never put on a command line.
collect() {
  local agent="$1" file secret=""
  for file in "$source_dir/$agent.secret" "$local_dir/$agent.secret"; do
    if [[ -s "$file" ]]; then
      echo "$agent: secret from $file"
      secret="$(tr -d '\r\n' <"$file")"
      break
    fi
  done
  if [[ -z "$secret" ]]; then
    [[ -t 0 ]] || die "no secret file for $agent, and no terminal to ask on"
    read -r -s -p "Client secret for split-brain-agent-$agent: " secret
    echo
  fi
  [[ -n "$secret" ]] || die "no secret for $agent"
  printf '%s\n' "$secret" >"$work/$agent.secret"
}

for agent in "${agents[@]}"; do collect "$agent"; done

if [[ "$target" == local ]]; then
  # Check them all before writing any.
  for agent in "${agents[@]}"; do
    file="$local_dir/$agent.secret"
    [[ $force == 1 || ! -s "$file" ]] || cmp -s "$work/$agent.secret" "$file" \
      || die "$file holds a different secret; use --force to replace it"
  done
  mkdir -p "$local_dir"
  chmod 700 "$local_dir"
  for agent in "${agents[@]}"; do
    install -m 600 "$work/$agent.secret" "$local_dir/$agent.secret"
    echo "$agent: installed $local_dir/$agent.secret"
  done
  exit 0
fi

namespace="${NAMESPACE:-golem-ai-craft}"
name="${SECRET_NAME:-split-brain-agents}"

if [[ "$target" == k3s ]]; then
  kubeconfig="${KUBECONFIG_FILE:-}"
  for candidate in "$HOME/Projects/github.com" "$root/.."; do
    [[ -n "$kubeconfig" || ! -f "$candidate/home-utils/evolved/k3s/kubeconfig" ]] \
      || kubeconfig="$candidate/home-utils/evolved/k3s/kubeconfig"
  done
  [[ -n "$kubeconfig" ]] || die "k3s kubeconfig not found; set KUBECONFIG_FILE"
  export KUBECONFIG="$kubeconfig"
fi

kube="$(command -v kubectl || command -v oc || true)"
[[ -n "$kube" ]] || die "neither kubectl nor oc found"
server="$("$kube" config view --minify -o 'jsonpath={.clusters[0].cluster.server}')" \
  || die "no cluster is selected; sign in first"

echo "Cluster:   $server"
echo "Secret:    $namespace/$name"
echo "Agents:    ${agents[*]}"
if [[ $yes == 0 ]]; then
  read -r -p "Create or update it? [y/N] " answer || answer=""
  [[ "$answer" == [yY] || "$answer" == [yY][eE][sS] ]] || { echo "Cancelled."; exit 0; }
fi

"$kube" get namespace "$namespace" >/dev/null 2>&1 || "$kube" create namespace "$namespace"
from=()
for agent in "${agents[@]}"; do from+=("--from-file=$work/$agent.secret"); done
# Server-side, so the secrets are not copied into a last-applied annotation.
"$kube" create secret generic "$name" --namespace "$namespace" "${from[@]}" --dry-run=client -o yaml \
  | "$kube" apply --server-side --force-conflicts --field-manager=split-brain-secret -f -

echo
echo "In deploy/helm/golem-ai-craft/values-$target.yaml set contextSecret.name: $name"
