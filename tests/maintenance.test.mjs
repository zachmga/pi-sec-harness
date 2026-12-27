import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { validateArguments } from "../src/validate-arguments.mjs";
import { writeLocalConfig } from "../scripts/setup-config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("setup generates a portable server path and preserves existing configuration", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-"));
  try {
    const harnessRoot = path.join(temp, "harness with spaces");
    fs.mkdirSync(path.join(harnessRoot, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(harnessRoot, "src"));
    fs.writeFileSync(path.join(harnessRoot, "src", "mcp-server.mjs"), "");
    fs.copyFileSync(path.join(root, ".codex", "config.example.toml"), path.join(harnessRoot, ".codex", "config.example.toml"));
    const output = writeLocalConfig({ harnessRoot });
    const text = fs.readFileSync(output, "utf8");
    assert.ok(text.includes(JSON.stringify(path.join(harnessRoot, "src", "mcp-server.mjs").replaceAll("\\", "/"))));
    assert.ok(!text.includes("@HARNESS_SERVER@"));
    assert.throws(() => writeLocalConfig({ harnessRoot }), { code: "EEXIST" });
    assert.equal(fs.readFileSync(output, "utf8"), text);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("schema validation enforces boundaries without coercing values", () => {
  const schema = {
    type: "object", required: ["timeout"], additionalProperties: false,
    properties: {
      timeout: { type: "integer", minimum: 15, maximum: 1800 },
      thinking: { type: "string", enum: ["low", "high"] },
      files: { type: "array", items: { type: "string" } },
    },
  };
  for (const timeout of [15, 1800]) validateArguments(schema, { timeout, files: [], thinking: "low" });
  for (const value of [null, [], {}, { timeout: 14 }, { timeout: 1801 }, { timeout: 15.5 },
    { timeout: "15" }, { timeout: Infinity }, { timeout: 15, thinking: "invalid" },
    { timeout: 15, files: [42] }, { timeout: 15, extra: true },
    JSON.parse('{"timeout":15,"__proto__":{}}')]) {
    assert.throws(() => validateArguments(schema, value), { code: -32602 });
  }
});

test("MCP rejects invalid calls before starting workers and remains responsive", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-invalid-"));
  try {
    const calls = [
      { name: "pi_audit_slice", arguments: {} },
      { name: "pi_lookup", arguments: { cwd: temp } },
      { name: "pi_trace_dataflow", arguments: { cwd: temp, entry_point: "example", max_depth: 21 } },
      { name: "pi_review_diff", arguments: { cwd: temp, diff_text: 1 } },
      { name: "pi_run_custom", arguments: { cwd: temp, prompt: "example", tools: [1] } },
      { name: "pi_health_check", arguments: { extra: true } },
      { name: "pi_health_check", arguments: null },
      { name: 123, arguments: {} },
      { name: "missing", arguments: {} },
      { name: "pi_audit_slice", arguments: { cwd: temp, timeout_sec: 0 } },
    ];
    const requests = calls.map((params, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params }));
    requests.push({ jsonrpc: "2.0", id: 100, method: "ping" });
    const child = spawnSync(process.execPath, [path.join(root, "src", "mcp-server.mjs")], {
      input: ["null", ...requests.map((value) => JSON.stringify(value))].join("\n") + "\n",
      encoding: "utf8", timeout: 10000,
      env: { ...process.env, PI_BIN: path.join(temp, "nonexistent-pi"), PI_RUNS_DIR: path.join(temp, "runs") },
    });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stderr);
    const responses = child.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(responses.length, requests.length + 1);
    assert.equal(responses.find((response) => response.id === null).error.code, -32600);
    for (let id = 1; id <= calls.length; id++) {
      assert.equal(responses.find((response) => response.id === id).error.code, -32602);
    }
    assert.deepEqual(responses.find((response) => response.id === 100).result, {});
    assert.equal(fs.existsSync(path.join(temp, "runs")), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("shell scripts use LF line endings", () => {
  for (const name of fs.readdirSync(path.join(root, "scripts")).filter((name) => name.endsWith(".sh"))) {
    assert.equal(fs.readFileSync(path.join(root, "scripts", name), "utf8").includes("\r"), false, name);
  }
});
