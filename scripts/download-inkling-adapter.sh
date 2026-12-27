#!/usr/bin/env bash
set -euo pipefail

# Downloads the vLLM-compatible LoRA adapter for Inkling-2-Mini-pi-adapted.
ADAPTER_REPO="${ADAPTER_REPO:-harness-hub/Inkling-2-Mini-pi-adapted}"
LOCAL_DIR="${LOCAL_DIR:-./adapters/inkling-pi-adapter}"

echo "Downloading vllm/* from ${ADAPTER_REPO} into ${LOCAL_DIR}..."

if command -v hf >/dev/null 2>&1; then
  hf download "${ADAPTER_REPO}" --include "vllm/*" --local-dir "${LOCAL_DIR}"
elif command -v huggingface-cli >/dev/null 2>&1; then
  huggingface-cli download "${ADAPTER_REPO}" --include "vllm/*" --local-dir "${LOCAL_DIR}"
elif command -v python3 >/dev/null 2>&1 && python3 -c "import huggingface_hub" >/dev/null 2>&1; then
  python3 -c "from huggingface_hub import snapshot_download; snapshot_download('${ADAPTER_REPO}', allow_patterns=['vllm/*'], local_dir='${LOCAL_DIR}')"
else
  echo "ERROR: Neither 'hf', 'huggingface-cli', nor Python 'huggingface_hub' is installed in this environment." >&2
  echo "Install it in a Python venv (e.g., pip install -U huggingface_hub) and re-run." >&2
  exit 1
fi

echo "Done. Adapter path for vLLM: ${LOCAL_DIR}/vllm"
