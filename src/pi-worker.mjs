#!/usr/bin/env node
/**
 * Core Pi + Inkling worker runner.
 *
 * Used both by the Codex MCP server (`src/mcp-server.mjs`) and as a standalone
 * CLI (`node src/pi-worker.mjs ...`) to dispatch read-only source-code security
 * audits and dataflow/taint analyses to a local Pi coding agent backed by
 * vLLM-served `Inkling-2-Mini-pi-adapted`.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const HARNESS_ROOT = path.resolve(__dirname, "..");

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

export function loadConfig(overrides = {}) {
  const agentDir = path.resolve(
    overrides.agentDir ??
      process.env.PI_CODING_AGENT_DIR ??
      path.join(HARNESS_ROOT, "pi-agent"),
  );
  const runsDir = path.resolve(
    overrides.runsDir ??
      process.env.PI_RUNS_DIR ??
      path.join(HARNESS_ROOT, "runs"),
  );
  const systemPromptPath = path.resolve(
    overrides.systemPromptPath ??
      process.env.PI_SYSTEM_PROMPT_PATH ??
      path.join(HARNESS_ROOT, "pi-agent", "prompts", "source-audit.md"),
  );
  const auditGuardPath = path.resolve(
    overrides.auditGuardPath ??
      path.join(HARNESS_ROOT, "pi-agent", "extensions", "audit-guard.ts"),
  );

  return {
    piBin: overrides.piBin ?? process.env.PI_BIN ?? "pi",
    provider: overrides.provider ?? process.env.PI_PROVIDER ?? "local-inkling",
    model: overrides.model ?? process.env.PI_MODEL ?? "inkling-pi",
    vllmBaseUrl: (
      overrides.vllmBaseUrl ??
      process.env.VLLM_BASE_URL ??
      "http://127.0.0.1:8000/v1"
    ).replace(/\/+$/, ""),
    thinking:
      overrides.thinking ??
      (process.env.PI_THINKING_LEVEL !== undefined
        ? process.env.PI_THINKING_LEVEL
        : "high"),
    defaultTimeoutSec: Number(
      overrides.defaultTimeoutSec ?? process.env.PI_TIMEOUT_SEC ?? 300,
    ),
    allowBash:
      (overrides.allowBash ?? process.env.PI_ALLOW_BASH === "1") === true,
    useAuditGuard:
      (overrides.useAuditGuard ?? process.env.PI_USE_AUDIT_GUARD !== "0") ===
      true,
    allowedRoot:
      overrides.allowedRoot ??
      (process.env.PI_ALLOWED_ROOT
        ? path.resolve(process.env.PI_ALLOWED_ROOT)
        : null),
    agentDir,
    runsDir,
    systemPromptPath,
    auditGuardPath,
  };
}

export function resolveSafeCwd(targetCwd, config) {
  const resolved = path.resolve(targetCwd || process.cwd());
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Target directory does not exist or is not a directory: ${resolved}`);
  }
  if (config.allowedRoot) {
    const rel = path.relative(config.allowedRoot, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `Target directory '${resolved}' is outside PI_ALLOWED_ROOT ('${config.allowedRoot}').`,
      );
    }
  }
  return resolved;
}

export function sanitizeTools(requestedTools, allowBash = false) {
  const raw = Array.isArray(requestedTools)
    ? requestedTools
    : String(requestedTools || "read,grep,find,ls")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);

  if (raw.length === 0) {
    return ["read", "grep", "find", "ls"];
  }

  const sanitized = [];
  for (const tool of raw) {
    if (READ_ONLY_TOOLS.has(tool)) {
      sanitized.push(tool);
    } else if (tool === "bash" && allowBash) {
      sanitized.push(tool);
    } else {
      throw new Error(
        `Disallowed tool '${tool}'. Permitted tools: ${[
          ...READ_ONLY_TOOLS,
          ...(allowBash ? ["bash"] : []),
        ].join(", ")}.`,
      );
    }
  }
  return [...new Set(sanitized)];
}

/**
 * Extracts text from a Pi assistant message object regardless of whether
 * `content` is a string or an array of content blocks (`{ type: "text", text }`).
 */
