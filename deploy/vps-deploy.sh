#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# DocHub VPS Deployment & Verification Script
# Invoked by GitHub Actions over SSH after pushing new GHCR images.
# Outputs structured diagnostics on failure so AI Agents can inspect via:
#   gh run view <run-id> --log-failed
# ==============================================================================

DEPLOY_DIR="${1:-$(pwd)}"
NEW_TAG="${2:-latest}"
HEALTH_TIMEOUT_SECONDS="${HEALTH_TIMEOUT_SECONDS:-60}"

cd "${DEPLOY_DIR}"

if [ ! -f ".env" ]; then
  echo "::error::Missing .env in ${DEPLOY_DIR}. Copy .env.example to .env and fill required values."
  exit 1
fi

mkdir -p ./data/uploads

# Load port overrides safely from .env
API_HOST_PORT="$(grep -E '^API_HOST_PORT=' .env | tail -n 1 | cut -d '=' -f2- || true)"
PORTAL_HOST_PORT="$(grep -E '^PORTAL_HOST_PORT=' .env | tail -n 1 | cut -d '=' -f2- || true)"
API_HOST_PORT="${API_HOST_PORT:-4100}"
PORTAL_HOST_PORT="${PORTAL_HOST_PORT:-3100}"

PREV_TAG="$(grep -E '^IMAGE_TAG=' .env | tail -n 1 | cut -d '=' -f2- || true)"
echo "[deploy] deploy_dir=${DEPLOY_DIR} previous_tag=${PREV_TAG:-unknown} target_tag=${NEW_TAG}"

# Persist IMAGE_TAG in .env so subsequent restarts keep the exact deployed revision
if grep -qE '^IMAGE_TAG=' .env; then
  sed -i.bak "s|^IMAGE_TAG=.*|IMAGE_TAG=${NEW_TAG}|" .env && rm -f .env.bak
else
  printf '\nIMAGE_TAG=%s\n' "${NEW_TAG}" >> .env
fi

export IMAGE_TAG="${NEW_TAG}"

echo "[deploy] Pulling images for tag=${IMAGE_TAG}..."
if [ "${USE_HOST_DOCKER_AUTH:-false}" = "true" ]; then
  docker compose pull dochub-server dochub-portal
else
  # Isolate an empty DOCKER_CONFIG so stale/unrelated ghcr.io logins on a shared VPS
  # never cause `denied: denied` when pulling public GHCR images.
  TMP_DOCKER_CONFIG="$(mktemp -d)"
  trap 'rm -rf "${TMP_DOCKER_CONFIG}"' EXIT
  printf '{"auths":{}}\n' > "${TMP_DOCKER_CONFIG}/config.json"
  if [ -d "${HOME}/.docker/cli-plugins" ]; then
    ln -s "${HOME}/.docker/cli-plugins" "${TMP_DOCKER_CONFIG}/cli-plugins"
  fi
  DOCKER_CONFIG="${TMP_DOCKER_CONFIG}" docker compose pull dochub-server dochub-portal
fi

echo "[deploy] Applying containers..."
docker compose up -d --remove-orphans

wait_for_http() {
  local name="$1"
  local url="$2"
  local deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS))

  while [ "${SECONDS}" -lt "${deadline}" ]; do
    if response="$(curl -fsS --max-time 3 "${url}" 2>/dev/null)"; then
      echo "[health] ${name} OK: ${response}"
      return 0
    fi
    sleep 2
  done

  echo "::error::Healthcheck timed out for ${name} (${url}) after ${HEALTH_TIMEOUT_SECONDS}s"
  return 1
}

dump_diagnostics() {
  echo "==================== VPS DEPLOY FAILURE DIAGNOSTICS ===================="
  echo "target_tag=${NEW_TAG} previous_tag=${PREV_TAG:-unknown}"
  echo "--- docker compose ps ---"
  docker compose ps -a || true
  echo "--- dochub-server logs (last 100 lines) ---"
  docker compose logs --tail=100 dochub-server || true
  echo "--- dochub-portal logs (last 100 lines) ---"
  docker compose logs --tail=100 dochub-portal || true
  echo "========================================================================"
}

if ! wait_for_http "dochub-server (readyz)" "http://127.0.0.1:${API_HOST_PORT}/readyz"; then
  dump_diagnostics
  exit 1
fi

if ! wait_for_http "dochub-portal" "http://127.0.0.1:${PORTAL_HOST_PORT}/api/health"; then
  dump_diagnostics
  exit 1
fi

echo "[deploy] Deployment verified successfully."
docker compose ps
