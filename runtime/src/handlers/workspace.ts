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
type Change = {
  id: string; grantId: string; path: string; before: string; after: string; operation: "edit" | "create";
  status: "pending" | "applying" | "applied" | "rejected" | "failed";
  feedback?: string;
  editCount?: number;
  test?: { files: string[]; tests: string[]; format: "module" | "commonjs" };
  decide: (approved: boolean) => void;
};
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
  function discardChanges() {
    for (const change of changes.values()) change.decide(false);
    changes.clear();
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
    return change ? { id: change.id, path: change.path, status: change.status, operation: change.operation,
      ...(change.feedback !== undefined ? { feedback: change.feedback } : {}),
      ...(change.editCount !== undefined ? { editCount: change.editCount } : {}) } : null;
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
  async function propose(conversationId: number, input: { grantId: string; path: string; test?: Change["test"]; baseSha256?: string } & ({ edits: { oldText: string; newText: string }[] } | { content: string }), signal: AbortSignal) {
    const grant = authorized(conversationId, input.grantId, signal);
    if (input.path.split("/").some(part => part.startsWith("."))) fail("WORKSPACE_PATH_DENIED");
    const previous = changes.get(conversationId);
    if (previous && (previous.status === "pending" || previous.status === "applying")) fail("WORKSPACE_CHANGE_BUSY");
    const workspace = current(grant.workspaceId, signal);
    const creating = "content" in input;
    const count = creating ? 1 : input.edits.length;
    const editCount = count > 1 ? { editCount: count } : {};
    let before = "", after: string, original: { target: string; info: BigIntStats };
    if (creating) {
      original = await creationTarget(workspace, input.path, signal);
      after = input.content;
    } else {
      const file = await readVerified({ workspaceId: grant.workspaceId, path: input.path }, signal);
      before = file.text;
      if (input.baseSha256 && createHash("sha256").update(before).digest("hex") !== input.baseSha256) fail("WORKSPACE_FILE_CHANGED");
      after = applyWorkspaceEdits(before, input.edits);
      original = await resolve(workspace, input.path, signal);
      if (!unchanged(file.identity, original.info)) fail("WORKSPACE_FILE_CHANGED");
      if (original.info.nlink !== 1n) fail("WORKSPACE_PATH_DENIED");
    }
    if (Buffer.byteLength(after) > WORKSPACE_FILE_LIMIT || Buffer.from(after).toString("utf8") !== after || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(after)) fail("WORKSPACE_FILE_UNSUPPORTED");
    authorized(conversationId, grant.id, signal);
    let decide = (_approved: boolean) => {};
    const decision = new Promise<boolean>(resolve => { decide = resolve; });
    const change: Change = { id: randomUUID(), grantId: grant.id, path: input.path, before, after, operation: creating ? "create" : "edit", status: "pending", decide, ...editCount,
      ...(input.test ? { test: structuredClone(input.test) } : {}) };
    changes.set(conversationId, change);
    const abort = () => decide(false);
    signal.addEventListener("abort", abort, { once: true });
    let temporary: string | undefined;
    try {
      if (!await decision) {
        signal.throwIfAborted();
        authorized(conversationId, grant.id, signal);
        change.status = "rejected";
        return { changeId: change.id, path: input.path, operation: change.operation, status: change.status,
          ...(change.feedback !== undefined ? { feedback: change.feedback } : {}), ...editCount };
      }
      change.status = "applying";
      authorized(conversationId, grant.id, signal);
      const checked = creating ? await creationTarget(workspace, input.path, signal) : await resolve(workspace, input.path, signal);
      if (creating) {
        if (!same(original.info, checked.info)) fail("WORKSPACE_FILE_CHANGED");
      } else {
        const latest = await readVerified({ workspaceId: grant.workspaceId, path: input.path }, signal);
        if (latest.text !== change.before || !unchanged(original.info, checked.info) || !unchanged(latest.identity, checked.info) || checked.info.nlink !== 1n) fail("WORKSPACE_FILE_CHANGED");
      }
      const temporaryPath = join(dirname(checked.target), ".pi-studio-" + randomUUID() + ".tmp");
      const handle = await open(temporaryPath, "wx", 0o600);
      temporary = temporaryPath;
      try { await handle.writeFile(change.after, "utf8"); if (!creating) await handle.chmod(Number(checked.info.mode & 0o777n)); await handle.sync(); }
      finally { await handle.close(); }
      const final = creating ? await creationTarget(workspace, input.path, signal) : await resolve(workspace, input.path, signal);
      if (creating ? !same(checked.info, final.info) : !unchanged(checked.info, final.info) || final.info.nlink !== 1n) fail("WORKSPACE_FILE_CHANGED");
      authorized(conversationId, grant.id, signal);
      // Hard-link publication refuses an occupied target atomically; rename is only for approved replacements.
      if (creating) {
        try { await link(temporary, final.target); }
        catch (cause) { if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") fail("WORKSPACE_FILE_EXISTS"); throw cause; }
      } else { await rename(temporary, final.target); temporary = undefined; }
      change.status = "applied";
      return { changeId: change.id, path: input.path, operation: change.operation, status: change.status, ...editCount };
    } catch (cause) { change.status = "failed"; throw cause; }
    finally {
      signal.removeEventListener("abort", abort);
      if (temporary) await unlink(temporary).catch(() => {});
    }
  }
  return {
    state, choose, close, list, read, authorization, authorized, propose, changeState,
    changePreview(conversationId: number, changeId: string, signal: AbortSignal) {
      const change = changes.get(conversationId);
      if (!change || change.id !== changeId) fail("WORKSPACE_CHANGE_NOT_FOUND");
      authorized(conversationId, change.grantId, signal);
      return { ...changeState(conversationId)!, before: change.before, after: change.after, ...(change.test ? { test: structuredClone(change.test) } : {}) };
    },
    async validateChange(conversationId: number, changeId: string, signal: AbortSignal) {
      const change = changes.get(conversationId);
      if (!change || change.id !== changeId) fail("WORKSPACE_CHANGE_NOT_FOUND");
      const grant = authorized(conversationId, change.grantId, signal);
      const pending = () => { if (change.status !== "pending") fail("WORKSPACE_CHANGE_DECIDED"); };
      pending();
      if (change.operation === "create") await creationTarget(current(grant.workspaceId, signal), change.path, signal);
      else {
        const file = await readVerified({ workspaceId: grant.workspaceId, path: change.path }, signal);
        if (file.text !== change.before) fail("WORKSPACE_FILE_CHANGED");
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