function extractMessageText(message) {
  if (!message) return "";
  if (typeof message === "string") return message;
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((block) => block && (block.type === "text" || typeof block.text === "string"))
      .map((block) => block.text ?? "")
      .join("\n");
  }
  if (typeof message.text === "string") return message.text;
  return "";
}

/**
 * Parses Pi `--mode json` JSONL stdout into structured telemetry and final text.
 */
export function parsePiJsonlEvents(stdoutText) {
  const lines = String(stdoutText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const events = [];
  const toolCalls = [];
  const plainLines = [];
  let lastAssistantText = "";
  let streamedDeltas = "";
  let usage = null;
  let stopReason = null;
  let errorMessage = null;

  for (const line of lines) {
    if (!line.startsWith("{")) {
      plainLines.push(line);
      continue;
    }
    try {
      const evt = JSON.parse(line);
      events.push(evt);

      if (evt.type === "tool_execution_start" || evt.type === "tool_call") {
        toolCalls.push({
          tool: evt.toolName ?? evt.name ?? evt.tool ?? "unknown",
          args: evt.args ?? evt.input ?? undefined,
        });
      }

      if (
        evt.type === "message_update" &&
        evt.assistantMessageEvent?.type === "text_delta" &&
        typeof evt.assistantMessageEvent.delta === "string"
      ) {
        streamedDeltas += evt.assistantMessageEvent.delta;
      }

      if (evt.type === "message_end" && evt.message?.role === "assistant") {
        const text = extractMessageText(evt.message);
        if (text) lastAssistantText = text;
        if (evt.message.usage) usage = evt.message.usage;
        // The last assistant message decides the outcome, so a retry that succeeds clears an earlier error.
        stopReason = evt.message.stopReason ?? null;
        errorMessage = evt.message.errorMessage ?? null;
      }

      if (evt.type === "turn_end" && evt.message?.role === "assistant") {
        const text = extractMessageText(evt.message);
        if (text) lastAssistantText = text;
        if (evt.message.usage) usage = evt.message.usage;
      }

      if (evt.type === "agent_end" && Array.isArray(evt.messages)) {
        for (let i = evt.messages.length - 1; i >= 0; i--) {
          const msg = evt.messages[i];
          if (msg?.role === "assistant") {
            const text = extractMessageText(msg);
            if (text) {
              lastAssistantText = text;
              if (msg.usage) usage = msg.usage;
              break;
            }
          }
        }
      }
    } catch {
      plainLines.push(line);
    }
  }

  const finalText =
    lastAssistantText.trim() ||
    streamedDeltas.trim() ||
    plainLines.join("\n").trim();

  return {
    finalText,
    eventCount: events.length,
    toolCallCount: toolCalls.length,
    toolCalls,
    usage,
    stopReason,
    errorMessage,
  };
}

/**
 * Explains why a finished run must not count as a success, or returns null.
 * Pi exits 0 even when the model server is down or the answer was cut off.
 */
export function findFailureReason(execResult, parsed) {
  if (execResult.timedOut) return "Timed out before Pi finished.";
  if (execResult.code !== 0) return `Pi exited with code ${execResult.code}.`;
  if (parsed.stopReason === "error" || parsed.stopReason === "aborted") {
    return `Model request failed: ${parsed.errorMessage ?? parsed.stopReason}`;
  }
  if (parsed.stopReason === "length") {
    return "Answer was cut off at the output token limit.";
  }
  if (!parsed.finalText) return "Pi returned an empty answer.";
  return null;
}

/**
 * Checks `path:line | code` quotes against the files on disk. A quote found
 * within 3 lines of the cited one is accepted, with the real line in `line`.
 */
export function verifyCitations(text, cwd) {
  const root = fs.realpathSync(cwd);
  const squash = (value) => value.replace(/\s+/g, " ").trim();
  const hits = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const match = raw.match(/^[\s\-*]*`?([^`|]+?):(\d+)`?\s*\|\s*(.+?)\s*$/);
    if (!match) continue;
    const hit = { path: match[1].trim(), line: Number(match[2]), code: match[3].replace(/^`(.*)`$/, "$1"), verified: false };
    hits.push(hit);
    try {
      const file = fs.realpathSync(path.resolve(root, hit.path));
      const rel = path.relative(root, file);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        hit.reason = "outside the target directory";
        continue;
      }
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      const wanted = squash(hit.code);
      const offset = [0, -1, 1, -2, 2, -3, 3].find(
        (o) => wanted && squash(lines[hit.line - 1 + o] ?? "") === wanted,
      );
      if (offset === undefined) {
        hit.reason = "quoted code is not at that line";
      } else {
        hit.verified = true;
        hit.line += offset;
      }
    } catch {
      hit.reason = "file could not be read";
    }
  }
  return hits;
}

/**
 * Extracts a JSON object from a fenced ```json block or raw JSON response.
 */
export function extractStructuredJson(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;

  const fenced = raw.match(/```json\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // Fall through to raw parse attempt.
    }
  }

  if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resolves an npm `.cmd` shim to the JavaScript file it launches. Running that
 * file through node avoids cmd.exe, which cuts arguments at the first newline
 * and would interpret characters such as `&` in a prompt.
 */
export function resolveWindowsShim(piBin, searchPath = process.env.PATH ?? process.env.Path ?? "") {
  const hasDir = /[\\/]/.test(piBin);
  const names = /\.cmd$/i.test(piBin) ? [piBin] : [`${piBin}.cmd`];
  const dirs = hasDir ? [""] : searchPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const shim = path.resolve(dir, name);
      if (!fs.existsSync(shim)) continue;
      const target = fs.readFileSync(shim, "utf8").match(/"%(?:~dp0|dp0%)\\?([^"]+\.(?:mjs|cjs|js))"/i);
      if (!target) continue;
      const script = path.resolve(path.dirname(shim), target[1].replace(/\\/g, path.sep));
      if (fs.existsSync(script)) return script;
    }
  }
  return null;
}

function buildSpawnSpec(piBin, args) {
  if (/\.(mjs|cjs|js)$/i.test(piBin)) {
    return { command: process.execPath, args: [piBin, ...args], shell: false };
  }
  if (process.platform === "win32" && !/\.(exe|com)$/i.test(piBin)) {
    const script = resolveWindowsShim(piBin);
    if (!script) {
      throw new Error(
        `Could not find the script behind '${piBin}'. Set PI_BIN to the full path of Pi's dist/cli.js.`,
      );
    }
    return { command: process.execPath, args: [script, ...args], shell: false };
  }
  return { command: piBin, args, shell: false };
}

