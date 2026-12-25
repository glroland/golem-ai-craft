#!/usr/bin/env bash
# Build and run a mission agent in a container (Podman, or Docker).
set -euo pipefail

usage() {
  cat <<USAGE
usage: deploy/run.sh [up|build|logs|down] [agent]

  up     build the image and (re)start the agent in the background (default)
  build  build the image only
  logs   follow the agent's output
  down   stop and remove the agent

agent is the name of a mission file, missions/<agent>.yaml (default: scout).
Environment: ENGINE=podman|docker, IMAGE=<name:tag>, VIEWER_PORT=<port> (default 3007).
Keys are read from .env.
USAGE
}

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command="${1:-up}"
agent="${2:-scout}"
image="${IMAGE:-golem-ai-craft:latest}"
name="golem-ai-craft-$agent"
mission="$root/missions/$agent.yaml"

case "$command" in
  up | build | logs | down) ;;
  -h | --help | help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac

engine="${ENGINE:-}"
if [[ -z "$engine" ]]; then
  engine="$(command -v podman || command -v docker || true)"
fi
[[ -n "$engine" ]] || { echo "neither podman nor docker found" >&2; exit 1; }

if ! "$engine" info >/dev/null 2>&1; then
  echo "cannot reach the container engine ($engine)." >&2
  echo "On macOS with Podman: podman machine init && podman machine start" >&2
  exit 1
fi

build() {
  local ignore=()
  # Docker finds Containerfile.dockerignore by itself; Podman needs to be told.
  if [[ "$(basename "$engine")" == podman ]]; then
    ignore=(--ignorefile "$root/deploy/Containerfile.dockerignore")
  fi
  "$engine" build ${ignore[@]+"${ignore[@]}"} -f "$root/deploy/Containerfile" -t "$image" "$root"
}

up() {
  [[ -f "$mission" ]] || { echo "no $mission; create it with: make new AGENT=$agent" >&2; exit 1; }
  build
  "$engine" rm -f "$name" >/dev/null 2>&1 || true
  local env=()
  [[ -f "$root/.env" ]] && env=(--env-file "$root/.env")
  # The Split Brain client secret, if there is one, is mounted as a file.
  setting() { # name: from the environment, else .env
    local value="${!1:-}"
    [[ -n "$value" || ! -f "$root/.env" ]] || value="$(sed -n "s/^$1=//p" "$root/.env" | tail -n 1)"
    printf %s "$value"
  }
  local secret mount=()
  secret="$(setting SPLIT_BRAIN_SECRET_FILE)"
  if [[ -z "$secret" ]]; then
    local identity
    identity="$(setting SPLIT_BRAIN_AGENT)"
    secret="$HOME/.config/split-brain/${identity:-golem-dev}.secret"
  fi
  secret="${secret/#\~/$HOME}"
  if [[ -f "$secret" ]]; then
    mount=(-v "$secret:/app/split-brain.secret:ro,Z" -e SPLIT_BRAIN_SECRET_FILE=/app/split-brain.secret)
    # Rootless Podman: make the container user the owner of the file.
    [[ "$(basename "$engine")" != podman ]] || mount+=(--userns=keep-id:uid=1000,gid=1000)
  fi
  # The viewer, on this machine only. Give each agent its own VIEWER_PORT.
  local viewer
  viewer="$(setting VIEWER_PORT)"
  viewer="${viewer:-3007}"
  "$engine" run -d --name "$name" --restart unless-stopped \
    -e VIEWER_PORT=3007 -p "127.0.0.1:$viewer:3007" \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
    ${env[@]+"${env[@]}"} ${mount[@]+"${mount[@]}"} \
    -v "$mission:/app/mission.yaml:ro,Z" \
    "$image" >/dev/null
  echo "started $name. Follow it with: deploy/run.sh logs $agent; view it at http://localhost:$viewer"
}

case "$command" in
  build) build ;;
  up) up ;;
  logs) "$engine" logs -f "$name" ;;
  down) "$engine" rm -f "$name" ;;
esac
