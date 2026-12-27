#!/usr/bin/env bash
set -euo pipefail

# Serves Inkling-2-Mini-pi-adapted via llama.cpp (`llama-server`) using hybrid
# GPU VRAM + System RAM MoE offloading (ideal for 8 GB–16 GB NVIDIA GPUs such
# as RTX 4060 Laptop + 16–64 GB system RAM).
#
# Exposes OpenAI-compatible API at http://127.0.0.1:8000/v1 with model alias
# `inkling-pi`, matching pi-agent/models.json and Codex's `pi_inkling` MCP server.
#
# Default mode (fits 8 GB VRAM + ~24–32 GB system RAM):
#   Base GGUF : unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_XL (~17.6 GB, 98.0% tok agreement)
#   Pi LoRA   : Inkling-2-Mini-pi-adapted-lora-F16.gguf (~27 MB, auto-downloaded)
#
# High-RAM Q8 mode (40+ GB system RAM, no separate LoRA needed):
#   HF_SPEC="harness-hub/Inkling-2-Mini-pi-adapted-GGUF:Q8_0" USE_LORA=0 bash ./scripts/serve-inkling-llamacpp.sh
#
# Tuning knobs are exposed via env vars for roofline / A-B optimization
# (e.g., with https://github.com/sybil-solutions/inference-optimisation-skill).

LLAMA_SERVER_BIN="${LLAMA_SERVER_BIN:-llama-server}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8000}"
ALIAS="${ALIAS:-inkling-pi}"
# Leave empty on loopback (127.0.0.1) so local tools/browser/Pi don't hit 401.
# Set API_KEY=... if binding to 0.0.0.0.
API_KEY="${API_KEY:-}"

# Detect physical core count for decode threads (often faster than HT for MoE CPU offload)
detect_physical_cores() {
  if command -v lscpu >/dev/null 2>&1; then
    local c s
    c="$(lscpu | awk -F: '/^Core\(s\) per socket:/ {gsub(/ /,"",$2); print $2; exit}')"
    s="$(lscpu | awk -F: '/^Socket\(s\):/ {gsub(/ /,"",$2); print $2; exit}')"
    if [[ -n "${c}" && -n "${s}" ]]; then
      echo $(( c * s ))
      return
    fi
  fi
  nproc
}

PHYSICAL_CORES="$(detect_physical_cores)"
THREADS="${THREADS:-${PHYSICAL_CORES}}"
THREADS_BATCH="${THREADS_BATCH:-$(nproc)}"

# Memory / context / KV cache / batch knobs
CTX_SIZE="${CTX_SIZE:-65536}"
GPU_LAYERS="${GPU_LAYERS:-99}"
# MOE_OFFLOAD_MODE:
#   all     -> --cpu-moe (all routed MoE experts in RAM; safest default for 8 GB VRAM)
#   partial -> --n-cpu-moe ${N_CPU_MOE} (keep first few MoE layers in VRAM if headroom allows)
#   none    -> keep MoE on GPU (only for 24+ GB VRAM)
MOE_OFFLOAD_MODE="${MOE_OFFLOAD_MODE:-all}"
N_CPU_MOE="${N_CPU_MOE:-20}"
FIT_MODE="${FIT_MODE:-off}"
FLASH_ATTN="${FLASH_ATTN:-on}"
KV_TYPE_K="${KV_TYPE_K:-q8_0}"
KV_TYPE_V="${KV_TYPE_V:-q8_0}"
BATCH_SIZE="${BATCH_SIZE:-2048}"
UBATCH_SIZE="${UBATCH_SIZE:-512}"
CACHE_REUSE="${CACHE_REUSE:-256}"
PARALLEL_SLOTS="${PARALLEL_SLOTS:-1}"
# Disable mmap when MoE experts are offloaded to CPU RAM (recommended by llama.cpp)
LOAD_MODE="${LOAD_MODE:-none}"
# Skip vision mmproj (~640 MB VRAM) for text-only code audits so --cache-reuse stays active
DISABLE_MMPROJ="${DISABLE_MMPROJ:-1}"