/** Context window Pi will assume for the model, from models.json. */
function readConfiguredContext(config) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(config.agentDir, "models.json"), "utf8"));
    const models = parsed.providers?.[config.provider]?.models ?? [];
    return models.find((m) => m.id === config.model)?.contextWindow ?? null;
  } catch {
    return null;
  }
}

export async function checkHealth(overrides = {}) {
  const config = loadConfig(overrides);
  const result = {
    piBin: config.piBin,
    piAvailable: false,
    piVersion: null,
    agentDir: config.agentDir,
    modelsJsonExists: fs.existsSync(path.join(config.agentDir, "models.json")),
    vllmBaseUrl: config.vllmBaseUrl,
    vllmReachable: false,
    expectedModel: config.model,
    modelLoaded: false,
    loadedModels: [],
    configuredContext: readConfiguredContext(config),
    serverContext: null,
    errors: [],
    warnings: [],
  };

  // 1. Check Pi binary
  try {
    const versionOut = await new Promise((resolve, reject) => {
      const spec = buildSpawnSpec(config.piBin, ["--version"]);
      const child = spawn(spec.command, spec.args, {
        shell: spec.shell,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("Timed out running pi --version"));
      }, 8000);
      child.stdout.on("data", (d) => (out += d.toString("utf8")));
      child.stderr.on("data", (d) => (err += d.toString("utf8")));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve((out || err).trim());
        else reject(new Error(`pi --version exited with code ${code}: ${err.trim()}`));
      });
    });
    result.piAvailable = true;
    result.piVersion = versionOut;
  } catch (err) {
    result.errors.push(`Pi CLI check failed: ${err.message}`);
  }

  // 2. Check vLLM /v1/models endpoint
  const fetchFn = overrides.fetchImpl ?? fetch;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const resp = await fetchFn(`${config.vllmBaseUrl}/models`, {
      signal: controller.signal,
      headers: { Authorization: "Bearer vllm-local" },
    });
    clearTimeout(timer);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }
    const payload = await resp.json();
    const models = Array.isArray(payload?.data)
      ? payload.data.map((m) => m.id).filter(Boolean)
      : [];
    result.vllmReachable = true;
    result.loadedModels = models;
    result.serverContext =
      payload?.data?.find?.((m) => m.id === config.model)?.max_model_len ?? null;
    result.modelLoaded = models.includes(config.model);
    if (!result.modelLoaded) {
      result.errors.push(
        `vLLM is reachable, but model '${config.model}' was not found in [${models.join(", ")}].`,
      );
    }
  } catch (err) {
    const detail = err?.cause?.code ? `${err.message} (${err.cause.code})` : err.message;
    result.errors.push(`vLLM endpoint check failed (${config.vllmBaseUrl}/models): ${detail}`);
  }

  // 3. Compare context sizes. Best effort: llama-server has /props, vLLM reports max_model_len.
  if (result.vllmReachable) {
    try {
      const resp = await fetchFn(`${config.vllmBaseUrl.replace(/\/v1$/, "")}/props`, {
        signal: AbortSignal.timeout(6000),
      });
      if (resp.ok) result.serverContext = (await resp.json())?.default_generation_settings?.n_ctx ?? null;
    } catch {
      // Not llama-server; keep whatever /v1/models reported.
    }
    if (result.serverContext && result.configuredContext > result.serverContext) {
      result.warnings.push(
        `models.json claims a ${result.configuredContext}-token context but the server has ${result.serverContext}. Long runs will fail; lower contextWindow or raise the server's context.`,
      );
    }
  }

  result.ok = result.piAvailable && result.modelsJsonExists && result.vllmReachable && result.modelLoaded;
  return result;
}

