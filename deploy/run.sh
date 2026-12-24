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
Environment: ENGINE=podman|docker, IMAGE=<name:tag>. Keys are read from .env.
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
  "$engine" run -d --name "$name" --restart unless-stopped \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
    ${env[@]+"${env[@]}"} \
    -v "$mission:/app/mission.yaml:ro,Z" \
    "$image" >/dev/null
  echo "started $name. Follow it with: deploy/run.sh logs $agent"
}

case "$command" in
  build) build ;;
  up) up ;;
  logs) "$engine" logs -f "$name" ;;
  down) "$engine" rm -f "$name" ;;
esac
