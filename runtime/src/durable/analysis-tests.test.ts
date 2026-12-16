import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { prepareSnapshotEdit, readCapturedTestFile, SnapshotProposal, TestSnapshot } from "./analysis-tests.js";

test("captured test snapshot reader serves bounded line windows only", () => {
  const text = ["line-one", "line-two", "line-three", "line-four"].join("\n") + "\n";
  const snapshot = TestSnapshot.parse({ selection: { files: ["add.test.mjs"], tests: ["add.test.mjs"], format: "module" },
    sources: [{ path: "add.test.mjs", text }] });
  const result = readCapturedTestFile(snapshot, { path: "add.test.mjs", startLine: 2, lineCount: 2 });
  assert.deepEqual(result, { path: "add.test.mjs", sha256: createHash("sha256").update(text).digest("hex"),
    startLine: 2, endLine: 3, totalLines: 4, text: "line-two\nline-three",
    truncated: true, lineTruncated: false, nextStartLine: 4 });
  assert.equal(readCapturedTestFile(snapshot, { path: "add.test.mjs", startLine: 4, lineCount: 2 }).text, "line-four");
  assert.equal(readCapturedTestFile(snapshot, { path: "add.test.mjs", startLine: 4, lineCount: 2 }).nextStartLine, null);
  assert.throws(() => readCapturedTestFile(snapshot, { path: "outside.test.mjs", startLine: 1, lineCount: 1 }), /not captured/);
  assert.throws(() => readCapturedTestFile(snapshot, { path: "add.test.mjs", startLine: 9, lineCount: 1 }), /past the captured file/);
  const long = TestSnapshot.parse({ selection: { files: ["long.test.mjs"], tests: ["long.test.mjs"], format: "module" },
    sources: [{ path: "long.test.mjs", text: "x".repeat(3000) + "\nnext" }] });
  const clipped = readCapturedTestFile(long, { path: "long.test.mjs", startLine: 1, lineCount: 2 });
  assert.equal(clipped.text.length, 2000); assert.equal(clipped.lineTruncated, true); assert.equal(clipped.truncated, true);
  assert.equal(clipped.nextStartLine, 2);
  const many = TestSnapshot.parse({ selection: { files: ["many.test.mjs"], tests: ["many.test.mjs"], format: "module" },
    sources: [{ path: "many.test.mjs", text: Array.from({ length: 200 }, () => "y".repeat(100)).join("\n") }] });
  const bounded = readCapturedTestFile(many, { path: "many.test.mjs", startLine: 1, lineCount: 120 });
  assert.ok(Buffer.byteLength(bounded.text) <= 10 * 1024); assert.ok(bounded.endLine < 120); assert.equal(bounded.nextStartLine, bounded.endLine + 1);
  const crlf = TestSnapshot.parse({ selection: { files: ["crlf.test.mjs"], tests: ["crlf.test.mjs"], format: "module" },
    sources: [{ path: "crlf.test.mjs", text: "a\r\nb\r\n" }] });
  assert.equal(readCapturedTestFile(crlf, { path: "crlf.test.mjs", startLine: 2, lineCount: 1 }).text, "b");
});

test("captured snapshot proposals apply simultaneous replacements to the original only", () => {
  const text = "const a=1;\nconst b=2;\nconst word='one one';\n";
  const snapshot = TestSnapshot.parse({ selection: { files: ["add.mjs", "add.test.mjs"], tests: ["add.test.mjs"], format: "module" },
    allowEdits: true, sources: [{ path: "add.mjs", text }, { path: "add.test.mjs", text: "import test from 'node:test';" }] });
  const baseSha256 = createHash("sha256").update(text).digest("hex");
  const edits = [{ oldText: "a=1", newText: "a=3" }, { oldText: "b=2", newText: "b=4" }];
  const prepared = prepareSnapshotEdit(snapshot, { path: "add.mjs", edits });
  assert.equal(prepared.after, "const a=3;\nconst b=4;\nconst word='one one';\n");
  assert.deepEqual(prepared.proposal, { path: "add.mjs", edits, baseSha256 });
  assert.deepEqual(prepareSnapshotEdit(snapshot, { ...prepared.proposal, edits }).proposal, prepared.proposal);
  assert.throws(() => prepareSnapshotEdit(snapshot, { path: "add.mjs", edits: [{ oldText: "a=1", newText: "a=3" }, { oldText: "a=1", newText: "a=4" }] }),
    { code: "WORKSPACE_EDIT_OVERLAP" });
  assert.throws(() => prepareSnapshotEdit(snapshot, { path: "add.mjs", edits: [{ oldText: "one", newText: "two" }] }),
    { code: "WORKSPACE_EDIT_NOT_UNIQUE" });
  assert.throws(() => prepareSnapshotEdit(snapshot, { path: "add.mjs", edits: [{ oldText: "const a=1;\nconst b=2", newText: "x" }, { oldText: "b=2", newText: "y" }] }),
    { code: "WORKSPACE_EDIT_OVERLAP" });
  assert.throws(() => prepareSnapshotEdit(snapshot, { path: "add.mjs", edits: [{ oldText: "a=1", newText: "a=1" }] }),
    { code: "WORKSPACE_EDIT_UNCHANGED" });
  assert.throws(() => prepareSnapshotEdit(snapshot, { path: "add.mjs", baseSha256: "0".repeat(64), edits }),
    { code: "WORKSPACE_FILE_CHANGED" });
  assert.equal(snapshot.sources[0]!.text, text, "proposals never mutate the captured original");
  const single = prepareSnapshotEdit(snapshot, { path: "add.mjs", oldText: "a=1", newText: "a=3" });
  assert.deepEqual(single.proposal, { path: "add.mjs", oldText: "a=1", newText: "a=3", baseSha256 });
  assert.equal(SnapshotProposal.safeParse({ ...single.proposal, edits }).success, false, "both proposal forms cannot be combined");
  assert.equal(SnapshotProposal.safeParse({ path: "add.mjs", baseSha256,
    edits: Array.from({ length: 9 }, (_, index) => ({ oldText: `line-${index}`, newText: `changed-${index}` })) }).success, false);
});
