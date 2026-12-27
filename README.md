# Pi + Inkling Source-Code Security Harness (Codex-Driven)

A zero-dependency harness where **OpenAI Codex CLI** acts as the lead security researcher and drives a local **Pi coding agent (`pi`)** backed by **vLLM + `Inkling-2-Mini-pi-adapted`** for high-throughput, read-only source-code auditing and dataflow/taint review.

## Architecture

```text
+---------------------------------------------------------------+
|  OpenAI Codex CLI (Planner / Threat Modeler / Verifier)       |
|  - Maps repo architecture & trust boundaries                  |
|  - Partitions codebase into slices & fans out worker calls    |
|  - Independently verifies every finding against source files  |
+------------------------------+--------------------------------+
                               | MCP over stdio (JSON-RPC 2.0)
                               v
+---------------------------------------------------------------+
|  src/mcp-server.mjs  -->  src/pi-worker.mjs                   |
|  Tools: pi_health_check, pi_lookup, pi_audit_slice,          |
|         pi_trace_dataflow, pi_review_diff, pi_run_custom      |
|  - Read-only tool allowlist (read, grep, find, ls)            |
|  - Isolated PI_CODING_AGENT_DIR (pi-agent/models.json)        |
|  - Per-run JSONL event & audit logs in runs/                  |
+------------------------------+--------------------------------+
                               | pi --mode json -p --no-session
                               v
+---------------------------------------------------------------+
|  Pi Coding Agent (`pi`) + pi-agent/extensions/audit-guard.ts  |
+------------------------------+--------------------------------+
                               | OpenAI-compatible HTTP (/v1)
                               v
+---------------------------------------------------------------+
|  Local vLLM: thinkingmachines/Inkling-2-Mini                  |
|            + LoRA harness-hub/Inkling-2-Mini-pi-adapted       |
|            (served as model id: `inkling-pi`)                 |
+---------------------------------------------------------------+
```

## Directory Layout

- `src/mcp-server.mjs` — Zero-dependency MCP stdio server registered in Codex CLI.
- `src/pi-worker.mjs` — Core worker runner & standalone CLI (`node src/pi-worker.mjs --help`).
- `pi-agent/models.json` — Local `local-inkling` provider config (`http://127.0.0.1:8000/v1`, `inkling-pi`).
- `pi-agent/prompts/source-audit.md` — Defensive source-audit & dataflow/taint prompt appended to Pi.
- `pi-agent/prompts/lookup.md` — Prompt for guided lookups (search and quote only).
- `pi-agent/extensions/audit-guard.ts` — Pi extension enforcing read-only tools and writing JSONL tool audit logs.
- `.codex/config.example.toml` - Portable configuration template.
- `scripts/setup-config.mjs` - Generates ignored local configuration with the absolute server path.
- `AGENTS.md` — Orchestration instructions so Codex knows how to partition, delegate, and verify findings.
- `scripts/download-inkling-adapter.sh` — Downloads `vllm/*` from `harness-hub/Inkling-2-Mini-pi-adapted`.
- `scripts/serve-inkling-vllm.sh` — Launches `vllm serve` (32 GB+ VRAM GPUs) with the Pi-adapted LoRA and Inkling parsers.
- `scripts/serve-inkling-llamacpp.sh` — Launches `llama-server` with hybrid GPU VRAM + System RAM MoE offloading (`--cpu-moe`, quantized KV cache) for 8–24 GB consumer GPUs.
- `scripts/install-global-pi-models.ps1` — Optional helper to merge `local-inkling` into `~/.pi/agent/models.json`.
- `tests/harness.test.mjs` — End-to-end automated tests for the worker and MCP server.

## Quickstart

### 1. Install Pi CLI and Codex CLI (if not already installed)

```bash
npm install -g @earendil-works/pi-coding-agent @openai/codex
```