export function buildAuditPrompt({ files, focus, contextNotes }) {
  const parts = [
    "Perform a read-only source-code security audit on the target slice below.",
  ];
  if (Array.isArray(files) && files.length > 0) {
    parts.push(`Target files/paths:\n${files.map((f) => `- ${f}`).join("\n")}`);
  } else {
    parts.push("Scope: Start by listing the repository structure and inspecting the most security-relevant source files.");
  }
  if (focus) {
    parts.push(`Security focus / vulnerability classes to prioritize:\n${focus}`);
  }
  if (contextNotes) {
    parts.push(`Additional architecture / threat-model context from Codex:\n${contextNotes}`);
  }
  parts.push(
    "Verify every finding directly in source files before reporting, trace sources to sinks, note existing guards/mitigations, and return the JSON schema specified in your system instructions.",
  );
  return parts.join("\n\n");
}

export function buildDataflowPrompt({ entryPoint, sinkFocus, maxDepth, contextNotes }) {
  const parts = [
    "Perform a read-only source-to-sink dataflow and taint analysis.",
    `Entry point / untrusted source:\n${entryPoint}`,
  ];
  if (sinkFocus) {
    parts.push(`Target sink classes or trust boundaries:\n${sinkFocus}`);
  }
  if (maxDepth) {
    parts.push(`Trace up to approximately ${maxDepth} call hops across modules, listing any uninspected callees under follow_up_targets.`);
  }
  if (contextNotes) {
    parts.push(`Context from Codex:\n${contextNotes}`);
  }
  parts.push(
    "For every path reaching a sensitive sink (or stopped by validation/sanitization), cite exact file:line hops and return the required JSON schema.",
  );
  return parts.join("\n\n");
}

