#!/usr/bin/env bash
set -euo pipefail

# Launches local vLLM serving thinkingmachines/Inkling-2-Mini with the
# harness-hub Pi-adapted LoRA exposed as model id `inkling-pi`.
#
# Run on your Linux/WSL2 GPU host, then point VLLM_BASE_URL in .codex/config.toml
# and pi-agent/models.json to http://<host>:<port>/v1.

BASE_MODEL="${BASE_MODEL:-thinkingmachines/Inkling-2-Mini}"
LORA_PATH="${LORA_PATH:-./adapters/inkling-pi-adapter/vllm}"
LORA_NAME="${LORA_NAME:-inkling-pi}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8000}"
MAX_MODEL_LEN="${MAX_MODEL_LEN:-131072}"
MAX_LORA_RANK="${MAX_LORA_RANK:-32}"
GPU_MEM_UTIL="${GPU_MEM_UTIL:-0.90}"
ENABLE_SPECULATIVE="${ENABLE_SPECULATIVE:-0}"

if [[ ! -d "${LORA_PATH}" ]]; then
  echo "ERROR: LoRA directory not found at '${LORA_PATH}'." >&2
  echo "Run ./scripts/download-inkling-adapter.sh first or set LORA_PATH." >&2
  exit 1
fi

ARGS=(
  serve "${BASE_MODEL}"
  --host "${HOST}"
  --port "${PORT}"
  --enable-lora
  --max-lora-rank "${MAX_LORA_RANK}"
  --lora-modules "${LORA_NAME}=${LORA_PATH}"
  --enable-auto-tool-choice
  --tool-call-parser inkling
  --reasoning-parser inkling
  --max-model-len "${MAX_MODEL_LEN}"
  --gpu-memory-utilization "${GPU_MEM_UTIL}"
)

if [[ "${ENABLE_SPECULATIVE}" == "1" ]]; then
  SPEC_MODEL="${SPEC_MODEL:-intuit/Inkling-2-Mini-dspark}"
  ARGS+=(
    --speculative-config
    "{\"method\":\"dspark\",\"model\":\"${SPEC_MODEL}\",\"num_speculative_tokens\":7,\"draft_sample_method\":\"probabilistic\"}"
  )
fi

echo "Starting vLLM (${BASE_MODEL} + LoRA ${LORA_NAME}=${LORA_PATH}) on http://${HOST}:${PORT}/v1"
exec vllm "${ARGS[@]}"
