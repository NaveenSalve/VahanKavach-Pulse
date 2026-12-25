#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

HOST="${CV_WORKER_HOST:-127.0.0.1}"
PORT="${CV_WORKER_PORT:-8765}"
VENV_PY="./.venv/bin/python"

if [[ ! -x "$VENV_PY" ]]; then
  echo "ERROR: $VENV_PY not found. Run ./cv_worker/setup.sh first." >&2
  exit 1
fi

if curl -sf --max-time 2 "http://${HOST}:${PORT}/health" >/dev/null 2>&1; then
  echo "[start_worker] Worker already running at http://${HOST}:${PORT}"
  curl -s "http://${HOST}:${PORT}/health"
  echo
  exit 0
fi

export CV_WORKER_HOST="$HOST"
export CV_WORKER_PORT="$PORT"
export RTDETR_MODEL_ID="${RTDETR_MODEL_ID:-PekingU/rtdetr_r18vd_coco_o365}"
export RTDETR_FP16="${RTDETR_FP16:-1}"

exec "$VENV_PY" worker.py