export function buildDiffPrompt({ diffText, baseRef, focus }) {
  const parts = [
    "Perform a read-only security regression and vulnerability review of the following code diff.",
  ];
  if (baseRef) {
    parts.push(`Reference / comparison context: ${baseRef}`);
  }
  if (focus) {
    parts.push(`Focus areas: ${focus}`);
  }
  parts.push(
    "Inspect surrounding context in the actual source files (using read/grep) for any modified functions before drawing conclusions. Return the required JSON schema.",
  );
  parts.push(`Diff to review:\n\`\`\`diff\n${diffText}\n\`\`\``);
  return parts.join("\n\n");
}

export function buildLookupPrompt({ instruction, paths }) {
  const parts = [`Lookup:\n${instruction}`];
  if (Array.isArray(paths) && paths.length > 0) {
    parts.push(`Search only in:\n${paths.map((p) => `- ${p}`).join("\n")}`);
  }
  return parts.join("\n\n");
}

/**
 * Guided lookup: the lead does the reasoning, the model only searches and
 * quotes. Thinking is off, and every quote is checked against the source.
 */
export async function runLookup({ cwd, instruction, paths, timeoutSec, configOverrides }) {
  if (!String(instruction || "").trim()) throw new Error("Lookup instruction must be a non-empty string.");
  const result = await runPiWorker({
    cwd,
    prompt: buildLookupPrompt({ instruction, paths }),
    tools: ["read", "grep", "find"],
    thinking: "off",
    timeoutSec,
    configOverrides: {
      systemPromptPath: path.join(HARNESS_ROOT, "pi-agent", "prompts", "lookup.md"),
      ...configOverrides,
    },
  });
  const hits = verifyCitations(result.rawResponse, result.cwd);
  return {
    ...result,
    hits,
    unverifiedCount: hits.filter((h) => !h.verified).length,
    // Without a search, "not found" means nothing.
    searched: result.toolCallCount > 0,
  };
}