# Model + LoRA selection
HF_SPEC="${HF_SPEC:-unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_XL}"
MODEL_PATH="${MODEL_PATH:-}"
USE_LORA="${USE_LORA:-1}"
LORA_GGUF="${LORA_GGUF:-./adapters/Inkling-2-Mini-pi-adapted-lora-F16.gguf}"
LORA_URL="${LORA_URL:-https://huggingface.co/harness-hub/Inkling-2-Mini-pi-adapted-GGUF/resolve/main/Inkling-2-Mini-pi-adapted-lora-F16.gguf}"
EXTRA_LLAMA_ARGS="${EXTRA_LLAMA_ARGS:-}"

if ! command -v "${LLAMA_SERVER_BIN}" >/dev/null 2>&1; then
  echo "ERROR: '${LLAMA_SERVER_BIN}' not found on PATH." >&2
  echo "Build recent llama.cpp (b12723+) with CUDA or set LLAMA_SERVER_BIN=/path/to/llama-server." >&2
  exit 1
fi

if [[ "${USE_LORA}" == "1" && ! -f "${LORA_GGUF}" ]]; then
  echo "Downloading Pi-adapted LoRA GGUF to ${LORA_GGUF}..."
  mkdir -p "$(dirname "${LORA_GGUF}")"
  curl -fL --retry 3 -o "${LORA_GGUF}" "${LORA_URL}"
fi

ARGS=(
  --host "${HOST}"
  --port "${PORT}"
  --alias "${ALIAS}"
  -ngl "${GPU_LAYERS}"
  -c "${CTX_SIZE}"
  -np "${PARALLEL_SLOTS}"
  -t "${THREADS}"
  -tb "${THREADS_BATCH}"
  -b "${BATCH_SIZE}"
  -ub "${UBATCH_SIZE}"
  --cache-reuse "${CACHE_REUSE}"
  --jinja
  -fa "${FLASH_ATTN}"
  -ctk "${KV_TYPE_K}"
  -ctv "${KV_TYPE_V}"
  --temp 1.0
  --reasoning-format auto
)

if [[ -n "${API_KEY}" ]]; then
  ARGS+=(--api-key "${API_KEY}")
fi

if [[ -n "${LOAD_MODE}" ]]; then
  ARGS+=(--load-mode "${LOAD_MODE}")
fi

if [[ "${DISABLE_MMPROJ}" == "1" ]]; then
  ARGS+=(--no-mmproj)
fi

if [[ -n "${FIT_MODE}" ]]; then
  ARGS+=(--fit "${FIT_MODE}")
fi

if [[ -n "${MODEL_PATH}" ]]; then
  ARGS+=(-m "${MODEL_PATH}")
else
  ARGS+=(-hf "${HF_SPEC}")
fi

if [[ "${USE_LORA}" == "1" && -n "${LORA_GGUF}" ]]; then
  ARGS+=(--lora "${LORA_GGUF}")
fi

if [[ "${MOE_OFFLOAD_MODE}" == "all" ]]; then
  ARGS+=(--cpu-moe)
elif [[ "${MOE_OFFLOAD_MODE}" == "partial" ]]; then
  ARGS+=(--n-cpu-moe "${N_CPU_MOE}")
fi

if [[ -n "${EXTRA_LLAMA_ARGS}" ]]; then
  # shellcheck disable=SC2206
  EXTRA_ARR=(${EXTRA_LLAMA_ARGS})
  ARGS+=("${EXTRA_ARR[@]}")
fi

echo "Starting llama-server (${ALIAS}) on http://${HOST}:${PORT}/v1"
echo "  Model: ${MODEL_PATH:-${HF_SPEC}} | LoRA: $([[ "${USE_LORA}" == "1" ]] && echo "${LORA_GGUF}" || echo "none")"
echo "  Tuning: -ngl ${GPU_LAYERS}, MOE=${MOE_OFFLOAD_MODE}, ctx=${CTX_SIZE}, KV=${KV_TYPE_K}/${KV_TYPE_V}, -t ${THREADS}, -tb ${THREADS_BATCH}, -b ${BATCH_SIZE}/-ub ${UBATCH_SIZE}"
exec "${LLAMA_SERVER_BIN}" "${ARGS[@]}"