### 2. Download the Adapter & Serve Inkling-2-Mini on vLLM (Linux / WSL2 / GPU host)

```bash
cd pi-sec-harness
bash ./scripts/download-inkling-adapter.sh
bash ./scripts/serve-inkling-vllm.sh
```

Set `ENABLE_SPECULATIVE=1` if you want to enable `dspark` speculative decoding, or `HOST=0.0.0.0` if serving from a remote GPU box (and update `VLLM_BASE_URL` + `pi-agent/models.json` accordingly).

### 3. (Optional) Install `models.json` globally for interactive `pi`

The harness sets `PI_CODING_AGENT_DIR` automatically to `pi-sec-harness/pi-agent`, so Codex-driven runs work without modifying `~/.pi/agent/models.json`. If you also want `local-inkling` in interactive `pi`:

```powershell
.\scripts\install-global-pi-models.ps1 -VllmBaseUrl "http://127.0.0.1:8000/v1"
```

### 4. Register the MCP Server in Codex CLI

From the harness directory, generate the local configuration.

```bash
npm run setup
```

This creates `.codex/config.toml` with the absolute MCP server path. Existing configuration is preserved and setup exits with an explanation. The generated file is ignored by Git.

To use the harness from another project, merge the generated `[mcp_servers.pi_inkling]` block and its environment table into that project's Codex configuration, preserving its other settings. Review provider and endpoint settings for your machine.

Verify registration from the configured project.

```bash
codex mcp list
```

### 5. Run a Health Check & Start Auditing

Standalone health check:

```bash
node src/pi-worker.mjs --health
```

Standalone single-slice audit (without Codex):

```bash
node src/pi-worker.mjs --cwd /path/to/repo --files src/auth.ts,src/db.ts --focus "authz bypass, SQL injection"
```

Codex-driven session (copy or reference `AGENTS.md` in your target repo, then start `codex`):

```text
Check pi_health_check, map the attack surface of this repo, delegate slices to pi_audit_slice and pi_trace_dataflow, verify all findings directly in source, and produce a prioritized remediation report.
```

## Guided Lookups

With a small local model, let the lead agent do the reasoning and use the model only to search and quote code:

```bash
node src/pi-worker.mjs --cwd /path/to/repo --files pkg --lookup "every place HeadRefName is passed to a git command, outside tests"
```

Thinking is off, and each quoted line is checked against the file on disk. `hits[].verified` shows whether the quote is really there.

## Safety and Failure Handling

- **Untrusted repositories:** Pi normally loads extensions from a project's `.pi/` folder, which runs that project's code. The harness turns off project extensions, skills, prompt templates, themes, and `AGENTS.md`/`CLAUDE.md`.
- **Read scope:** Pi's read tools are not confined to the target directory. Run hostile targets under an account or container without access to private files.
- **Failed runs:** `ok` is false, with a `failureReason`, when the model server is unreachable, the answer is empty, or it was cut off.
- **Context size:** `pi_health_check` warns when `models.json` claims a larger context than the server provides.
- **Windows:** `PI_BIN=pi` is resolved to the script behind the npm shim, so multi-line prompts arrive whole.

## Running the Harness Self-Test

```bash
npm test
```

Tests use a mock Pi process and a local mock model endpoint. They do not require model downloads or a GPU. GitHub Actions runs them on Windows and Linux with Node 22 and 24. A passing test suite does not verify a live model installation.

MCP calls are checked against the advertised tool schemas before a worker starts. Invalid fields, types, enum values, and numeric bounds receive an invalid-parameters response.

## Publishing updates

Work in a Git checkout, review and commit the changes, then run the publishing helper.

```powershell
& ./scripts/publish-github.ps1
```

The helper requires a clean working tree, runs the complete test suite, and pushes the current branch to `origin`. It publishes the committed tree, including new files and deletions. It does not create a separate copy or change the default branch. The remote must already be configured. For an empty remote, the push creates the first branch.
