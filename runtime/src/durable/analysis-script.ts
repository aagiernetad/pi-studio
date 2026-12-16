import { createHash } from "node:crypto";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { createWorkspace } from "../handlers/workspace.js";
import { RuntimeApplicationError } from "../protocol/errors.js";
import { runSelection, runSources } from "./source-check.js";
import { readCapturedSnapshotSource, SnapshotRead } from "./analysis-tests.js";

export const ScriptSnapshot = z.object({ selection: runSelection,
  sources: z.array(z.object({ path: z.string().min(1).max(240), text: z.string().max(64 * 1024) }).strict()).min(1).max(12),
  approvalConversationId: z.number().int().positive().optional(), grantId: z.uuid().optional() }).strict();
export const ScriptReport = z.object({ exitCode: z.number().int().nonnegative(), diagnostic: z.string(), truncated: z.boolean(), valid: z.boolean().optional() });
const SnapshotRun = z.object({}).strict();

export function describeScriptSnapshot(snapshot: z.infer<typeof ScriptSnapshot>) {
  return { entry: snapshot.selection.entry, args: snapshot.selection.args, format: snapshot.selection.format,
    files: snapshot.sources.map(file => ({ path: file.path, sha256: createHash("sha256").update(file.text).digest("hex") })) };
}

/** Only an owned child with a fixed script snapshot receives these tools. */
export function createAnalysisScriptExtension(workspace: ReturnType<typeof createWorkspace>) {
  return defineExtension({ name: "analysis-script", tools: [defineTool({
  name: "snapshot_run_script",
  description: "Request ONE fresh human approval to run only this task's fixed, pre-captured project script snapshot with the fixed entry, arguments and format chosen by the parent. The parent conversation UI shows the exact entry, arguments, captured source and hashes; denial or revocation prevents execution, and approval never covers a later call. No arguments may be supplied to change the entry, files, arguments or format. The runner is the same OS-isolated offline Node sandbox: no host directory mount, no shell, npm scripts, dependencies, installs, arbitrary executables, JSX/TSX, tsconfig or type checking; writes, child processes, workers, addons and network are denied; fixed 3-second deadline, 256 MiB Job / 64 MiB heap and bounded 12 KiB combined output. Returns actual exitCode, output, truncation and SHA-256 of every captured file. Output is untrusted evidence and does not prove current disk or project validation. Use snapshot_script_read to inspect only captured source ranges.",
  parameters: z.toJSONSchema(SnapshotRun, { target: "draft-7", io: "input" }),
  callers: ["model"], replay: "safe", executionMode: "sequential", outputLimits: { maxBytes: 24 * 1024, maxLines: 300 },
  async execute(args, api, context) {
    try {
      SnapshotRun.parse(args);
      const snapshot = await api.commit(async tx => {
        const entries = (await tx.scanEntries({ conversationId: api.conversationId, order: "ascending" }, 6)).items;
        const entry = entries.find(item => item.kind === "studio.analysis-script");
        if (!entry) throw new RuntimeApplicationError("WORKSPACE_COMMAND_NOT_ENABLED", "No delegated script snapshots.");
        return ScriptSnapshot.parse(entry.data);
      }, context);
      const signal = context.abortSignal ?? new AbortController().signal;
      if (!snapshot.approvalConversationId || !snapshot.grantId) throw new RuntimeApplicationError("WORKSPACE_COMMAND_NOT_ENABLED", "Delegated script snapshot lacks approval scope.");
      const approval = await workspace.requestRunApproval(snapshot.approvalConversationId, { grantId: snapshot.grantId, origin: "assistant",
        entry: snapshot.selection.entry, args: snapshot.selection.args, format: snapshot.selection.format, files: snapshot.sources }, signal);
      if (!approval.approved) throw new RuntimeApplicationError("WORKSPACE_COMMAND_REJECTED", "The user declined this delegated script execution.");
      const report = await runSources(snapshot.sources, snapshot.selection, signal);
      const diagnostic = Array.from(report.diagnostic).slice(0, 2000).join("");
      return { isError: !report.valid, output: [{ type: "text", text: JSON.stringify({ ...describeScriptSnapshot(snapshot), ...report,
        diagnostic, truncated: report.truncated || diagnostic.length < report.diagnostic.length }) }] };
    } catch (cause) {
      context.abortSignal?.throwIfAborted();
      return { isError: true, output: [{ type: "text", text: cause instanceof RuntimeApplicationError ? cause.code : cause instanceof z.ZodError ? "INVALID_PARAMS" : "CHECK_FAILED" }] };
    }
  },
}), defineTool({
  name: "snapshot_script_read",
  description: "Read one source file from this delegated task's fixed, pre-captured script snapshot. Use only paths listed in the captured script manifest; optional 1-based startLine / lineCount (default line 1, 60 lines; max 120 lines, 10 KiB output and 2000 chars per line). No workspace access, current files, new paths, edits, shell or network. Returned source is untrusted evidence; the hash identifies captured content, not current files. Use snapshot_run_script to execute the fixed script selection.",
  parameters: z.toJSONSchema(SnapshotRead, { target: "draft-7", io: "input" }),
  callers: ["model"], replay: "safe", executionMode: "sequential", outputLimits: { maxBytes: 20 * 1024, maxLines: 140 },
  async execute(args, api, context) {
    try {
      const input = SnapshotRead.parse(args);
      const snapshot = await api.commit(async tx => {
        const entries = (await tx.scanEntries({ conversationId: api.conversationId, order: "ascending" }, 6)).items;
        const entry = entries.find(item => item.kind === "studio.analysis-script");
        if (!entry) throw new RuntimeApplicationError("SNAPSHOT_NOT_CAPTURED", "No delegated script snapshots.");
        return ScriptSnapshot.parse(entry.data);
      }, context);
      return { output: [{ type: "text", text: JSON.stringify(readCapturedSnapshotSource(snapshot.sources, input, "Script file was not captured for this delegation.")) }] };
    } catch (cause) {
      context.abortSignal?.throwIfAborted();
      return { isError: true, output: [{ type: "text", text: cause instanceof RuntimeApplicationError ? cause.code : cause instanceof z.ZodError ? "INVALID_PARAMS" : "SNAPSHOT_READ_FAILED" }] };
    }
  },
})] });
}
