#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server for Codex CLI.
 *
 * Bridges OpenAI Codex CLI (lead researcher / planner) to a local Pi coding
 * agent backed by vLLM-served `Inkling-2-Mini-pi-adapted` for high-volume,
 * read-only source-code security auditing and dataflow/taint analysis.
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout per MCP stdio spec.
 */

import readline from "node:readline";
import { validateArguments } from "./validate-arguments.mjs";
import {
  buildAuditPrompt,
  buildDataflowPrompt,
  buildDiffPrompt,
  checkHealth,
  runLookup,
  runPiWorker,
} from "./pi-worker.mjs";

const SERVER_INFO = {
  name: "pi-inkling-sec-harness",
  version: "0.1.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

const TOOLS = [
  {
    name: "pi_health_check",
    description:
      "Verify that the Pi CLI binary, local pi-agent/models.json, and vLLM OpenAI-compatible endpoint are reachable and serving the configured Inkling model.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "pi_lookup",
    description:
      "Preferred for small local models. Ask one narrow search question (e.g. 'every caller of parseRef outside tests'). The model only searches and quotes code; you do the reasoning. Each quote in `hits` is checked against the file: ignore those with verified=false, and do not trust 'NOT FOUND' if searched=false.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute path to the target source repository root." },
        instruction: { type: "string", description: "One specific thing to find and quote." },
        paths: { type: "array", items: { type: "string" }, description: "Optional relative paths to search within." },
        timeout_sec: { type: "integer", minimum: 15, maximum: 1800 },
      },
      required: ["cwd", "instruction"],
      additionalProperties: false,
    },
  },
  {
    name: "pi_audit_slice",
    description:
      "Run a bounded, read-only source-code security audit over specific files or modules using Pi + local Inkling-2-Mini-pi-adapted. Returns structured findings (CWE, file:line, source-to-sink dataflow, missing controls, remediation) plus run telemetry.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the target source repository root.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Relative file paths or directories to inspect in this audit slice (keep slices focused, e.g., 3-15 files).",
        },
        focus: {
          type: "string",
          description:
            "Specific vulnerability classes or components to prioritize (e.g., 'authz bypass, SQL injection, path traversal').",
        },
        context_notes: {
          type: "string",
          description:
            "Architecture, trust-boundary, or threat-model context discovered by Codex to guide Inkling.",
        },
        thinking: {
          type: "string",
          enum: ["low", "medium", "high", "none"],
          description: "Reasoning effort level for Inkling (default: high).",
        },
        timeout_sec: {
          type: "integer",
          minimum: 15,
          maximum: 1800,
          description: "Maximum seconds for this Pi worker run (default: 300).",
        },
      },
      required: ["cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "pi_trace_dataflow",
    description:
      "Dispatch a read-only source-to-sink taint/dataflow trace to Pi + local Inkling starting from an untrusted entry point (route, RPC handler, parser, CLI arg, IPC boundary).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the target source repository root.",
        },
        entry_point: {
          type: "string",
          description:
            "Entry point description, symbol, or file:line where untrusted data enters.",
        },
        sink_focus: {
          type: "string",
          description:
            "Optional sensitive sink types to prioritize (e.g., 'SQL, command execution, file I/O, deserialization, SSRF').",
        },
        max_depth: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Approximate maximum call-graph depth to trace (default: 6).",
        },
        context_notes: {
          type: "string",
          description: "Extra trust-boundary or framework notes from Codex.",
        },
        thinking: {
          type: "string",
          enum: ["low", "medium", "high", "none"],
        },
        timeout_sec: {
          type: "integer",
          minimum: 15,
          maximum: 1800,
        },
      },
      required: ["cwd", "entry_point"],
      additionalProperties: false,
    },
  },
  {
    name: "pi_review_diff",
    description:
      "Review a unified code diff or security patch using Pi + local Inkling, cross-checking modified functions against the full repository source for regressions or incomplete fixes.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the target source repository root.",
        },
        diff_text: {
          type: "string",
          description: "Unified diff text to audit.",
        },
        base_ref: {
          type: "string",
          description: "Optional git commit/branch/PR label for context.",
        },
        focus: {
          type: "string",
          description: "Optional security focus areas for the diff review.",
        },
        thinking: {
          type: "string",
          enum: ["low", "medium", "high", "none"],
        },
        timeout_sec: {
          type: "integer",
          minimum: 15,
          maximum: 1800,
        },
      },
      required: ["cwd", "diff_text"],
      additionalProperties: false,
    },
  },
  {
    name: "pi_run_custom",
    description:
      "Delegate a custom bounded, read-only source analysis task to Pi + local Inkling when specialized prompts are needed.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the target source repository root.",
        },
        prompt: {
          type: "string",
          description: "Task instructions for the Pi + Inkling worker.",
        },
        tools: {
          type: "array",
          items: { type: "string" },
          description:
            "Tool subset for Pi (defaults to ['read','grep','find','ls']; 'bash' requires PI_ALLOW_BASH=1).",
        },
        thinking: {
          type: "string",
          enum: ["low", "medium", "high", "none"],
        },
        timeout_sec: {
          type: "integer",
          minimum: 15,
          maximum: 1800,
        },
      },
      required: ["cwd", "prompt"],
      additionalProperties: false,
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendMessage({ jsonrpc: "2.0", id, error: err });
}

