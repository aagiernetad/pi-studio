import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { createWorkspace } from "../handlers/workspace.js";
import { RuntimeApplicationError } from "../protocol/errors.js";

export const testSelection = z.object({ files: z.array(z.string().min(1).max(240)).min(1).max(12),
  tests: z.array(z.string().min(1).max(240)).min(1).max(3), format: z.enum(["module", "commonjs"]).default("module") }).strict()
  .refine(input => new Set(input.files.map(path => path.toLowerCase())).size === input.files.length && new Set(input.tests).size === input.tests.length && input.tests.every(path => input.files.includes(path)));
export const runSelection = z.object({ files: z.array(z.string().min(1).max(240)).min(1).max(12),
  entry: z.string().min(1).max(240), args: z.array(z.string().max(200).regex(/^[^\x00-\x1f\x7f]*$/)).max(8).default([]),
  format: z.enum(["module", "commonjs"]).default("module") }).strict()
  .refine(input => new Set(input.files.map(path => path.toLowerCase())).size === input.files.length && input.files.includes(input.entry) &&
    /\.(?:[mc]?[jt]s)$/i.test(input.entry) && !/\.test\.[mc]?[jt]s$/i.test(input.entry) && input.args.reduce((sum, arg) => sum + arg.length, 0) <= 1000);

