import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkHealth,
  extractStructuredJson,
  findFailureReason,
  parsePiJsonlEvents,
  resolveWindowsShim,
  runLookup,
  runPiWorker,
  sanitizeTools,
  verifyCitations,
} from "../src/pi-worker.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HARNESS_ROOT = path.resolve(__dirname, "..");

function createMockPiScript(dir) {
  const scriptPath = path.join(dir, "mock-pi.mjs");
  const code = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("pi 0.99.0-mock");
  process.exit(0);
}

const prompt = args[args.length - 1] || "";
const hasModeJson = args.includes("--mode") && args.includes("json");
const toolsIdx = args.indexOf("--tools");
const tools = toolsIdx >= 0 ? args[toolsIdx + 1] : "";

const findingPayload = {
  scope_reviewed: ["src/example.js"],
  summary: "Mock audit completed successfully.",
  findings: [
    {
      id: "F-001",
      title: "Unparameterized SQL query",
      cwe: "CWE-89",
      severity: "high",
      confidence: "high",
      location: "src/example.js:12",
      dataflow: {
        source: "src/example.js:4 (req.query.id)",
        steps: ["src/example.js:8 passed to queryUser(id)"],
        sink: "src/example.js:12 (db.query(sql))"
      },
      missing_controls: "No parameterized placeholder used.",
      remediation: "Use parameterized query placeholders."
    }
  ],
  ruled_out: [],
  follow_up_targets: ["src/db.js"],
  _echo: {
    hasModeJson,
    tools,
    agentDir: process.env.PI_CODING_AGENT_DIR || "",
    enforceReadOnly: process.env.PI_ENFORCE_READ_ONLY || "",
    promptPreview: prompt.slice(0, 80)
  }
};

console.log(JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "src/example.js" } }));
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    usage: { input_tokens: 120, output_tokens: 85 },
    content: [{ type: "text", text: "\`\`\`json\\n" + JSON.stringify(findingPayload, null, 2) + "\\n\`\`\`" }]
  }
}));
console.log(JSON.stringify({ type: "agent_end" }));
`;
  fs.writeFileSync(scriptPath, code, "utf8");
  return scriptPath;
}

test("sanitizeTools allows read-only tools and rejects write/edit/bash by default", () => {
  assert.deepEqual(sanitizeTools(["read", "grep", "read"]), ["read", "grep"]);
  assert.throws(() => sanitizeTools(["read", "write"]), /Disallowed tool 'write'/);
  assert.throws(() => sanitizeTools(["bash"], false), /Disallowed tool 'bash'/);
  assert.deepEqual(sanitizeTools(["read", "bash"], true), ["read", "bash"]);
});

test("parsePiJsonlEvents and extractStructuredJson extract telemetry and JSON block", () => {
  const sample = [
    JSON.stringify({ type: "tool_execution_start", toolName: "grep", args: { pattern: "SELECT" } }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        usage: { input_tokens: 50, output_tokens: 30 },
        content: [{ type: "text", text: "```json\n{\"summary\":\"ok\",\"findings\":[]}\n```" }],
      },
    }),
  ].join("\n");

  const parsed = parsePiJsonlEvents(sample);
  assert.equal(parsed.toolCallCount, 1);
  assert.equal(parsed.toolCalls[0].tool, "grep");
  assert.deepEqual(parsed.usage, { input_tokens: 50, output_tokens: 30 });
  assert.deepEqual(extractStructuredJson(parsed.finalText), {
    summary: "ok",
    findings: [],
  });
});

