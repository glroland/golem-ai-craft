#!/usr/bin/env bash
# Deploys the agents to the "evolved" k3s cluster with Helm (values-k3s.yaml).
#
# The cluster's kubeconfig lives in the home-utils repo, looked up in order:
#   1. ~/Projects/github.com/home-utils/evolved/k3s/kubeconfig
#   2. ../home-utils/evolved/k3s/kubeconfig (relative to this repo)
# Override with KUBECONFIG_FILE=/path/to/kubeconfig.
#
# Sign-in is SSO (OIDC): the kubeconfig runs `kubectl oidc-login`, which opens
# a browser the first time (and whenever its cached token expires).
#
# Don't use this together with argo-app-k3s.yaml: Argo CD would undo it.
#
# Usage: deploy-k3s.sh [--force]
#   --force     send the image again even if the node has it, and restart the
#               pods, since Helm alone doesn't when the tag is unchanged
#
# Optional environment:
#   NAMESPACE   target namespace (default: golem-ai-craft)
#   RELEASE     Helm release name (default: golem-ai-craft)
#   IMAGE_TAG   overrides image.tag from values-k3s.yaml
#   HELM_ARGS   extra args for helm, e.g. HELM_ARGS="--dry-run"
#   TIMEOUT     how long to wait for each Deployment's pods (default: 5m)
#   LOAD_IMAGES on by default (set LOAD_IMAGES=0 to skip): first copy the image
#               onto the node over SSH (load-images-k3s.sh, which downloads that
#               build's tarball from Jenkins, so the tag is the build number).
#               Needed while the node cannot reach the image registry (DMZ).
set -euo pipefail

for arg in "$@"; do
  case "${arg}" in
    --force) FORCE=1 ;;
    *) echo "usage: $0 [--force]" >&2; exit 2 ;;
  esac
done
if [ "${FORCE:-0}" = 1 ] && [ "${LOAD_IMAGES:-1}" != 1 ]; then
  echo "error: --force loads the image; don't combine it with LOAD_IMAGES=0" >&2
  exit 2
fi
export FORCE="${FORCE:-0}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CHART_DIR="${SCRIPT_DIR}/helm/golem-ai-craft"
VALUES_FILE="${CHART_DIR}/values-k3s.yaml"
NAMESPACE="${NAMESPACE:-golem-ai-craft}"
RELEASE="${RELEASE:-golem-ai-craft}"
TIMEOUT="${TIMEOUT:-5m}"
KUBECONFIG_REL="home-utils/evolved/k3s/kubeconfig"
dry_run=0
case " ${HELM_ARGS:-} " in *" --dry-run"*) dry_run=1 ;; esac

find_kubeconfig() {
  if [ -n "${KUBECONFIG_FILE:-}" ]; then
    echo "${KUBECONFIG_FILE}"
    return
  fi
  local candidate
  for candidate in \
    "${HOME}/Projects/github.com/${KUBECONFIG_REL}" \
    "${REPO_DIR}/../${KUBECONFIG_REL}"; do
    if [ -f "${candidate}" ]; then
      echo "${candidate}"
      return
    fi
  done
  return 1
}

for tool in kubectl helm; do
  command -v "${tool}" >/dev/null 2>&1 || { echo "error: '${tool}' not found on PATH" >&2; exit 1; }
done
kubectl oidc-login --help >/dev/null 2>&1 || {
  echo "error: kubectl plugin 'oidc-login' (kubelogin) not found; install it, e.g. 'brew install kubelogin'" >&2
  exit 1
}

if ! KUBECONFIG="$(find_kubeconfig)"; then
  echo "error: kubeconfig not found. Looked in:" >&2
  echo "  ${HOME}/Projects/github.com/${KUBECONFIG_REL}" >&2
  echo "  ${REPO_DIR}/../${KUBECONFIG_REL}" >&2
  echo "Set KUBECONFIG_FILE to override." >&2
  exit 1
fi
export KUBECONFIG
echo "Using kubeconfig: ${KUBECONFIG}"

echo "Checking cluster access (SSO sign-in may open your browser)..."
if ! kubectl get namespace >/dev/null; then
  echo "error: cannot reach the cluster / sign-in failed" >&2
  exit 1
fi
echo "Cluster: $(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
echo "Namespace: ${NAMESPACE}"

if [ "${LOAD_IMAGES:-1}" = 1 ] && [ "${dry_run}" = 0 ]; then
  if ! "${SCRIPT_DIR}/load-images-k3s.sh"; then
    echo "error: loading the image onto the node failed; not deploying" >&2
    exit 1
  fi
  # Pods from an earlier failed attempt sit in image-pull backoff (minutes
  # between retries) and would not notice the image just loaded.
  stuck="$(kubectl get pods --namespace "${NAMESPACE}" \
    -l "app.kubernetes.io/name=golem-ai-craft" --no-headers 2>/dev/null \
    | awk '$3 == "ImagePullBackOff" || $3 == "ErrImagePull" {print $1}')"
  if [ -n "${stuck}" ]; then
    echo "Deleting pods stuck pulling images: ${stuck//$'\n'/ }"
    # shellcheck disable=SC2086
    kubectl delete pod --namespace "${NAMESPACE}" ${stuck} --wait=false
  fi
  echo "Image loaded; deploying with Helm..."
fi

extra=()
[ -z "${IMAGE_TAG:-}" ] || extra+=(--set-string "image.tag=${IMAGE_TAG}")
# shellcheck disable=SC2206
extra+=(${HELM_ARGS:-})

helm upgrade --install "${RELEASE}" "${CHART_DIR}" \
  --namespace "${NAMESPACE}" --create-namespace \
  -f "${VALUES_FILE}" \
  ${extra[@]+"${extra[@]}"}   # bash 3.2 (macOS) + set -u: empty array is "unbound"

# A dry run changes nothing, so there is nothing to wait for.
[ "${dry_run}" = 0 ] || exit 0

deployments="$(kubectl get deployments --namespace "${NAMESPACE}" \
  -l "app.kubernetes.io/instance=${RELEASE}" -o name)"
if [ -z "${deployments}" ]; then
  echo "error: no Deployments found for release '${RELEASE}' in '${NAMESPACE}'" >&2
  exit 1
fi

if [ "${FORCE}" = 1 ]; then
  echo "Restarting pods so they use the reloaded image..."
  # shellcheck disable=SC2086
  kubectl rollout restart ${deployments} --namespace "${NAMESPACE}"
fi

echo
echo "Waiting for pods to start (up to ${TIMEOUT} per Deployment)..."
failed=()
for deployment in ${deployments}; do
  kubectl rollout status "${deployment}" --namespace "${NAMESPACE}" \
    --timeout="${TIMEOUT}" || failed+=("${deployment}")
done

echo
kubectl get pods --namespace "${NAMESPACE}"

if [ "${#failed[@]}" -gt 0 ]; then
  echo >&2
  echo "error: rollout did not finish: ${failed[*]}" >&2
  kubectl describe pods --namespace "${NAMESPACE}" >&2 || true
  for deployment in "${failed[@]}"; do
    echo >&2
    echo "--- last log lines: ${deployment} ---" >&2
    kubectl logs "${deployment}" --namespace "${NAMESPACE}" --tail=50 >&2 || true
  done
  exit 1
fi
echo
echo "All pods are up. A running pod may still be failing to join; check:"
echo "  KUBECONFIG=${KUBECONFIG} kubectl logs -n ${NAMESPACE} -l app.kubernetes.io/name=golem-ai-craft -f"
