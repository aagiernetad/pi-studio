import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, open, opendir, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { RuntimeApplicationError } from "../protocol/errors.js";
import type { RuntimeHandlerRegistry } from "./registry.js";

export const WORKSPACE_FILE_LIMIT = 64 * 1024;
export const workspaceFileSelection = z.array(z.string().min(1).max(240)).min(1).max(4)
  .refine(files => new Set(files.map(path => path.toLowerCase())).size === files.length);
const ENTRY_LIMIT = 200;
const textExtensions = new Set([".txt", ".md", ".json", ".ts", ".mts", ".cts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".html", ".rs", ".toml", ".yaml", ".yml", ".py", ".sql", ".csv", ".xml", ".svg", ".sh"]);
const textNames = new Set(["Dockerfile", "Makefile", "LICENSE", ".gitignore"]);
const previewable = (name: string) => textExtensions.has(extname(name).toLowerCase()) || textNames.has(name);
const Empty = z.object({}).strict();
const Selected = z.object({ workspaceId: z.uuid() }).strict();
const Location = Selected.extend({ path: z.string().max(1024).default("") });
const Open = z.object({ path: z.string().min(1).max(4096) }).strict();
type Workspace = { id: string; root: string; identity: BigIntStats };
type ChangeFile = {
  path: string; before: string; after: string; operation: "edit" | "create"; editCount?: number;
};
type Change = {
  id: string; grantId: string; files: ChangeFile[];
  status: "pending" | "applying" | "applied" | "rejected" | "failed";
  feedback?: string;
  test?: { files: string[]; tests: string[]; format: "module" | "commonjs" };
  decide: (approved: boolean) => void;
};
type ProposalFile = { operation: "edit"; path: string; baseSha256?: string; edits: { oldText: string; newText: string }[] }
  | { operation: "create"; path: string; content: string };
type RunApproval = {
  id: string; grantId: string; origin: "project" | "assistant"; profileName?: string; entry: string; args: string[]; format: "module" | "commonjs";
  files: { path: string; text: string; sha256: string }[];
  status: "pending" | "approved" | "rejected" | "expired";
  decide: (approved: boolean) => void;
};
function checkChangeContent(after: string) {
  if (Buffer.byteLength(after) > WORKSPACE_FILE_LIMIT || Buffer.from(after).toString("utf8") !== after || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(after)) fail("WORKSPACE_FILE_UNSUPPORTED");
}
function fail(code: string): never { throw new RuntimeApplicationError(code, "Workspace operation could not be completed."); }
/** Exact, simultaneous replacements over one immutable text version. */
export function applyWorkspaceEdits(before: string, replacements: { oldText: string; newText: string }[]) {
  const edits = replacements.map(edit => {
    const start = before.indexOf(edit.oldText);
    if (!edit.oldText || start < 0 || before.indexOf(edit.oldText, start + 1) >= 0) fail("WORKSPACE_EDIT_NOT_UNIQUE");
    if (edit.oldText === edit.newText) fail("WORKSPACE_EDIT_UNCHANGED");
    return { start, end: start + edit.oldText.length, text: edit.newText };
  }).sort((a, b) => a.start - b.start);
  for (let index = 1; index < edits.length; index++) if (edits[index]!.start < edits[index - 1]!.end) fail("WORKSPACE_EDIT_OVERLAP");
  let after = before;
  for (let index = edits.length - 1; index >= 0; index--) {
    const edit = edits[index]!;
    after = after.slice(0, edit.start) + edit.text + after.slice(edit.end);
  }
  if (after === before) fail("WORKSPACE_EDIT_UNCHANGED");
  return after;
}
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) fail("INVALID_PARAMS");
  return result.data;
}
function parts(path: string): string[] {
  if (!path) return [];
  const values = path.split("/");
  if (/[\\:\x00-\x1f]/.test(path) || values.some(value => !value || value === "." || value === ".." || value.toLowerCase() === ".git" || /[. ]$/.test(value))) fail("WORKSPACE_PATH_DENIED");
  return values;
}
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a: BigIntStats, b: BigIntStats) => same(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/** One process-local directory scope, shared by manual preview and explicitly authorized conversations. */
export function createWorkspace() {
  let selected: Workspace | null = null;
  let selection = 0;
  const grants = new Map<number, { id: string; workspaceId: string }>();
  const changes = new Map<number, Change>();
  const runApprovals = new Map<number, RunApproval>();
  function discardChanges() {
    for (const change of changes.values()) change.decide(false);
    changes.clear();
    for (const approval of runApprovals.values()) {
      if (approval.status === "pending") approval.status = "expired";
      approval.decide(false);
    }
    runApprovals.clear();
  }
  const publicWorkspace = () => selected ? { id: selected.id, name: basename(selected.root) || selected.root } : null;
  function current(id: string, signal: AbortSignal): Workspace {
    signal.throwIfAborted();
    if (!selected || selected.id !== id) fail("WORKSPACE_CHANGED");
    return selected;
  }
  async function checkRoot(workspace: Workspace, signal: AbortSignal) {
    current(workspace.id, signal);
    const info = await lstat(workspace.root, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory() || !same(info, workspace.identity)) fail("WORKSPACE_PATH_DENIED");
    current(workspace.id, signal);
  }
  async function resolve(workspace: Workspace, path: string, signal: AbortSignal) {
    const segments = parts(path);
    await checkRoot(workspace, signal);
    let target = workspace.root;
    let info = workspace.identity;
    for (const segment of segments) {
      target = join(target, segment);
      info = await lstat(target, { bigint: true });
      if (info.isSymbolicLink()) fail("WORKSPACE_PATH_DENIED");
      current(workspace.id, signal);
    }
    const canonical = await realpath(target);
    const distance = relative(workspace.root, canonical);
    if (isAbsolute(distance) || distance === ".." || distance.startsWith(".." + sep)) fail("WORKSPACE_PATH_DENIED");
    return { target, info };
  }

  function state(input: unknown = {}) {
    parse(Empty, input);
    return { workspace: publicWorkspace() };
  }
  // Called by the trusted Rust folder picker, never by a renderer-supplied absolute path.
  async function choose(input: unknown, signal: AbortSignal) {
    const { path } = parse(Open, input);
    const revision = ++selection;
    if (!isAbsolute(path)) fail("INVALID_PARAMS");
    const root = await realpath(path);
    const identity = await stat(root, { bigint: true });
    if (!identity.isDirectory()) fail("WORKSPACE_NOT_DIRECTORY");
    signal.throwIfAborted();
    if (revision !== selection) fail("WORKSPACE_CHANGED");
    selected = { id: randomUUID(), root, identity };
    grants.clear();
    discardChanges();
    return { workspace: publicWorkspace() };
  }
  function close(input: unknown, signal: AbortSignal) {
    const { workspaceId } = parse(Selected, input);
    current(workspaceId, signal);
    selected = null;
    grants.clear();
    discardChanges();
    selection++;
    return { closed: true };
  }
  async function list(input: unknown, signal: AbortSignal) {
    const { workspaceId, path } = parse(Location, input);
    const workspace = current(workspaceId, signal);
    const { target, info } = await resolve(workspace, path, signal);
    if (!info.isDirectory()) fail("WORKSPACE_NOT_DIRECTORY");
    const items: { name: string; path: string; kind: "directory" | "file" | "blocked"; previewable: boolean }[] = [];
    let truncated = false;
    let bytes = 0;
    const directory = await opendir(target);
    for await (const entry of directory) {
      current(workspaceId, signal);
      const childPath = path ? path + "/" + entry.name : entry.name;
      const blocked = entry.isSymbolicLink() || entry.name.toLowerCase() === ".git" || childPath.length > 1024;
      const item = { name: entry.name, path: childPath, kind: blocked ? "blocked" as const : entry.isDirectory() ? "directory" as const : entry.isFile() ? "file" as const : "blocked" as const,
        previewable: !blocked && entry.isFile() && previewable(entry.name) };
      bytes += Buffer.byteLength(JSON.stringify(item), "utf8");
      if (items.length === ENTRY_LIMIT || bytes > 128 * 1024) { truncated = true; break; }
      items.push(item);
    }
    await resolve(workspace, path, signal);
    items.sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name, "zh-CN"));
    return { workspaceId, path, items, truncated };
  }
  async function readVerified(input: unknown, signal: AbortSignal) {
    const { workspaceId, path } = parse(Location, input);
    const workspace = current(workspaceId, signal);
    if (!path || !previewable(basename(path))) fail("WORKSPACE_FILE_UNSUPPORTED");
    const { target, info } = await resolve(workspace, path, signal);
    if (!info.isFile()) fail("WORKSPACE_FILE_UNSUPPORTED");
    if (info.size > BigInt(WORKSPACE_FILE_LIMIT)) fail("WORKSPACE_FILE_TOO_LARGE");
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      const checked = await resolve(workspace, path, signal);
      if (!opened.isFile() || !same(opened, info) || !same(opened, checked.info)) fail("WORKSPACE_PATH_DENIED");
      const buffer = Buffer.alloc(WORKSPACE_FILE_LIMIT + 1);
      let length = 0;
      while (length < buffer.length) {
        current(workspaceId, signal);
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > WORKSPACE_FILE_LIMIT) fail("WORKSPACE_FILE_TOO_LARGE");
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length)); }
      catch { fail("WORKSPACE_FILE_UNSUPPORTED"); }
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) fail("WORKSPACE_FILE_UNSUPPORTED");
      const final = await resolve(workspace, path, signal);
      const after = await handle.stat({ bigint: true });
      if (!unchanged(opened, final.info) || !unchanged(opened, after)) fail("WORKSPACE_FILE_CHANGED");
      return { workspaceId, path, name: basename(path), bytes: length, text, identity: opened };
    } finally { await handle.close(); }
  }
  async function read(input: unknown, signal: AbortSignal) {
    const file = await readVerified(input, signal);
    return { workspaceId: file.workspaceId, path: file.path, name: file.name, bytes: file.bytes, text: file.text };
  }
  async function digest(input: unknown, signal: AbortSignal, maxBytes = 2 * 1024 * 1024) {
    const { workspaceId, path } = parse(Location, input);
    const workspace = current(workspaceId, signal);
    if (!path) fail("WORKSPACE_FILE_UNSUPPORTED");
    const { target, info } = await resolve(workspace, path, signal);
    if (!info.isFile()) fail("WORKSPACE_FILE_UNSUPPORTED");
    if (info.size > BigInt(maxBytes)) fail("WORKSPACE_FILE_TOO_LARGE");
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      const checked = await resolve(workspace, path, signal);
      if (!opened.isFile() || !same(opened, info) || !same(opened, checked.info)) fail("WORKSPACE_PATH_DENIED");
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(64 * 1024);
      let bytes = 0, newlines = 0, last = -1;
      while (true) {
        current(workspaceId, signal);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        bytes += bytesRead;
        if (bytes > maxBytes) fail("WORKSPACE_FILE_TOO_LARGE");
        hash.update(buffer.subarray(0, bytesRead));
        for (let index = 0; index < bytesRead; index++) if (buffer[index] === 10) newlines++;
        last = buffer[bytesRead - 1]!;
      }
      const final = await resolve(workspace, path, signal);
      const after = await handle.stat({ bigint: true });
      if (!unchanged(opened, final.info) || !unchanged(opened, after)) fail("WORKSPACE_FILE_CHANGED");
      return { workspaceId, path, name: basename(path), bytes, sha256: hash.digest("hex"), lines: bytes === 0 ? 0 : newlines + (last === 10 ? 0 : 1) };
    } finally { await handle.close(); }
  }
  function authorization(conversationId: number) {
    const grant = grants.get(conversationId);
    return grant && selected?.id === grant.workspaceId ? { ...grant, name: publicWorkspace()!.name } : null;
  }
  function authorized(conversationId: number, grantId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const grant = authorization(conversationId);
    if (!grant || grant.id !== grantId) fail("WORKSPACE_NOT_AUTHORIZED");
    return grant;
  }
  function changeState(conversationId: number) {
    const change = changes.get(conversationId);
    if (!change) return null;
    const first = change.files[0]!;
    return { id: change.id, path: first.path, status: change.status, operation: first.operation,
      ...(change.files.length > 1 ? { fileCount: change.files.length, files: change.files.map(file => ({ path: file.path, operation: file.operation,
        ...(file.editCount !== undefined ? { editCount: file.editCount } : {}) })) } : {}),
      ...(change.feedback !== undefined ? { feedback: change.feedback } : {}),
      ...(change.files.length === 1 && first.editCount !== undefined ? { editCount: first.editCount } : {}) };
  }
  function runApprovalState(conversationId: number) {
    const approval = runApprovals.get(conversationId);
    if (!approval) return null;
    return { id: approval.id, status: approval.status, origin: approval.origin, ...(approval.profileName ? { profileName: approval.profileName } : {}),
      entry: approval.entry, args: [...approval.args], format: approval.format,
      files: approval.files.map(file => ({ path: file.path, sha256: file.sha256 })) };
  }
  async function requestRunApproval(conversationId: number, input: { grantId: string; origin: "project" | "assistant"; profileName?: string; entry: string; args: string[];
    format: "module" | "commonjs"; files: { path: string; text: string }[] }, signal: AbortSignal) {
    const grant = authorized(conversationId, input.grantId, signal);
    const activeChange = changes.get(conversationId);
    if (activeChange && (activeChange.status === "pending" || activeChange.status === "applying")) fail("WORKSPACE_COMMAND_BUSY");
    if (runApprovals.get(conversationId)?.status === "pending") fail("WORKSPACE_COMMAND_BUSY");
    if (!input.files.length) fail("INVALID_PARAMS");
    let decide: (approved: boolean) => void = () => {};
    const decision = new Promise<boolean>(resolve => { decide = resolve; });
    const approval: RunApproval = { id: randomUUID(), grantId: grant.id, origin: input.origin, ...(input.profileName ? { profileName: input.profileName } : {}),
      entry: input.entry, args: [...input.args], format: input.format,
      files: input.files.map(file => ({ path: file.path, text: file.text, sha256: createHash("sha256").update(file.text).digest("hex") })),
      status: "pending", decide };
    runApprovals.set(conversationId, approval);
    const abort = () => { if (approval.status === "pending") approval.status = "expired"; decide(false); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const approved = await decision;
      signal.throwIfAborted();
      authorized(conversationId, input.grantId, signal);
      if (runApprovals.get(conversationId) !== approval || approval.status === "expired") fail("WORKSPACE_COMMAND_EXPIRED");
      if (!approved) {
        if (approval.status === "pending") approval.status = "rejected";
        return { approved: false, commandId: approval.id };
      }
      if (approval.status !== "approved") fail("WORKSPACE_COMMAND_DECIDED");
      return { approved: true, commandId: approval.id };
    } finally {
      signal.removeEventListener("abort", abort);
      if (approval.status === "pending") approval.status = "rejected";
    }
  }
  async function creationTarget(workspace: Workspace, path: string, signal: AbortSignal) {
    const segments = parts(path);
    if (!segments.length || segments.some(part => /[<>"|?*]/.test(part) || /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(part))) fail("WORKSPACE_PATH_DENIED");
    if (!previewable(segments.at(-1)!)) fail("WORKSPACE_FILE_UNSUPPORTED");
    const parent = await resolve(workspace, segments.slice(0, -1).join("/"), signal);
    if (!parent.info.isDirectory()) fail("WORKSPACE_NOT_DIRECTORY");
    const target = join(parent.target, segments.at(-1)!);
    try { await lstat(target); }
    catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return { target, info: parent.info };
      throw cause;
    }
    fail("WORKSPACE_FILE_EXISTS");
  }
  async function prepareFile(workspace: Workspace, grant: { workspaceId: string }, item: ProposalFile, signal: AbortSignal) {
    if (item.path.split("/").some(part => part.startsWith("."))) fail("WORKSPACE_PATH_DENIED");
    if (item.operation === "create") {
      const original = await creationTarget(workspace, item.path, signal);
      checkChangeContent(item.content);
      return { file: { path: item.path, before: "", after: item.content, operation: "create" as const }, original };
    }
    const file = await readVerified({ workspaceId: grant.workspaceId, path: item.path }, signal);
    if (item.baseSha256 && createHash("sha256").update(file.text).digest("hex") !== item.baseSha256) fail("WORKSPACE_FILE_CHANGED");
    const after = applyWorkspaceEdits(file.text, item.edits);
    const original = await resolve(workspace, item.path, signal);
    if (!unchanged(file.identity, original.info)) fail("WORKSPACE_FILE_CHANGED");
    if (original.info.nlink !== 1n) fail("WORKSPACE_PATH_DENIED");
    checkChangeContent(after);
    return { file: { path: item.path, before: file.text, after, operation: "edit" as const,
      ...(item.edits.length > 1 ? { editCount: item.edits.length } : {}) }, original };
  }
  async function openChange(conversationId: number, grant: { id: string; workspaceId: string }, prepared: { file: ChangeFile; original: { target: string; info: BigIntStats } }[],
    test: Change["test"], single: boolean, signal: AbortSignal) {
    authorized(conversationId, grant.id, signal);
    let decide = (_approved: boolean) => {};
    const decision = new Promise<boolean>(resolve => { decide = resolve; });
    const change: Change = { id: randomUUID(), grantId: grant.id, files: prepared.map(entry => entry.file), status: "pending", decide,
      ...(test ? { test: structuredClone(test) } : {}) };
    changes.set(conversationId, change);
    const summary = () => {
      if (single) {
        const file = change.files[0]!;
        return { changeId: change.id, path: file.path, operation: file.operation, status: change.status,
          ...(change.feedback !== undefined ? { feedback: change.feedback } : {}),
          ...(file.editCount !== undefined ? { editCount: file.editCount } : {}) };
      }
      return { changeId: change.id, status: change.status,
        files: change.files.map(file => ({ path: file.path, operation: file.operation, ...(file.editCount !== undefined ? { editCount: file.editCount } : {}) })),
        ...(change.feedback !== undefined ? { feedback: change.feedback } : {}) };
    };
    const abort = () => decide(false);
    signal.addEventListener("abort", abort, { once: true });
    const staged: { entry: typeof prepared[number]; checked: { target: string; info: BigIntStats }; finalTarget?: string; temporary?: string; backup?: string; created: boolean }[] = [];
    try {
      if (!await decision) {
        signal.throwIfAborted();
        authorized(conversationId, grant.id, signal);
        change.status = "rejected";
        return summary();
      }
      change.status = "applying";
      authorized(conversationId, grant.id, signal);
      const workspace = current(grant.workspaceId, signal);
      // Preflight every file before staging or publishing any content.
      for (const entry of prepared) {
        const file = entry.file;
        const checked = file.operation === "create" ? await creationTarget(workspace, file.path, signal) : await resolve(workspace, file.path, signal);
        if (file.operation === "create") {
          if (!same(entry.original.info, checked.info)) fail("WORKSPACE_FILE_CHANGED");
        } else {
          const latest = await readVerified({ workspaceId: grant.workspaceId, path: file.path }, signal);
          if (latest.text !== file.before || !unchanged(entry.original.info, checked.info) || !unchanged(latest.identity, checked.info) || checked.info.nlink !== 1n) fail("WORKSPACE_FILE_CHANGED");
        }
        staged.push({ entry, checked, created: false });
      }
      for (const target of staged) {
        const temporaryPath = join(dirname(target.checked.target), ".pi-studio-" + randomUUID() + ".tmp");
        const handle = await open(temporaryPath, "wx", 0o600);
        target.temporary = temporaryPath;
        try { await handle.writeFile(target.entry.file.after, "utf8"); if (target.entry.file.operation !== "create") await handle.chmod(Number(target.checked.info.mode & 0o777n)); await handle.sync(); }
        finally { await handle.close(); }
      }
      for (const target of staged) {
        const final = target.entry.file.operation === "create" ? await creationTarget(workspace, target.entry.file.path, signal) : await resolve(workspace, target.entry.file.path, signal);
        if (target.entry.file.operation === "create" ? !same(target.checked.info, final.info) : !unchanged(target.checked.info, final.info) || final.info.nlink !== 1n) fail("WORKSPACE_FILE_CHANGED");
        target.finalTarget = final.target;
      }
      authorized(conversationId, grant.id, signal);
      try {
        for (const target of staged) {
          const file = target.entry.file;
          if (file.operation === "create") {
            // Hard-link publication refuses an occupied target atomically.
            try { await link(target.temporary!, target.finalTarget!); }
            catch (cause) { if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") fail("WORKSPACE_FILE_EXISTS"); throw cause; }
            target.created = true;
          } else {
            const backupPath = join(dirname(target.finalTarget!), ".pi-studio-" + randomUUID() + ".bak");
            await link(target.finalTarget!, backupPath);
            target.backup = backupPath;
            const backupInfo = await lstat(backupPath, { bigint: true });
            if (!same(backupInfo, target.checked.info)) { await unlink(backupPath).catch(() => {}); target.backup = undefined; fail("WORKSPACE_FILE_CHANGED"); }
            await rename(target.temporary!, target.finalTarget!);
            target.temporary = undefined;
          }
        }
      } catch (cause) {
        const rollbackErrors: unknown[] = [];
        for (let index = staged.length - 1; index >= 0; index--) {
          const target = staged[index]!;
          try {
            if (target.created) { await unlink(target.finalTarget!); target.created = false; }
            if (target.backup) {
              try { await rename(target.backup, target.finalTarget!); }
              catch { await unlink(target.finalTarget!); await rename(target.backup, target.finalTarget!); }
              target.backup = undefined;
            }
          } catch (rollbackCause) { rollbackErrors.push(rollbackCause); }
        }
        if (rollbackErrors.length) throw new RuntimeApplicationError("WORKSPACE_ROLLBACK_FAILED", "Linked proposal write failed and rollback was incomplete.");
        throw cause;
      }
      for (const target of staged) if (target.backup) { await unlink(target.backup).catch(() => {}); target.backup = undefined; }
      change.status = "applied";
      return summary();
    } catch (cause) { change.status = "failed"; throw cause; }
    finally {
      signal.removeEventListener("abort", abort);
      for (const target of staged) if (target.temporary) await unlink(target.temporary).catch(() => {});
    }
  }
  async function propose(conversationId: number, input: { grantId: string; path: string; test?: Change["test"]; baseSha256?: string } & ({ edits: { oldText: string; newText: string }[] } | { content: string }), signal: AbortSignal) {
    const grant = authorized(conversationId, input.grantId, signal);
    const previous = changes.get(conversationId);
    if (previous && (previous.status === "pending" || previous.status === "applying")) fail("WORKSPACE_CHANGE_BUSY");
    const workspace = current(grant.workspaceId, signal);
    const item: ProposalFile = "content" in input ? { operation: "create", path: input.path, content: input.content }
      : { operation: "edit", path: input.path, edits: input.edits, ...(input.baseSha256 ? { baseSha256: input.baseSha256 } : {}) };
    const prepared = [await prepareFile(workspace, grant, item, signal)];
    return openChange(conversationId, grant, prepared, input.test, true, signal);
  }
  async function proposeBatch(conversationId: number, input: { grantId: string; files: ProposalFile[]; test?: Change["test"] }, signal: AbortSignal) {
    const grant = authorized(conversationId, input.grantId, signal);
    if (!input.files.length || input.files.length > 4 || new Set(input.files.map(file => file.path.toLowerCase())).size !== input.files.length) fail("INVALID_PARAMS");
    const previous = changes.get(conversationId);
    if (previous && (previous.status === "pending" || previous.status === "applying")) fail("WORKSPACE_CHANGE_BUSY");
    const workspace = current(grant.workspaceId, signal);
    const prepared = [];
    for (const item of input.files) prepared.push(await prepareFile(workspace, grant, item, signal));
    return openChange(conversationId, grant, prepared, input.test, false, signal);
  }
  return {
    state, choose, close, list, read, digest, authorization, authorized, propose, proposeBatch, changeState, requestRunApproval,
    runApprovalState,
    profileKey() {
      if (!selected) return null;
      const normalized = process.platform === "win32" ? selected.root.toLowerCase() : selected.root;
      return createHash("sha256").update(normalized).digest("hex");
    },
    runPreview(conversationId: number, commandId: string, signal: AbortSignal) {
      const approval = runApprovals.get(conversationId);
      if (!approval || approval.id !== commandId) fail("WORKSPACE_COMMAND_NOT_FOUND");
      authorized(conversationId, approval.grantId, signal);
      return { ...runApprovalState(conversationId)!, files: approval.files.map(file => ({ ...file })) };
    },
    decideRunApproval(conversationId: number, commandId: string, approved: boolean, signal: AbortSignal) {
      const approval = runApprovals.get(conversationId);
      if (!approval || approval.id !== commandId) fail("WORKSPACE_COMMAND_NOT_FOUND");
      authorized(conversationId, approval.grantId, signal);
      if (approval.status === "pending") {
        approval.status = approved ? "approved" : "rejected";
        approval.decide(approved);
      } else if ((approved && approval.status !== "approved") || (!approved && approval.status !== "rejected")) fail("WORKSPACE_COMMAND_DECIDED");
      return { approval: runApprovalState(conversationId) };
    },
    changePreview(conversationId: number, changeId: string, signal: AbortSignal) {
      const change = changes.get(conversationId);
      if (!change || change.id !== changeId) fail("WORKSPACE_CHANGE_NOT_FOUND");
      authorized(conversationId, change.grantId, signal);
      if (change.files.length === 1) {
        const file = change.files[0]!;
        return { id: change.id, path: file.path, status: change.status, operation: file.operation,
          ...(file.editCount !== undefined ? { editCount: file.editCount } : {}),
          ...(change.feedback !== undefined ? { feedback: change.feedback } : {}),
          before: file.before, after: file.after, ...(change.test ? { test: structuredClone(change.test) } : {}) };
      }
      return { id: change.id, path: change.files[0]!.path, status: change.status, operation: change.files[0]!.operation,
        fileCount: change.files.length, files: change.files.map(file => ({ ...file })),
        ...(change.feedback !== undefined ? { feedback: change.feedback } : {}), ...(change.test ? { test: structuredClone(change.test) } : {}) };
    },
    async validateChange(conversationId: number, changeId: string, signal: AbortSignal) {
      const change = changes.get(conversationId);
      if (!change || change.id !== changeId) fail("WORKSPACE_CHANGE_NOT_FOUND");
      const grant = authorized(conversationId, change.grantId, signal);
      const pending = () => { if (change.status !== "pending") fail("WORKSPACE_CHANGE_DECIDED"); };
      pending();
      for (const file of change.files) {
        if (file.operation === "create") await creationTarget(current(grant.workspaceId, signal), file.path, signal);
        else {
          const latest = await readVerified({ workspaceId: grant.workspaceId, path: file.path }, signal);
          if (latest.text !== file.before) fail("WORKSPACE_FILE_CHANGED");
        }
      }
      authorized(conversationId, change.grantId, signal);
      pending();
      return { grantId: change.grantId };
    },
    decideChange(conversationId: number, changeId: string, approved: boolean, signal: AbortSignal, feedback?: string) {
      const change = changes.get(conversationId);
      if (!change || change.id !== changeId) fail("WORKSPACE_CHANGE_NOT_FOUND");
      authorized(conversationId, change.grantId, signal);
      if (change.status === "pending") {
        change.feedback = feedback;
        change.status = approved ? "applying" : "rejected";
        change.decide(approved);
      } else if ((approved && change.status === "rejected") || (!approved && (change.status !== "rejected" || change.feedback !== feedback))) fail("WORKSPACE_CHANGE_DECIDED");
      return { change: changeState(conversationId) };
    },
    authorize(conversationId: number, workspaceId: string, signal: AbortSignal) {
      current(workspaceId, signal);
      if (grants.get(conversationId)?.workspaceId !== workspaceId) grants.set(conversationId, { id: randomUUID(), workspaceId });
      return authorization(conversationId);
    },
    revoke(conversationId: number, grantId: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const current = grants.get(conversationId);
      if (current && current.id !== grantId) fail("WORKSPACE_NOT_AUTHORIZED");
      grants.delete(conversationId);
      changes.get(conversationId)?.decide(false);
      changes.delete(conversationId);
      const approval = runApprovals.get(conversationId);
      if (approval) {
        if (approval.status === "pending") approval.status = "expired";
        approval.decide(false);
        runApprovals.delete(conversationId);
      }
      return { revoked: true };
    },
  };
}

export function registerWorkspaceHandlers(registry: RuntimeHandlerRegistry, workspace = createWorkspace()): void {
  registry.register("workspace.state", request => workspace.state(request.params));
  registry.register("workspace.open", async (request, context) => {
    const result = await workspace.choose(request.params, context.signal);
    context.emit("workspace.changed", { workspaceId: result.workspace?.id ?? null });
    return result;
  });
  registry.register("workspace.close", (request, context) => {
    const result = workspace.close(request.params, context.signal);
    context.emit("workspace.changed", { workspaceId: null });
    return result;
  });
  registry.register("workspace.list", (request, context) => workspace.list(request.params, context.signal));
  registry.register("workspace.read", (request, context) => workspace.read(request.params, context.signal));
}

/** Capture bounded evidence without giving its recipient a directory grant. */
export async function captureWorkspaceFiles(workspace: ReturnType<typeof createWorkspace>, conversationId: number, grantId: string, paths: string[], signal: AbortSignal, maxBytes = 16 * 1024) {
  const grant = workspace.authorized(conversationId, grantId, signal);
  const files: { path: string; sha256: string; text: string }[] = [];
  let bytes = 0;
  for (const path of paths) {
    workspace.authorized(conversationId, grantId, signal);
    if (path.split("/").some(part => part.startsWith("."))) fail("WORKSPACE_PATH_DENIED");
    const file = await workspace.read({ workspaceId: grant.workspaceId, path }, signal);
    bytes += file.bytes;
    if (bytes > maxBytes) fail("WORKSPACE_CONTEXT_TOO_LARGE");
    files.push({ path, sha256: createHash("sha256").update(file.text).digest("hex"), text: file.text });
  }
  for (const file of files) {
    workspace.authorized(conversationId, grantId, signal);
    const current = await workspace.read({ workspaceId: grant.workspaceId, path: file.path }, signal);
    if (current.text !== file.text) fail("WORKSPACE_FILE_CHANGED");
  }
  workspace.authorized(conversationId, grantId, signal);
  return files;
}