test("checkHealth verifies mock Pi CLI, models.json, and vLLM /v1/models response", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sec-health-"));
  const mockPi = createMockPiScript(tmpDir);

  const mockFetch = async (url) => {
    if (url === "http://127.0.0.1:8000/props") {
      return { ok: true, json: async () => ({ default_generation_settings: { n_ctx: 8192 } }) };
    }
    assert.equal(url, "http://127.0.0.1:8000/v1/models");
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({
        object: "list",
        data: [
          { id: "thinkingmachines/Inkling-2-Mini", object: "model" },
          { id: "inkling-pi", object: "model" },
        ],
      }),
    };
  };

  try {
    const health = await checkHealth({
      piBin: mockPi,
      vllmBaseUrl: "http://127.0.0.1:8000/v1",
      model: "inkling-pi",
      fetchImpl: mockFetch,
    });
    assert.equal(health.ok, true);
    assert.equal(health.piAvailable, true);
    assert.equal(health.piVersion, "pi 0.99.0-mock");
    assert.equal(health.modelsJsonExists, true);
    assert.equal(health.vllmReachable, true);
    assert.equal(health.modelLoaded, true);
    assert.equal(health.serverContext, 8192);
    assert.match(health.warnings[0], /131072-token context but the server has 8192/);

    const missingModel = await checkHealth({
      piBin: mockPi,
      vllmBaseUrl: "http://127.0.0.1:8000/v1",
      model: "nonexistent-lora",
      fetchImpl: mockFetch,
    });
    assert.equal(missingModel.ok, false);
    assert.equal(missingModel.vllmReachable, true);
    assert.equal(missingModel.modelLoaded, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runPiWorker executes headless Pi worker and enforces allowedRoot", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sec-worker-"));
  const runsDir = path.join(tmpDir, "runs");
  const mockPi = createMockPiScript(tmpDir);

  try {
    const result = await runPiWorker({
      cwd: tmpDir,
      prompt: "Audit src/example.js for SQL injection.",
      configOverrides: {
        piBin: mockPi,
        runsDir,
        allowedRoot: tmpDir,
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.toolCallCount, 1);
    assert.equal(result.structured?.findings?.[0]?.cwe, "CWE-89");
    assert.equal(result.structured?._echo?.hasModeJson, true);
    assert.equal(result.structured?._echo?.tools, "read,grep,find,ls");
    assert.equal(result.structured?._echo?.enforceReadOnly, "1");
    assert.ok(fs.existsSync(result.artifacts.eventsJsonl));
    assert.ok(fs.existsSync(result.artifacts.summaryJson));

    // Confirm path-boundary guard rejects directories outside PI_ALLOWED_ROOT
    await assert.rejects(
      () =>
        runPiWorker({
          cwd: path.dirname(tmpDir),
          prompt: "Audit parent dir",
          configOverrides: {
            piBin: mockPi,
            runsDir,
            allowedRoot: tmpDir,
          },
        }),
      /outside PI_ALLOWED_ROOT/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("findFailureReason rejects runs that Pi exits 0 on", () => {
  const outcome = (message) =>
    findFailureReason(
      { code: 0, timedOut: false },
      parsePiJsonlEvents(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], ...message } })),
    );
  const text = [{ type: "text", text: "answer" }];
  assert.match(outcome({ stopReason: "error", errorMessage: "Connection error." }), /Connection error/);
  assert.match(outcome({ stopReason: "length", content: text }), /cut off/);
  assert.match(outcome({ stopReason: "stop" }), /empty answer/);
  assert.equal(outcome({ stopReason: "stop", content: text }), null);
});

