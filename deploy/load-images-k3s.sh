#!/usr/bin/env bash
# Intended: values expand here before being sent over ssh (SC2029, SC2016), and
# ask() assigns the password variables with printf -v (SC2154).
# shellcheck disable=SC2029,SC2016,SC2154
# Puts the agent image onto the k3s node's containerd store, for a node that
# cannot reach the image registry (it sits in the DMZ). The chart uses
# pullPolicy IfNotPresent, so pods then start without any pull.
#
# The image comes from Jenkins: each build archives a `docker save` tarball
# (golem-ai-craft-dockerimage.tar) and the tag is the build number. It is
# streamed from the job's artifact URL straight to the node over SSH (no
# container engine and no local copy needed), imported with `sudo k3s ctr` and
# tagged as <repository>:<build>, the name the chart expects.
#
# An image the node already has under this tag is not sent again, and then
# Jenkins isn't contacted or asked for at all.
#
# Prompts (all up front): SSH password, sudo password and, if the image is
# missing, Jenkins username/password.
#
# Optional environment:
#   NODE_SSH       ssh target of the k3s node (default: evolved)
#   IMAGE_TAG      Jenkins build number (default: image.tag in values-k3s.yaml)
#   JENKINS_URL    default: http://build.home.glroland.com:8080 (plain HTTP:
#                  that port does not serve HTTPS)
#   JENKINS_JOB    job name, "folder/job" for a folder (default: golem-ai-craft)
#   JENKINS_USER   username (asked if unset)
#   (the password is only ever read from the prompt)
# --force (or FORCE=1) sends the image even if the node already has it.
# Jenkins keeps only the last 3 builds' artifacts (Jenkinsfile buildDiscarder).
set -euo pipefail

for arg in "$@"; do
  case "${arg}" in
    --force) FORCE=1 ;;
    *) echo "usage: $0 [--force]" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VALUES_FILE="${SCRIPT_DIR}/helm/golem-ai-craft/values-k3s.yaml"
NODE_SSH="${NODE_SSH:-evolved}"
ARTIFACT=golem-ai-craft-dockerimage.tar

repository="$(awk '/^ *repository:/ {print $2; exit}' "${VALUES_FILE}")"
tag="${IMAGE_TAG:-$(awk '/^ *tag:/ {gsub(/"/, "", $2); print $2; exit}' "${VALUES_FILE}")}"
[ -n "${repository}" ] && [ -n "${tag}" ] || { echo "error: cannot read image repository/tag from ${VALUES_FILE}" >&2; exit 1; }
name="${repository##*/}"

ask() { # ask VAR "prompt" [silent]
  local var="$1" prompt="$2" value
  if [ "${3:-}" = silent ]; then read -r -s -p "${prompt}: " value </dev/tty; echo >&2
  else read -r -p "${prompt}: " value </dev/tty; fi
  printf -v "${var}" '%s' "${value}"
}

# One SSH connection (password asked once) shared by every ssh below.
CTL_DIR="$(mktemp -d)"
SSH_OPTS=(-o ControlMaster=auto -o "ControlPath=${CTL_DIR}/c" -o ControlPersist=yes)
remote_dir=""
cleanup() {
  [ -z "${remote_dir}" ] || ssh "${SSH_OPTS[@]}" "${NODE_SSH}" "rm -rf '${remote_dir}'" 2>/dev/null || true
  ssh "${SSH_OPTS[@]}" -O exit "${NODE_SSH}" 2>/dev/null || true
  rm -rf "${CTL_DIR}"
}
trap cleanup EXIT
# Under set -e a failing command would otherwise end the script without a word.
trap 'echo "error: load-images-k3s.sh stopped at line ${LINENO} (exit $?)" >&2' ERR

echo "Connecting to ${NODE_SSH} (enter the SSH password if asked)..."
remote_dir="$(ssh "${SSH_OPTS[@]}" "${NODE_SSH}" 'mktemp -d')"

# Ask for sudo's password now and check it, not after the download. It is sent
# to `sudo -S` on stdin over the SSH connection, never on a command line.
ask sudo_password "sudo password on ${NODE_SSH}" silent
printf '%s\n' "${sudo_password}" | ssh "${SSH_OPTS[@]}" "${NODE_SSH}" "sudo -S -p '' true" \
  || { echo "error: sudo on ${NODE_SSH} rejected that password" >&2; exit 1; }

