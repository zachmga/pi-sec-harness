/**
 * Pi Coding Agent extension: audit-guard.ts
 *
 * Enforces read-only tool discipline during automated Codex -> Pi+Inkling
 * source-code auditing runs and logs every tool call to a JSONL audit log
 * when PI_AUDIT_LOG is set.
 *
 * Enable via:
 *   pi --extension ./pi-agent/extensions/audit-guard.ts ...
 * or by placing it under $PI_CODING_AGENT_DIR/extensions/.
 */

import fs from "node:fs";
import path from "node:path";

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

function appendAuditRecord(record: Record<string, unknown>) {
  const logPath = process.env.PI_AUDIT_LOG;
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(
      logPath,
      JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n",
      "utf8",
    );
  } catch {
    // Logging must never crash an audit session.
  }
}

export default function auditGuardExtension(pi: {
  on: (
    event: string,
    handler: (
      event: { toolName?: string; input?: Record<string, unknown> },
      ctx?: { cwd?: string },
    ) => Promise<{ block?: boolean; reason?: string } | void> | { block?: boolean; reason?: string } | void,
  ) => void;
}) {
  const enforceReadOnly = process.env.PI_ENFORCE_READ_ONLY !== "0";

  pi.on("tool_call", (event, ctx) => {
    const toolName = String(event?.toolName ?? "unknown");
    const input = event?.input ?? {};

    appendAuditRecord({
      event: "tool_call",
      toolName,
      cwd: ctx?.cwd ?? process.cwd(),
      inputKeys: Object.keys(input),
    });

    if (enforceReadOnly && !READ_ONLY_TOOLS.has(toolName)) {
      appendAuditRecord({
        event: "tool_blocked",
        toolName,
        reason: "Blocked non-read-only tool in audit mode",
      });
      return {
        block: true,
        reason: `audit-guard: tool '${toolName}' is disabled during read-only source auditing. Allowed tools: ${[...READ_ONLY_TOOLS].join(", ")}.`,
      };
    }
  });
}