test("verifyCitations accepts real quotes, corrects near misses, and rejects invented or outside ones", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sec-cite-"));
  try {
    const repo = path.join(tmpDir, "repo");
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, "a.go"), "package a\n\n\tx := 1\n");
    fs.writeFileSync(path.join(tmpDir, "secret.txt"), "secret\n");
    const hits = verifyCitations(
      ["a.go:3 | x := 1", "- `a.go:1` | `x := 1`", "a.go:3 | x := 2", "../secret.txt:1 | secret", "gone.go:1 | y", "NOT FOUND: z", "DONE"].join("\n"),
      repo,
    );
    assert.deepEqual(hits.map((h) => h.verified), [true, true, false, false, false]);
    assert.equal(hits[1].line, 3);
    assert.match(hits[3].reason, /outside/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runLookup turns thinking off, ignores repository config, and passes multi-line prompts whole", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sec-lookup-"));
  try {
    const mockPi = path.join(tmpDir, "argv-pi.mjs");
    fs.writeFileSync(
      mockPi,
      `const text = JSON.stringify(process.argv.slice(2));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } }));`,
    );
    const res = await runLookup({
      cwd: tmpDir,
      instruction: "line one\nline two & three",
      paths: ["src"],
      configOverrides: { piBin: mockPi, runsDir: path.join(tmpDir, "runs") },
    });
    const argv = JSON.parse(res.rawResponse);
    assert.equal(argv[argv.indexOf("--thinking") + 1], "off");
    for (const flag of ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files"]) {
      assert.ok(argv.includes(flag), flag);
    }
    assert.match(argv.at(-1), /line one\nline two & three[\s\S]*- src/);
    assert.equal(res.searched, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveWindowsShim finds the script behind an npm .cmd shim", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sec-shim-"));
  try {
    const script = path.join(tmpDir, "node_modules", "pi", "cli.js");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "");
    fs.writeFileSync(path.join(tmpDir, "pi.cmd"), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\pi\\cli.js" %*\r\n');
    assert.equal(resolveWindowsShim("pi", tmpDir), script);
    assert.equal(resolveWindowsShim("missing", tmpDir), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio server handles initialize, tools/list, pi_audit_slice, pi_trace_dataflow, pi_review_diff, and pi_health_check", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sec-mcp-"));
  const runsDir = path.join(tmpDir, "runs");
  const mockPi = createMockPiScript(tmpDir);

  const mcpServerPath = path.join(HARNESS_ROOT, "src", "mcp-server.mjs");
  const child = spawn(process.execPath, [mcpServerPath], {
    env: {
      ...process.env,
      PI_BIN: mockPi,
      VLLM_BASE_URL: "http://127.0.0.1:8000/v1",
      PI_RUNS_DIR: runsDir,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`RPC timeout for ${method}`)),
        10000,
      );
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const initResp = await rpc(1, "initialize", {
      protocolVersion: "2025-03-26",
      clientInfo: { name: "codex-test", version: "1.0.0" },
      capabilities: {},
    });
    assert.equal(initResp.result.protocolVersion, "2025-03-26");
    assert.equal(initResp.result.serverInfo.name, "pi-inkling-sec-harness");

    const listResp = await rpc(2, "tools/list");
    const toolNames = listResp.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "pi_health_check",
      "pi_lookup",
      "pi_audit_slice",
      "pi_trace_dataflow",
      "pi_review_diff",
      "pi_run_custom",
    ]);

    const healthResp = await rpc(3, "tools/call", {
      name: "pi_health_check",
      arguments: {},
    });
    const healthData = JSON.parse(healthResp.result.content[0].text);
    assert.equal(healthData.piAvailable, true);
    assert.equal(healthData.piVersion, "pi 0.99.0-mock");
    assert.equal(healthData.modelsJsonExists, true);

    const auditResp = await rpc(4, "tools/call", {
      name: "pi_audit_slice",
      arguments: {
        cwd: tmpDir,
        files: ["src/example.js"],
        focus: "SQL injection",
      },
    });
    assert.equal(auditResp.result.isError, false);
    const auditData = JSON.parse(auditResp.result.content[0].text);
    assert.equal(auditData.ok, true);
    assert.equal(auditData.structured.findings.length, 1);
    assert.equal(auditData.structured.findings[0].cwe, "CWE-89");

    const traceResp = await rpc(5, "tools/call", {
      name: "pi_trace_dataflow",
      arguments: {
        cwd: tmpDir,
        entry_point: "src/example.js:4 GET /users",
        sink_focus: "SQL queries",
        max_depth: 4,
      },
    });
    assert.equal(traceResp.result.isError, false);
    const traceData = JSON.parse(traceResp.result.content[0].text);
    assert.equal(traceData.ok, true);
    assert.match(traceData.structured._echo.promptPreview, /source-to-sink dataflow/i);

    const diffResp = await rpc(6, "tools/call", {
      name: "pi_review_diff",
      arguments: {
        cwd: tmpDir,
        diff_text: "--- a/src/example.js\n+++ b/src/example.js\n@@ -1 +1 @@\n-safe()\n+unsafe()",
        base_ref: "HEAD~1",
      },
    });
    assert.equal(diffResp.result.isError, false);
    const diffData = JSON.parse(diffResp.result.content[0].text);
    assert.equal(diffData.ok, true);
    assert.match(diffData.structured._echo.promptPreview, /security regression/i);
  } finally {
    child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