# Runs a sh script as root on the node, base64-encoded so no quoting layer can
# mangle it.
node_root() {
  local b64
  b64="$(printf '%s' "$1" | base64 | tr -d '\n')"
  printf '%s\n' "${sudo_password}" \
    | ssh "${SSH_OPTS[@]}" "${NODE_SSH}" "sudo -S -p '' sh -c \"\$(echo ${b64} | base64 -d)\""
}

has_image() {
  local present
  present="$(node_root 'k3s ctr -n k8s.io images ls -q' | tr -d '\r')"
  grep -qxF "${repository}:${tag}" <<<"${present}"
}

if [ "${FORCE:-0}" != 1 ] && has_image; then
  echo "${repository}:${tag} is already in k3s on ${NODE_SSH}."
  exit 0
fi

JENKINS_URL="${JENKINS_URL:-http://build.home.glroland.com:8080}"
JENKINS_URL="${JENKINS_URL%/}"
JENKINS_JOB="${JENKINS_JOB:-golem-ai-craft}"
[ -n "${JENKINS_USER:-}" ] || ask JENKINS_USER "Jenkins username"
ask jenkins_password "Jenkins password (or API token) for ${JENKINS_USER}" silent

job_path=""
IFS=/ read -r -a job_parts <<<"${JENKINS_JOB}"
for part in "${job_parts[@]}"; do job_path+="/job/${part}"; done
build_url="${JENKINS_URL}${job_path}/${tag}"

# curl reads the credentials from a config on stdin, so they never appear in
# the process list.
jenkins_curl() {
  local escaped
  escaped="$(printf '%s:%s' "${JENKINS_USER}" "${jenkins_password}" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  printf 'user = "%s"\n' "${escaped}" | curl --fail --show-error --location -K - "$@"
}

echo "Checking Jenkins build ${tag}..."
jenkins_curl --silent --output /dev/null "${build_url}/api/json" || {
  echo "error: cannot read ${build_url} (wrong URL/job/credentials, or build ${tag} was discarded)" >&2
  exit 1
}

echo "${name}: Jenkins build ${tag} -> ${NODE_SSH}..."
jenkins_curl --progress-bar "${build_url}/artifact/${ARTIFACT}" \
  | ssh "${SSH_OPTS[@]}" "${NODE_SSH}" "cat > '${remote_dir}/${name}.tar'"
ssh "${SSH_OPTS[@]}" "${NODE_SSH}" "test -s '${remote_dir}/${name}.tar'" \
  || { echo "error: ${name} tarball is empty" >&2; exit 1; }

# docker save names the image <name>:<build>; ctr stores that as
# docker.io/library/<name>:<build>. Tag it as the chart's reference.
echo "Importing into k3s..."
remote_script='set -e
if [ FORCEVALUE = 1 ]; then
  # Removed only now that the new tarball has arrived.
  for ref in "docker.io/library/NAME:TAG" "REPO:TAG"; do
    k3s ctr -n k8s.io images rm "$ref" >/dev/null 2>&1 || true
  done
fi
k3s ctr -n k8s.io images import "REMOTE_DIR/NAME.tar" >/dev/null
src=$(k3s ctr -n k8s.io images ls -q | grep -xE "(docker.io/library/)?NAME:TAG" | head -1)
[ -n "$src" ] || { echo "imported image NAME:TAG not found" >&2; exit 1; }
k3s ctr -n k8s.io images tag --force "$src" "REPO:TAG" >/dev/null'
remote_script="${remote_script//FORCEVALUE/${FORCE:-0}}"
remote_script="${remote_script//REMOTE_DIR/${remote_dir}}"
remote_script="${remote_script//NAME/${name}}"
remote_script="${remote_script//TAG/${tag}}"
remote_script="${remote_script//REPO/${repository}}"
node_root "${remote_script}"

has_image || { echo "error: ${repository}:${tag} is not on ${NODE_SSH} after import" >&2; exit 1; }
echo "${repository}:${tag} is in k3s on ${NODE_SSH}."
