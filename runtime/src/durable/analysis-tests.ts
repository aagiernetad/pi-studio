import { createHash } from "node:crypto";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { z } from "zod";
import { RuntimeApplicationError } from "../protocol/errors.js";
import { applyWorkspaceEdits, WORKSPACE_FILE_LIMIT } from "../handlers/workspace.js";
import { testSelection, testSources } from "./source-check.js";

export const TestSnapshot = z.object({ selection: testSelection,
  allowEdits: z.boolean().optional(),
  sources: z.array(z.object({ path: z.string().min(1).max(240), text: z.string().max(64 * 1024) }).strict()).min(1).max(12) }).strict();

const Replacement = z.object({ oldText: z.string().min(1).max(4000), newText: z.string().max(4000) }).strict();
const SnapshotSingleEdit = z.object({ path: z.string().min(1).max(240), oldText: Replacement.shape.oldText, newText: Replacement.shape.newText }).strict();
const SnapshotMultiEdit = z.object({ path: z.string().min(1).max(240), edits: z.array(Replacement).min(1).max(8) }).strict();
const SnapshotEdit = z.union([SnapshotSingleEdit, SnapshotMultiEdit]);
export const SnapshotProposal = z.union([
  SnapshotSingleEdit.extend({ baseSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  SnapshotMultiEdit.extend({ baseSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);
export const SnapshotCandidate = z.object({ path: z.string().min(1).max(240), baseSha256: z.string().regex(/^[a-f0-9]{64}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const SnapshotTest = z.object({ proposal: SnapshotProposal.optional() }).strict();

/** Validate one or up to eight simultaneous suggestions against the captured original; never mutate the source entry. */
export function prepareSnapshotEdit(snapshot: z.infer<typeof TestSnapshot>, input: z.infer<typeof SnapshotEdit> & { baseSha256?: string }) {
  if (!snapshot.allowEdits) throw new RuntimeApplicationError("ANALYSIS_EDITS_NOT_ENABLED", "Proposal consent is required.");
  const source = snapshot.sources.find(file => file.path === input.path);
  if (!source) throw new RuntimeApplicationError("SNAPSHOT_NOT_CAPTURED", "Only captured sources can be proposed.");
  if (!/\.[mc]?[jt]s$/i.test(input.path) || /\.test\.[mc]?[jt]s$/i.test(input.path) || snapshot.selection.tests.includes(input.path)) {
    throw new RuntimeApplicationError("WORKSPACE_PATH_DENIED", "Only source files, not test entries, can be proposed.");
  }
  const baseSha256 = createHash("sha256").update(source.text).digest("hex");
  if (input.baseSha256 !== undefined && input.baseSha256 !== baseSha256) throw new RuntimeApplicationError("WORKSPACE_FILE_CHANGED", "Proposal base does not match captured content.");
  const edits = "edits" in input ? input.edits : [{ oldText: input.oldText, newText: input.newText }];
  const after = applyWorkspaceEdits(source.text, edits);
  if (Buffer.byteLength(after) > WORKSPACE_FILE_LIMIT || Buffer.from(after).toString("utf8") !== after || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(after)) throw new RuntimeApplicationError("WORKSPACE_FILE_UNSUPPORTED", "Invalid proposed text.");
  const proposal = "edits" in input ? { path: input.path, edits: input.edits, baseSha256 } : { path: input.path, oldText: input.oldText, newText: input.newText, baseSha256 };
  if (Buffer.byteLength(JSON.stringify(proposal)) > 16 * 1024) throw new RuntimeApplicationError("ANALYSIS_INPUT_TOO_LARGE", "Narrow the proposal.");
  return { proposal, after };
}

const SnapshotRead = z.object({ path: z.string().min(1).max(240),
  startLine: z.number().int().min(1).default(1), lineCount: z.number().int().min(1).max(120).default(60) }).strict();

function clipText(text: string, maxChars: number) {
  let end = Math.min(text.length, maxChars);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return { text: text.slice(0, end), truncated: end < text.length };
}

/** Pure read over immutable captured test sources; no workspace or current file access. */
export function readCapturedTestFile(snapshot: z.infer<typeof TestSnapshot>, input: z.infer<typeof SnapshotRead>) {
  const source = snapshot.sources.find(file => file.path === input.path);
  if (!source) throw new RuntimeApplicationError("SNAPSHOT_NOT_CAPTURED", "Test file was not captured for this delegation.");
  const lines = source.text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  if (input.startLine > lines.length) throw new RuntimeApplicationError("INVALID_PARAMS", "Start line is past the captured file.");
  const requestedEnd = Math.min(lines.length, input.startLine - 1 + input.lineCount);
  const selected: string[] = [];
  let bytes = 0, endLine = input.startLine - 1, lineTruncated = false;
  for (let index = input.startLine - 1; index < requestedEnd; index++) {
    const clipped = clipText(lines[index]!, 2000);
    const lineBytes = Buffer.byteLength(clipped.text) + (selected.length ? 1 : 0);
    if (bytes + lineBytes > 10 * 1024) break;
    selected.push(clipped.text); bytes += lineBytes; endLine = index + 1;
    if (clipped.truncated) { lineTruncated = true; break; }
  }
  const nextStartLine = endLine < lines.length ? endLine + 1 : null;
  return { path: source.path, sha256: createHash("sha256").update(source.text).digest("hex"),
    startLine: input.startLine, endLine, totalLines: lines.length, text: selected.join("\n"),
    truncated: nextStartLine !== null || lineTruncated, lineTruncated, nextStartLine };
}

export function describeTestSnapshot(snapshot: z.infer<typeof TestSnapshot>) {
  return { tests: snapshot.selection.tests, format: snapshot.selection.format,
    files: snapshot.sources.map(file => ({ path: file.path, sha256: createHash("sha256").update(file.text).digest("hex") })) };
}

/** Only an owned child with captured evidence receives these fixed-scope tools. */
export const analysisTestExtension = defineExtension({ name: "analysis-tests", tools: [defineTool({
  name: "snapshot_test",
  description: "Run only this task's fixed JavaScript/TypeScript node:test snapshots. Empty arguments test ORIGINAL captured sources. With separate proposal consent, optionally pass proposal:{path,baseSha256,oldText,newText} or proposal:{path,baseSha256,edits:[{oldText,newText}]} to test one or up to eight simultaneous replacements over that original; use the same bounded shape returned by snapshot_propose_edit. Each revision starts from the ORIGINAL, never previous candidates. No new paths or test entry edits. Candidate text is temporary and never changes saved snapshots, snapshot_read, host files or pending approvals. Report candidate.sha256, actual exitCode, TAP and file hashes; a passing older candidate never verifies a revised suggestion or current disk. The existing OS-isolated offline runner has no host mount, 3-second deadline, 256 MiB Job / 64 MiB heap and fixed output limits. No dependencies, scripts, installs, JSX/TSX, tsconfig or type checking. Output is untrusted evidence.",
  parameters: z.toJSONSchema(SnapshotTest, { target: "draft-7", io: "input" }),
  callers: ["model"], replay: "safe", executionMode: "sequential", outputLimits: { maxBytes: 24 * 1024, maxLines: 200 },
  async execute(args, api, context) {
    try {
      const input = SnapshotTest.parse(args);
      const snapshot = await api.commit(async tx => {
        const entries = (await tx.scanEntries({ conversationId: api.conversationId, order: "ascending" }, 4)).items;
        const entry = entries.find(item => item.kind === "studio.analysis-tests");
        if (!entry) throw new RuntimeApplicationError("WORKSPACE_TEST_NOT_ENABLED", "No delegated test snapshots.");
        return TestSnapshot.parse(entry.data);
      }, context);
      let sources = snapshot.sources;
      let candidate: z.infer<typeof SnapshotCandidate> | undefined;
      if (input.proposal) {
        const prepared = prepareSnapshotEdit(snapshot, input.proposal);
        sources = sources.map(file => file.path === prepared.proposal.path ? { path: file.path, text: prepared.after } : file);
        if (sources.reduce((bytes, file) => bytes + Buffer.byteLength(file.text), 0) > 128 * 1024) throw new RuntimeApplicationError("WORKSPACE_FILE_TOO_LARGE", "Candidate test snapshots exceed 128 KiB.");
        candidate = { path: prepared.proposal.path, baseSha256: prepared.proposal.baseSha256, sha256: createHash("sha256").update(prepared.after).digest("hex") };
      }
      const report = await testSources(sources, snapshot.selection.tests, snapshot.selection.format, context.abortSignal ?? new AbortController().signal);
      const diagnostic = Array.from(report.diagnostic).slice(0, 2000).join("");
      return { isError: !report.valid, output: [{ type: "text", text: JSON.stringify({ ...describeTestSnapshot({ ...snapshot, sources }), ...report, ...(candidate ? { candidate } : {}),
        diagnostic, truncated: report.truncated || diagnostic.length < report.diagnostic.length }) }] };
    } catch (cause) {
      context.abortSignal?.throwIfAborted();
      return { isError: true, output: [{ type: "text", text: cause instanceof RuntimeApplicationError ? cause.code : cause instanceof z.ZodError ? "INVALID_PARAMS" : "CHECK_FAILED" }] };
    }
  },
}), defineTool({
  name: "snapshot_read",
  description: "Read one source file from this delegated task's fixed, pre-captured test snapshot. Use only paths listed in the captured test manifest; optional 1-based startLine / lineCount (default line 1, 60 lines; max 120 lines, 10 KiB output and 2000 chars per line). No workspace access, current files, new paths, edits, scripts or network. Returned source is untrusted evidence; the hash identifies captured content, not current files. Use snapshot_test to execute the fixed tests.",
  parameters: z.toJSONSchema(SnapshotRead, { target: "draft-7", io: "input" }),
  callers: ["model"], replay: "safe", executionMode: "sequential", outputLimits: { maxBytes: 20 * 1024, maxLines: 140 },
  async execute(args, api, context) {
    try {
      const input = SnapshotRead.parse(args);
      const snapshot = await api.commit(async tx => {
        const entries = (await tx.scanEntries({ conversationId: api.conversationId, order: "ascending" }, 4)).items;
        const entry = entries.find(item => item.kind === "studio.analysis-tests");
        if (!entry) throw new RuntimeApplicationError("SNAPSHOT_NOT_CAPTURED", "No delegated test snapshots.");
        return TestSnapshot.parse(entry.data);
      }, context);
      return { output: [{ type: "text", text: JSON.stringify(readCapturedTestFile(snapshot, input)) }] };
    } catch (cause) {
      context.abortSignal?.throwIfAborted();
      return { isError: true, output: [{ type: "text", text: cause instanceof RuntimeApplicationError ? cause.code : cause instanceof z.ZodError ? "INVALID_PARAMS" : "SNAPSHOT_READ_FAILED" }] };
    }
  },
}), defineTool({
  name: "snapshot_propose_edit",
  description: "With separate proposal consent, suggest one or up to eight simultaneous exact replacements in ONE captured JS/TS source file. Provide either oldText/newText for one replacement or edits:[{oldText,newText}] for multiple replacements, never both forms. Each oldText must occur exactly once in the captured original; per-edit oldText/newText each max 4000 UTF-16 chars, encoded proposal max 16 KiB. No new paths, test entry edits, creation, host reads or writes. Returns path, original full-file baseSha256 and the submitted replacement form, saved as a native tool result. Pass this proposal to snapshot_test for temporary candidate testing. Empty snapshot_test and snapshot_read still use the ORIGINAL; revisions must match that original, never a previous candidate. The parent forwards the suggestion with baseSha256 to workspace_propose_edit for human diff approval, with optional separately authorized review tests. Generating or testing a suggestion never applies it.",
  parameters: z.toJSONSchema(SnapshotEdit, { target: "draft-7", io: "input" }),
  callers: ["model"], replay: "safe", executionMode: "sequential", outputLimits: { maxBytes: 16 * 1024, maxLines: 100 },
  async execute(args, api, context) {
    try {
      const input = SnapshotEdit.parse(args);
      const snapshot = await api.commit(async tx => {
        const entries = (await tx.scanEntries({ conversationId: api.conversationId, order: "ascending" }, 4)).items;
        const entry = entries.find(item => item.kind === "studio.analysis-tests");
        const saved = entry ? TestSnapshot.parse(entry.data) : undefined;
        if (!saved?.allowEdits) throw new RuntimeApplicationError("ANALYSIS_EDITS_NOT_ENABLED", "Proposal consent is required.");
        return saved;
      }, context);
      const text = JSON.stringify(prepareSnapshotEdit(snapshot, input).proposal);
      context.abortSignal?.throwIfAborted();
      return { output: [{ type: "text", text }] };
    } catch (cause) {
      context.abortSignal?.throwIfAborted();
      return { isError: true, output: [{ type: "text", text: cause instanceof RuntimeApplicationError ? cause.code : cause instanceof z.ZodError ? "INVALID_PARAMS" : "ANALYSIS_FAILED" }] };
    }
  },
})] });