function formatToolResponse(payload, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
    isError,
  };
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "pi_health_check": {
      const health = await checkHealth();
      return formatToolResponse(health, !health.ok);
    }

    case "pi_lookup": {
      const res = await runLookup({
        cwd: args.cwd,
        instruction: args.instruction,
        paths: args.paths,
        timeoutSec: args.timeout_sec,
      });
      return formatToolResponse(res, !res.ok);
    }

    case "pi_audit_slice": {
      const prompt = buildAuditPrompt({
        files: args.files,
        focus: args.focus,
        contextNotes: args.context_notes,
      });
      const res = await runPiWorker({
        cwd: args.cwd,
        prompt,
        tools: ["read", "grep", "find", "ls"],
        thinking: args.thinking,
        timeoutSec: args.timeout_sec,
      });
      return formatToolResponse(res, !res.ok);
    }

    case "pi_trace_dataflow": {
      const prompt = buildDataflowPrompt({
        entryPoint: args.entry_point,
        sinkFocus: args.sink_focus,
        maxDepth: args.max_depth ?? 6,
        contextNotes: args.context_notes,
      });
      const res = await runPiWorker({
        cwd: args.cwd,
        prompt,
        tools: ["read", "grep", "find", "ls"],
        thinking: args.thinking,
        timeoutSec: args.timeout_sec,
      });
      return formatToolResponse(res, !res.ok);
    }

    case "pi_review_diff": {
      const prompt = buildDiffPrompt({
        diffText: args.diff_text,
        baseRef: args.base_ref,
        focus: args.focus,
      });
      const res = await runPiWorker({
        cwd: args.cwd,
        prompt,
        tools: ["read", "grep", "find", "ls"],
        thinking: args.thinking,
        timeoutSec: args.timeout_sec,
      });
      return formatToolResponse(res, !res.ok);
    }

    case "pi_run_custom": {
      const res = await runPiWorker({
        cwd: args.cwd,
        prompt: args.prompt,
        tools: args.tools ?? ["read", "grep", "find", "ls"],
        thinking: args.thinking,
        timeoutSec: args.timeout_sec,
      });
      return formatToolResponse(res, !res.ok);
    }

    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 });
  }
}

async function handleRequest(msg) {
  if (msg === null || typeof msg !== "object" || Array.isArray(msg) ||
      msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return sendError(null, -32600, "Invalid JSON-RPC request");
  }
  const { id, method, params } = msg;

  // Notifications have no `id` and must not produce a JSON-RPC response.
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];

      return sendResult(id, {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === "ping") {
      return sendResult(id, {});
    }

    if (method === "tools/list") {
      return sendResult(id, { tools: TOOLS });
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments === undefined ? {} : params.arguments;
      if (typeof toolName !== "string" || !toolName) {
        return sendError(id, -32602, "Parameter name must be a nonempty string");
      }
      const definition = TOOLS.find((tool) => tool.name === toolName);
      if (!definition) return sendError(id, -32602, "Unknown tool");
      validateArguments(definition.inputSchema, toolArgs);
      const result = await handleToolCall(toolName, toolArgs);
      return sendResult(id, result);
    }

    return sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (err && typeof err.code === "number") {
      return sendError(id, err.code, err.message);
    }
    return sendResult(
      id,
      formatToolResponse({ ok: false, error: err?.message ?? String(err) }, true),
    );
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  handleRequest(msg).catch((err) => {
    process.stderr.write(`[pi-inkling-mcp] Unhandled error: ${err.stack || err}\n`);
  });
});

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
