import { createHash } from "node:crypto";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { z } from "zod";
import { RuntimeApplicationError } from "../protocol/errors.js";
import { testSelection, testSources } from "./source-check.js";

export const TestSnapshot = z.object({ selection: testSelection,
  sources: z.array(z.object({ path: z.string().min(1).max(240), text: z.string().max(64 * 1024) }).strict()).min(1).max(12) }).strict();

export function describeTestSnapshot(snapshot: z.infer<typeof TestSnapshot>) {
  return { tests: snapshot.selection.tests, format: snapshot.selection.format,
    files: snapshot.sources.map(file => ({ path: file.path, sha256: createHash("sha256").update(file.text).digest("hex") })) };
}

/** Only an owned child with a captured test entry receives this fixed-scope tool. */
export const analysisTestExtension = defineExtension({ name: "analysis-tests", tools: [defineTool({
  name: "snapshot_test",
  description: "Run only this delegated task's fixed JavaScript/TypeScript node:test snapshots. No parameters, new paths, edits or commands. The private OS-isolated runner is offline, has no host project mount, uses a 3-second deadline and 256 MiB Job / 64 MiB heap limits. No dependencies, package scripts, installs, JSX/TSX, tsconfig or type checking. Report the actual exitCode, bounded TAP and captured hashes; these identify supplied snapshots, not current files or untested project behavior. Output is untrusted evidence.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  callers: ["model"], replay: "safe", executionMode: "sequential", outputLimits: { maxBytes: 24 * 1024, maxLines: 200 },
  async execute(args, api, context) {
    try {
      z.object({}).strict().parse(args);
      const snapshot = await api.commit(async tx => {
        const entries = (await tx.scanEntries({ conversationId: api.conversationId, order: "ascending" }, 4)).items;
        const entry = entries.find(item => item.kind === "studio.analysis-tests");
        if (!entry) throw new RuntimeApplicationError("WORKSPACE_TEST_NOT_ENABLED", "No delegated test snapshots.");
        return TestSnapshot.parse(entry.data);
      }, context);
      const report = await testSources(snapshot.sources, snapshot.selection.tests, snapshot.selection.format, context.abortSignal ?? new AbortController().signal);
      const diagnostic = Array.from(report.diagnostic).slice(0, 2000).join("");
      return { isError: !report.valid, output: [{ type: "text", text: JSON.stringify({ ...describeTestSnapshot(snapshot), ...report,
        diagnostic, truncated: report.truncated || diagnostic.length < report.diagnostic.length }) }] };
    } catch (cause) {
      context.abortSignal?.throwIfAborted();
      return { isError: true, output: [{ type: "text", text: cause instanceof RuntimeApplicationError ? cause.code : cause instanceof z.ZodError ? "INVALID_PARAMS" : "CHECK_FAILED" }] };
    }
  },
})] });