export async function runPiWorker(options) {
  const config = loadConfig(options.configOverrides);
  const cwd = resolveSafeCwd(options.cwd, config);
  const tools = sanitizeTools(options.tools, config.allowBash);
  const timeoutSec = Math.max(
    10,
    Math.min(Number(options.timeoutSec ?? config.defaultTimeoutSec), 1800),
  );
  const thinking = options.thinking ?? config.thinking;
  const prompt = String(options.prompt || "").trim();
  if (!prompt) {
    throw new Error("Prompt must be a non-empty string.");
  }

  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto
    .randomBytes(3)
    .toString("hex")}`;
  fs.mkdirSync(config.runsDir, { recursive: true });
  const auditLogPath = path.join(config.runsDir, `${runId}.audit.jsonl`);
  const rawEventsPath = path.join(config.runsDir, `${runId}.events.jsonl`);
  const summaryPath = path.join(config.runsDir, `${runId}.result.json`);

  const args = [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--provider",
    config.provider,
    "--model",
    config.model,
    "--tools",
    tools.join(","),
    // The target repository is untrusted: never load its extensions (they run
    // as code), skills, prompt templates, themes, or AGENTS.md/CLAUDE.md.
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
  ];

  if (thinking) {
    // Pi falls back to its own default level when the flag is missing.
    args.push("--thinking", thinking === "none" ? "off" : thinking);
  }

  if (fs.existsSync(config.systemPromptPath)) {
    const promptContent = fs.readFileSync(config.systemPromptPath, "utf8").trim();
    if (promptContent) {
      args.push("--append-system-prompt", promptContent);
    }
  }

  if (config.useAuditGuard && fs.existsSync(config.auditGuardPath)) {
    args.push("--extension", config.auditGuardPath);
  }

  args.push(prompt);

  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: config.agentDir,
    PI_AUDIT_LOG: auditLogPath,
    PI_ENFORCE_READ_ONLY: tools.includes("bash") ? "0" : "1",
  };

  const startedAt = Date.now();
  const spawnSpec = buildSpawnSpec(config.piBin, args);

  const execResult = await new Promise((resolve, reject) => {
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd,
      env,
      shell: spawnSpec.shell,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }, timeoutSec * 1000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });

  const durationMs = Date.now() - startedAt;
  fs.writeFileSync(rawEventsPath, execResult.stdout, "utf8");

  const parsed = parsePiJsonlEvents(execResult.stdout);
  const structured = extractStructuredJson(parsed.finalText);
  const failureReason = findFailureReason(execResult, parsed);

  const result = {
    ok: failureReason === null,
    failureReason: failureReason ?? undefined,
    stopReason: parsed.stopReason,
    runId,
    cwd,
    provider: config.provider,
    model: config.model,
    tools,
    exitCode: execResult.code,
    signal: execResult.signal,
    timedOut: execResult.timedOut,
    durationMs,
    eventCount: parsed.eventCount,
    toolCallCount: parsed.toolCallCount,
    toolCalls: parsed.toolCalls,
    usage: parsed.usage,
    structured,
    rawResponse: parsed.finalText,
    stderr: execResult.stderr.trim() || undefined,
    artifacts: {
      eventsJsonl: rawEventsPath,
      summaryJson: summaryPath,
      auditLog: fs.existsSync(auditLogPath) ? auditLogPath : undefined,
    },
  };

  fs.writeFileSync(summaryPath, JSON.stringify(result, null, 2), "utf8");
  return result;
}

// Standalone CLI entrypoint
async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Usage: node src/pi-worker.mjs [options]

Options:
  --health                  Check Pi CLI, models.json, and vLLM /v1/models
  --cwd <dir>               Target repository directory (default: cwd)
  --files <f1,f2>           Comma-separated relative file paths to audit
  --focus <text>            Security focus / CWE classes to prioritize
  --entry-point <text>      Run a dataflow/taint trace from this entry point
  --lookup <text>           Guided lookup: search and quote code, no analysis
  --prompt <text>           Custom read-only audit prompt
  --tools <list>            Tools list (default: read,grep,find,ls)
  --thinking <level>        Thinking level: low|medium|high|none
  --timeout <sec>           Timeout in seconds (default: 300)
`);
    process.exit(0);
  }

  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
  };

  if (argv.includes("--health")) {
    const health = await checkHealth();
    console.log(JSON.stringify(health, null, 2));
    process.exit(health.ok ? 0 : 1);
  }

  const cwd = getArg("--cwd") || process.cwd();
  const tools = getArg("--tools");
  const thinking = getArg("--thinking");
  const timeoutSec = getArg("--timeout");

  if (getArg("--lookup")) {
    const res = await runLookup({
      cwd,
      instruction: getArg("--lookup"),
      paths: getArg("--files")?.split(",").map((s) => s.trim()).filter(Boolean),
      timeoutSec,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  let prompt = getArg("--prompt");
  if (!prompt && getArg("--entry-point")) {
    prompt = buildDataflowPrompt({
      entryPoint: getArg("--entry-point"),
      sinkFocus: getArg("--focus"),
    });
  } else if (!prompt) {
    const filesArg = getArg("--files");
    prompt = buildAuditPrompt({
      files: filesArg ? filesArg.split(",").map((s) => s.trim()).filter(Boolean) : [],
      focus: getArg("--focus"),
    });
  }

  const res = await runPiWorker({ cwd, prompt, tools, thinking, timeoutSec });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  });
}