const Report = z.object({ valid: z.boolean(), diagnostic: z.string().max(16000), truncated: z.boolean(), exitCode: z.number().int().nonnegative().optional() }).strict();
const Reply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), report: Report }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(["CHECK_UNAVAILABLE", "CHECK_FAILED", "CHECK_TIMEOUT", "CHECK_ABORTED", "INVALID_PARAMS"]) }).strict(),
]);
export function canCheckSource(): boolean {
  return process.platform === "win32" && Boolean(process.env.PI_STUDIO_CHECK_HELPER && isAbsolute(process.env.PI_STUDIO_CHECK_HELPER));
}
let active = 0;
export function sourceCheckOptions(path: string, format: "module" | "commonjs") {
  if (!/\.(?:[mc]?[jt]s)$/i.test(path)) return null;
  return { language: /\.(?:[mc]?ts)$/i.test(path) ? "typescript" as const : "javascript" as const,
    format: /\.[mc][jt]s$/i.test(path) ? (/\.m[jt]s$/i.test(path) ? "module" as const : "commonjs" as const) : format };
}
/** Parse stdin in an OS sandbox. TypeScript is transformed then compiled, never evaluated or linked. */
export async function checkSource(source: string, options: NonNullable<ReturnType<typeof sourceCheckOptions>>, signal: AbortSignal): Promise<z.infer<typeof Report>> {
  return isolatedCheck({ source, ...options }, signal);
}
export async function testSources(files: { path: string; text: string }[], tests: string[], format: "module" | "commonjs", signal: AbortSignal) {
  const report = await isolatedCheck({ files, tests, format }, signal);
  if (report.exitCode === undefined) throw new RuntimeApplicationError("CHECK_FAILED", "Test runner did not report an exit code.");
  return { ...report, exitCode: report.exitCode };
}
/** Capture selected snapshots without granting additional paths or running code. */
async function captureSelectedSources(workspace: ReturnType<typeof createWorkspace>, conversationId: number,
  input: { grantId: string; files: string[] }, signal: AbortSignal, overlays: { path: string; text: string }[] = []) {
  const grant = workspace.authorized(conversationId, input.grantId, signal);
  const files: { path: string; text: string }[] = [];
  let bytes = 0;
  for (const path of input.files) {
    workspace.authorized(conversationId, input.grantId, signal);
    if (path.split("/").some(part => part.startsWith("."))) throw new RuntimeApplicationError("WORKSPACE_PATH_DENIED", "Hidden paths are unavailable.");
    if (!/\.(?:[mc]?[jt]s|json)$/.test(path) || path.toLowerCase() === "package.json") throw new RuntimeApplicationError("WORKSPACE_FILE_UNSUPPORTED", "Select JavaScript or TypeScript snapshots, not package configuration.");
    const overlay = overlays.find(item => item.path === path);
    const file = overlay ?? await workspace.read({ workspaceId: grant.workspaceId, path }, signal);
    bytes += Buffer.byteLength(file.text);
    if (bytes > 128 * 1024) throw new RuntimeApplicationError("WORKSPACE_FILE_TOO_LARGE", "Selected snapshots exceed 128 KiB.");
    files.push({ path, text: file.text });
  }
  workspace.authorized(conversationId, input.grantId, signal);
  return { files, grant };
}
/** Capture the existing bounded test selection; callers revalidate after capture or execution. */
export async function captureTestSources(workspace: ReturnType<typeof createWorkspace>, conversationId: number,
  input: z.infer<typeof testSelection> & { grantId: string }, signal: AbortSignal, overlays: { path: string; text: string }[] = []) {
  const { files, grant } = await captureSelectedSources(workspace, conversationId, input, signal, overlays);
  if (!input.tests.every(path => /\.test\.[mc]?[jt]s$/.test(path))) throw new RuntimeApplicationError("INVALID_PARAMS", "Select explicit .test JavaScript or TypeScript files.");
  workspace.authorized(conversationId, input.grantId, signal);
  return { files, grant };
}
/** Capture the fixed run selection without executing it; callers revalidate after capture. */
export async function captureRunSources(workspace: ReturnType<typeof createWorkspace>, conversationId: number,
  input: z.infer<typeof runSelection> & { grantId: string }, signal: AbortSignal) {
  const { files, grant } = await captureSelectedSources(workspace, conversationId, input, signal);
  workspace.authorized(conversationId, input.grantId, signal);
  return { files, grant };
}
/** Run immutable entry snapshots without any workspace access. */
export async function runSources(files: { path: string; text: string }[], selection: Pick<z.infer<typeof runSelection>, "entry" | "args" | "format">, signal: AbortSignal) {
  const report = await isolatedCheck({ files, entry: selection.entry, args: selection.args, format: selection.format }, signal);
  if (report.exitCode === undefined) throw new RuntimeApplicationError("CHECK_FAILED", "Script runner did not report an exit code.");
  return report;
}
/** Revalidate an approved capture, execute it once, then verify the source files did not change. */
export async function runCapturedWorkspaceScript(workspace: ReturnType<typeof createWorkspace>, conversationId: number,
  input: z.infer<typeof runSelection> & { grantId: string }, files: { path: string; text: string }[], signal: AbortSignal) {
  const grant = workspace.authorized(conversationId, input.grantId, signal);
  for (const file of files) {
    workspace.authorized(conversationId, input.grantId, signal);
    const before = await workspace.read({ workspaceId: grant.workspaceId, path: file.path }, signal);
    if (before.text !== file.text) throw new RuntimeApplicationError("WORKSPACE_FILE_CHANGED", "Snapshot source changed before script execution.");
  }
  workspace.authorized(conversationId, input.grantId, signal);
  const report = await runSources(files, input, signal);
  for (const file of files) {
    workspace.authorized(conversationId, input.grantId, signal);
    const after = await workspace.read({ workspaceId: grant.workspaceId, path: file.path }, signal);
    if (after.text !== file.text) throw new RuntimeApplicationError("WORKSPACE_FILE_CHANGED", "Snapshot source changed during script execution.");
  }
  workspace.authorized(conversationId, input.grantId, signal);
  return { entry: input.entry, args: input.args, format: input.format,
    files: files.map(file => ({ path: file.path, sha256: createHash("sha256").update(file.text).digest("hex") })), ...report, exitCode: report.exitCode };
}
/** Run one explicitly selected entry script on immutable snapshots; no host directory or dependencies. */
export async function runWorkspaceScript(workspace: ReturnType<typeof createWorkspace>, conversationId: number,
  input: z.infer<typeof runSelection> & { grantId: string }, signal: AbortSignal) {
  const { files } = await captureRunSources(workspace, conversationId, input, signal);
  return runCapturedWorkspaceScript(workspace, conversationId, input, files, signal);
}
/** Read and revalidate the same bounded snapshots for model tests and proposal review. */
export async function testWorkspace(workspace: ReturnType<typeof createWorkspace>, conversationId: number,
  input: z.infer<typeof testSelection> & { grantId: string }, signal: AbortSignal, overlays: { path: string; text: string }[] = []) {
  const { files, grant } = await captureTestSources(workspace, conversationId, input, signal, overlays);
  const report = await testSources(files, input.tests, input.format, signal);
  for (const file of files) {
    if (overlays.some(overlay => overlay.path === file.path)) continue; // The caller validates each proposal file and pending status.
    const after = await workspace.read({ workspaceId: grant.workspaceId, path: file.path }, signal);
    if (after.text !== file.text) throw new RuntimeApplicationError("WORKSPACE_FILE_CHANGED", "Snapshot source changed during testing.");
  }
  workspace.authorized(conversationId, input.grantId, signal);
  return { tests: input.tests, format: input.format,
    files: files.map(file => ({ path: file.path, sha256: createHash("sha256").update(file.text).digest("hex") })), ...report };
}
async function isolatedCheck(input: Record<string, unknown>, signal: AbortSignal): Promise<z.infer<typeof Report>> {
  signal.throwIfAborted();
  if (!canCheckSource()) throw new RuntimeApplicationError("CHECK_UNAVAILABLE", "Isolated syntax checking requires the Windows desktop.");
  if (active >= 2) throw new RuntimeApplicationError("CHECK_BUSY", "Syntax checker is busy.");
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["SystemRoot", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP"]) if (process.env[name]) env[name] = process.env[name];
  const child = spawn(process.env.PI_STUDIO_CHECK_HELPER!, ["--studio-check"], { env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  active++;
  return new Promise((resolve, reject) => {
    let output = "", bytes = 0;
    let failed: string | null = null;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (code: string) => {
      failed ??= code;
      child.stdin.end(); // EOF asks the supervisor to kill its Job and delete the profile.
      killTimer ??= setTimeout(() => child.kill(), 1000);
    };
    const abort = () => stop("CHECK_ABORTED");
    const timer = setTimeout(() => stop("CHECK_TIMEOUT"), 5000);
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", () => { failed ??= "CHECK_UNAVAILABLE"; });
    child.stdin.on("error", () => { /* A killed helper may close stdin before accepting the request. */ });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => {
      bytes += Buffer.byteLength(text);
      if (bytes > 128 * 1024) stop("CHECK_FAILED");
      else output += text;
    });
    child.once("close", (code) => {
      active--;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", abort);
      try {
        signal.throwIfAborted();
        if (failed || code !== 0) throw new RuntimeApplicationError(failed ?? "CHECK_FAILED", "Isolated syntax check failed.");
        let parsed: unknown;
        try { parsed = JSON.parse(output); } catch { throw new RuntimeApplicationError("CHECK_FAILED", "Invalid checker result."); }
        const result = Reply.safeParse(parsed);
        if (!result.success) throw new RuntimeApplicationError("CHECK_FAILED", "Invalid checker result.");
        if (!result.data.ok) throw new RuntimeApplicationError(result.data.code, "Isolated syntax check failed.");
        resolve(result.data.report);
      } catch (cause) { reject(cause); }
    });
    if (signal.aborted) abort();
    else child.stdin.write(JSON.stringify({ node: process.execPath, ...input }) + "\n");
  });
}
