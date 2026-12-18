import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type Tx } from "@earendil-works/pi-durable";
import { z } from "zod";
import { RuntimeApplicationError } from "../protocol/errors.js";
import { runSelection } from "./source-check.js";

const ProfileName = z.string().trim().min(1).max(40).regex(/^[^\x00-\x1f\x7f]+$/);
export const scriptProfileSnapshot = z.object({
  id: z.uuid(), name: ProfileName, workspaceKey: z.string().regex(/^[a-f0-9]{64}$/),
  files: runSelection.shape.files, entry: runSelection.shape.entry,
  args: runSelection.shape.args, format: runSelection.shape.format,
}).strict().superRefine((profile, context) => {
  const result = runSelection.safeParse({ files: profile.files, entry: profile.entry, args: profile.args, format: profile.format });
  if (!result.success) context.addIssue({ code: "custom", message: "Invalid fixed script profile selection." });
});
export type ScriptProfileSnapshot = z.infer<typeof scriptProfileSnapshot>;
type ProfileDocument = { items: Record<string, ScriptProfileSnapshot> };
const Profiles = defineDoc<ProfileDocument>({
  kind: "studio.script-profiles", version: 1, scope: "session",
  initial: () => ({ items: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});
function parsed(value: unknown): ScriptProfileSnapshot | undefined {
  const result = scriptProfileSnapshot.safeParse(value);
  return result.success ? result.data : undefined;
}
export async function readScriptProfiles(tx: Tx, workspaceKey: string): Promise<ScriptProfileSnapshot[]> {
  const document = await tx.doc(Profiles);
  return Object.values(document.items).map(parsed).filter((profile): profile is ScriptProfileSnapshot =>
    Boolean(profile && profile.workspaceKey === workspaceKey)).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}
export async function readScriptProfile(tx: Tx, workspaceKey: string, id: string): Promise<ScriptProfileSnapshot | undefined> {
  const document = await tx.doc(Profiles);
  const profile = parsed(document.items[id]);
  return profile?.workspaceKey === workspaceKey ? profile : undefined;
}
export async function saveScriptProfile(harness: Harness, workspaceKey: string, name: string,
  selection: { files: string[]; entry: string; args?: string[]; format?: "module" | "commonjs" }, signal: AbortSignal,
  replace = false): Promise<{ profile: ScriptProfileSnapshot; replacedProfileId?: string }> {
  const profileName = ProfileName.parse(name);
  const run = runSelection.parse(selection);
  return harness.commit(async tx => {
    signal.throwIfAborted();
    const document = await tx.doc(Profiles);
    const existing = await readScriptProfiles(tx, workspaceKey);
    const replaced = existing.find(profile => profile.name.toLocaleLowerCase() === profileName.toLocaleLowerCase());
    if (replaced && !replace) {
      throw new RuntimeApplicationError("WORKSPACE_PROFILE_EXISTS", "A fixed script profile with this name already exists.");
    }
    if (!replaced && existing.length >= 8) throw new RuntimeApplicationError("WORKSPACE_PROFILE_LIMIT", "This directory already has eight fixed script profiles.");
    if (replaced) delete document.items[replaced.id];
    const profile: ScriptProfileSnapshot = { id: randomUUID(), name: profileName, workspaceKey,
      files: run.files, entry: run.entry, args: run.args, format: run.format };
    document.items[profile.id] = profile;
    return { profile, ...(replaced ? { replacedProfileId: replaced.id } : {}) };
  }, BACKGROUND_CONTEXT);
}
export async function renameScriptProfile(harness: Harness, workspaceKey: string, id: string, name: string, signal: AbortSignal): Promise<ScriptProfileSnapshot> {
  const profileName = ProfileName.parse(name);
  return harness.commit(async tx => {
    signal.throwIfAborted();
    const document = await tx.doc(Profiles);
    const profile = parsed(document.items[id]);
    if (!profile || profile.workspaceKey !== workspaceKey) {
      throw new RuntimeApplicationError("WORKSPACE_PROFILE_NOT_FOUND", "Fixed script profile is unavailable for this directory.");
    }
    const existing = await readScriptProfiles(tx, workspaceKey);
    if (existing.some(item => item.id !== id && item.name.toLocaleLowerCase() === profileName.toLocaleLowerCase())) {
      throw new RuntimeApplicationError("WORKSPACE_PROFILE_EXISTS", "A fixed script profile with this name already exists.");
    }
    const renamed: ScriptProfileSnapshot = { ...profile, name: profileName };
    document.items[id] = renamed;
    return renamed;
  }, BACKGROUND_CONTEXT);
}

export async function duplicateScriptProfile(harness: Harness, workspaceKey: string, id: string, name: string, signal: AbortSignal): Promise<ScriptProfileSnapshot> {
  const profileName = ProfileName.parse(name);
  return harness.commit(async tx => {
    signal.throwIfAborted();
    const document = await tx.doc(Profiles);
    const source = parsed(document.items[id]);
    if (!source || source.workspaceKey !== workspaceKey) {
      throw new RuntimeApplicationError("WORKSPACE_PROFILE_NOT_FOUND", "Fixed script profile is unavailable for this directory.");
    }
    const existing = await readScriptProfiles(tx, workspaceKey);
    if (existing.some(profile => profile.name.toLocaleLowerCase() === profileName.toLocaleLowerCase())) {
      throw new RuntimeApplicationError("WORKSPACE_PROFILE_EXISTS", "A fixed script profile with this name already exists.");
    }
    if (existing.length >= 8) throw new RuntimeApplicationError("WORKSPACE_PROFILE_LIMIT", "This directory already has eight fixed script profiles.");
    const profile: ScriptProfileSnapshot = { ...source, id: randomUUID(), name: profileName,
      files: [...source.files], args: [...source.args] };
    document.items[profile.id] = profile;
    return profile;
  }, BACKGROUND_CONTEXT);
}

export type ImportedScriptProfile = { name: string; files: string[]; entry: string; args: string[]; format: "module" | "commonjs" };

export async function importScriptProfiles(harness: Harness, workspaceKey: string, input: ImportedScriptProfile[], signal: AbortSignal): Promise<ScriptProfileSnapshot[]> {
  return harness.commit(async tx => {
    signal.throwIfAborted();
    const document = await tx.doc(Profiles);
    const existing = await readScriptProfiles(tx, workspaceKey);
    if (existing.length + input.length > 8) throw new RuntimeApplicationError("WORKSPACE_PROFILE_LIMIT", "This directory would have more than eight fixed script profiles.");
    const names = new Set(existing.map(profile => profile.name.toLocaleLowerCase()));
    for (const item of input) {
      const key = item.name.toLocaleLowerCase();
      if (names.has(key)) throw new RuntimeApplicationError("WORKSPACE_PROFILE_EXISTS", "A fixed script profile with this name already exists.");
      names.add(key);
    }
    const imported = input.map(item => {
      const run = runSelection.parse({ files: item.files, entry: item.entry, args: item.args, format: item.format });
      const profile: ScriptProfileSnapshot = { id: randomUUID(), name: ProfileName.parse(item.name), workspaceKey,
        files: run.files, entry: run.entry, args: run.args, format: run.format };
      document.items[profile.id] = profile;
      return profile;
    });
    return imported;
  }, BACKGROUND_CONTEXT);
}

export async function deleteScriptProfile(harness: Harness, workspaceKey: string, id: string, signal: AbortSignal): Promise<{ deleted: true }> {
  return harness.commit(async tx => {
    signal.throwIfAborted();
    const document = await tx.doc(Profiles);
    const profile = parsed(document.items[id]);
    if (!profile || profile.workspaceKey !== workspaceKey) {
      throw new RuntimeApplicationError("WORKSPACE_PROFILE_NOT_FOUND", "Fixed script profile is unavailable for this directory.");
    }
    delete document.items[id];
    return { deleted: true };
  }, BACKGROUND_CONTEXT);
}
export function publicScriptProfile(profile: ScriptProfileSnapshot) {
  return { id: profile.id, name: profile.name, entry: profile.entry, args: [...profile.args], format: profile.format,
    files: [...profile.files], fileCount: profile.files.length };
}
