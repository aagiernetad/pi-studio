import StudioIcon from "./StudioIcon";
import ConversationModelPicker from "./ConversationModelPicker";
import ConversationContextUsage from "./ConversationContextUsage";
import ConversationDirectory, { type DirectoryState } from "./ConversationDirectory";
import ConversationFileChange, { type FileChange } from "./ConversationFileChange";
import ConversationScriptApproval, { type ScriptApproval } from "./ConversationScriptApproval";
import ConversationPlan, { type TaskPlan } from "./ConversationPlan";
import ThinkingBlock from "./ThinkingBlock";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { thinkingLabels, type ThinkingLevel } from "./thinking";

type Provider = { id: string; name: string };
type ScriptProfileSummary = { id: string; name: string; entry: string; args: string[]; format: "module" | "commonjs"; files: string[]; fileCount: number };
type ScriptProfileCheck = { files: { path: string; sha256: string; bytes: number }[] };
type Model = { id: string; name: string; api: string; contextWindow?: number; maxTokens?: number; thinkingLevels?: ThinkingLevel[] };
type Status = {
  running: boolean; latestEntryId: number | null; partialText: string;
  model: { providerId: string; modelId: string } | null; failureReason: string | null;
  canResume: boolean;
  contextReset: boolean;
  plan?: TaskPlan | null;
  thinkingLevel?: ThinkingLevel;
  sandbox?: boolean;
  analysis?: boolean;
  projectTests?: boolean;
  projectTestsAvailable?: boolean;
  projectCommands?: boolean;
  projectCommandsAvailable?: boolean;
  compaction?: { taskId: number; status: "running" | "completed" | "unchanged" | "stopped" | "failed" } | null;
  toolRounds?: number;
  toolProgress?: { used: number; limit: number } | null;
  phase?: "waiting" | "thinking" | "responding" | "computing" | "reading" | "searching" | "checking" | "testing" | "scripting" | "analyzing" | "compacting" | "approval" | null;
  fileChange?: FileChange | null;
  scriptApproval?: ScriptApproval | null;
  scriptProfiles?: ScriptProfileSummary[];
  workspace?: DirectoryState["workspace"];
  workspaceGrant?: DirectoryState["workspaceGrant"];
  partialThinking?: string;
  thinkingTruncated?: boolean;
};
export type FileContext = { grantId: string; files: string[] };
type Input = { conversationId: number; requestId: string; providerId: string; modelId: string; content: string; thinkingLevel?: ThinkingLevel; sandbox?: boolean; analysis?: boolean; analysisCompute?: boolean; analysisRounds?: number; analysisTests?: boolean; analysisCommands?: boolean; analysisEdits?: boolean; analysisTestGrantId?: string; analysisCommandGrantId?: string; projectTests?: boolean; testGrantId?: string; projectCommands?: boolean; commandGrantId?: string; scriptProfileId?: string; projectSkills?: boolean; skillGrantId?: string; toolRounds?: number; fileContext?: FileContext };
type CompactInput = { conversationId: number; requestId: string };
export type ConversationDraft = { content: string; input: Input | null; compact?: CompactInput | null; fileContext?: FileContext | null };
export type DraftUpdate =
  | { type: "edit"; content: string }
  | { type: "files"; fileContext: FileContext | null }
  | { type: "pending"; content: string; input: Input }
  | { type: "settled"; requestId: string; clear: boolean }
  | { type: "compact-pending"; input: CompactInput }
  | { type: "compact-settled"; requestId: string };
const supported = (api: string) => ["openai-completions", "openai-responses", "anthropic-messages"].includes(api);
function message(cause: unknown): string {
  const code = typeof cause === "string" ? /^([A-Z_]+):/.exec(cause)?.[1] : "";
  const messages: Record<string, string> = {
    INVALID_PARAMS: "消息或模型参数无效。", MODEL_NOT_FOUND: "模型已不可用，请重新选择。",
    PROVIDER_NOT_CONFIGURED: "请先在服务商设置中保存 API Key。",
    CHAT_UNSUPPORTED: "当前仅支持所列文本接口的 API Key 认证。",
    THINKING_LEVEL_UNSUPPORTED: "模型的推理档位已变化，请刷新模型目录后重新选择。",
    CONVERSATION_BUSY: "该会话正在生成，请等待或停止后再发送。",
    CONVERSATION_NOT_FOUND: "当前会话不可用，请刷新会话列表。",
    REQUEST_ID_CONFLICT: "请求标识与原消息不一致，请刷新后检查历史。",
    CHAT_NOT_RESUMABLE: "当前会话已无待继续的回复，请检查最新历史。",
    CONTEXT_EMPTY: "当前是新上下文，暂时无需整理。",
    CREDENTIAL_STORE_UNAVAILABLE: "无法读取系统凭据，请稍后重试。",
    WORKSPACE_NOT_AUTHORIZED: "目录授权已变化，请重新授权并勾选所需能力。",
    WORKSPACE_CONTEXT_TOO_LARGE: "引用文件合计超过 16 KiB，请减少文件后重试。",
    WORKSPACE_FILE_TOO_LARGE: "引用文件超过 64 KiB，请移除后重试。",
    WORKSPACE_FILE_UNSUPPORTED: "引用文件须为支持的 UTF-8 文本。",
    WORKSPACE_FILE_CHANGED: "文件读取期间发生变化，请检查后重新发送。",
    WORKSPACE_PATH_DENIED: "引用路径不可访问，请重新选择文件。",
    WORKSPACE_CHANGED: "工作目录已变化，请重新授权并选择文件。",
    WORKSPACE_READ_FAILED: "引用文件读取失败，请检查文件是否仍然存在。",
    CHECK_UNAVAILABLE: "隔离测试或脚本需要可用的 Windows 桌面运行环境。",
    WORKSPACE_PROFILE_NOT_FOUND: "固定脚本配置已删除或不属于当前目录，请重新选择。",
    WORKSPACE_PROFILE_EXISTS: "该目录已有同名固定脚本配置，请换一个名称。",
    WORKSPACE_PROFILE_LIMIT: "每个目录最多保存 8 个固定脚本配置，请先删除不用的配置。",
    WORKSPACE_PROFILE_IMPORT_INVALID: "导入内容包含无效配置或额外字段，请只导入导出的名称、入口、文件清单、参数与格式。",
  };
  return (code && messages[code]) || "提交结果尚未确认，可重试同一请求，不会重复发送。";
}
const rejected = (cause: unknown) => typeof cause === "string" && /^(INVALID_PARAMS|MODEL_NOT_FOUND|PROVIDER_NOT_CONFIGURED|CHAT_UNSUPPORTED|THINKING_LEVEL_UNSUPPORTED|CONVERSATION_BUSY|CONVERSATION_NOT_FOUND|REQUEST_ID_CONFLICT|CHAT_NOT_RESUMABLE|CONTEXT_EMPTY|CREDENTIAL_STORE_UNAVAILABLE|WORKSPACE_NOT_AUTHORIZED|WORKSPACE_CONTEXT_TOO_LARGE|WORKSPACE_FILE_TOO_LARGE|WORKSPACE_FILE_UNSUPPORTED|WORKSPACE_FILE_CHANGED|WORKSPACE_PATH_DENIED|WORKSPACE_CHANGED|WORKSPACE_READ_FAILED|CHECK_UNAVAILABLE|WORKSPACE_PROFILE_NOT_FOUND|WORKSPACE_PROFILE_EXISTS|WORKSPACE_PROFILE_LIMIT|WORKSPACE_PROFILE_IMPORT_INVALID):/.test(cause);

export default function ConversationChat({ conversationId, onEntriesChanged, catalogRevision = 0, draft, onDraftUpdate }: {
  conversationId: number; onEntriesChanged: () => void; catalogRevision?: number;
  draft?: ConversationDraft; onDraftUpdate: (update: DraftUpdate) => void;
}) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerId, setProviderId] = useState("");
  const [models, setModels] = useState<Model[]>([]);
  const [modelId, setModelId] = useState("");
  const [thinkingChoice, setThinkingChoice] = useState<{ providerId: string; modelId: string; level: ThinkingLevel } | null>(null);
  const [sandbox, setSandbox] = useState(draft?.input?.sandbox ?? false);
  const [analysis, setAnalysis] = useState(draft?.input?.analysis ?? false);
  const [analysisCompute, setAnalysisCompute] = useState(draft?.input?.analysisCompute ?? false);
  const [analysisRounds, setAnalysisRounds] = useState(draft?.input?.analysisRounds ?? 3);
  const [analysisTestGrantId, setAnalysisTestGrantId] = useState<string | null>(draft?.input?.analysisTestGrantId ?? null);
  const [analysisCommandGrantId, setAnalysisCommandGrantId] = useState<string | null>(draft?.input?.analysisCommandGrantId ?? null);
  const [analysisEditGrantId, setAnalysisEditGrantId] = useState<string | null>(draft?.input?.analysisEdits ? draft.input.analysisTestGrantId ?? null : null);
  const [testGrantId, setTestGrantId] = useState<string | null>(draft?.input?.testGrantId ?? null);
  const [commandGrantId, setCommandGrantId] = useState<string | null>(draft?.input?.commandGrantId ?? null);
  const [scriptProfileId, setScriptProfileId] = useState<string | null>(draft?.input?.scriptProfileId ?? null);
  const [scriptProfileRename, setScriptProfileRename] = useState("");
  const [scriptProfileDetails, setScriptProfileDetails] = useState(false);
  const [scriptProfileCheck, setScriptProfileCheck] = useState<ScriptProfileCheck | null>(null);
  const [scriptProfileCheckError, setScriptProfileCheckError] = useState("");
  const [profileTransfer, setProfileTransfer] = useState(false);
  const [profileImportText, setProfileImportText] = useState("");
  const [profileImportError, setProfileImportError] = useState("");
  const [skillGrantId, setSkillGrantId] = useState<string | null>(draft?.input?.skillGrantId ?? null);
  const [toolRounds, setToolRounds] = useState(draft?.input?.toolRounds ?? 3);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [status, setStatus] = useState<Status | null>(null);
  const [statusError, setStatusError] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [modelError, setModelError] = useState("");
  const [error, setError] = useState(draft?.input ? "上次发送结果尚未确认，可重试同一请求核对，不会重复发送。" : "");
  const [content, setContent] = useState(draft?.content ?? "");
  const [fileContext, setFileContext] = useState<FileContext | null>(draft?.input?.fileContext ?? draft?.fileContext ?? null);
  const [action, setAction] = useState<"send" | "stop" | "resume" | "reset" | "compact" | "workspace" | null>(null);
  const [confirmCompact, setConfirmCompact] = useState(Boolean(draft?.compact));
  const [hasPendingCompact, setHasPendingCompact] = useState(Boolean(draft?.compact));
  const [hasPending, setHasPending] = useState(Boolean(draft?.input));
  const [hasPendingResume, setHasPendingResume] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [hasPendingReset, setHasPendingReset] = useState(false);
  const [revision, setRevision] = useState(0);
  const mounted = useRef(false);
  const working = useRef(false);
  const pending = useRef<Input | null>(draft?.input ?? null);
  const pendingResume = useRef<{ conversationId: number; requestId: string } | null>(null);
  const pendingReset = useRef<{ conversationId: number; requestId: string } | null>(null);
  const pendingCompact = useRef<CompactInput | null>(draft?.compact ?? null);
  const minimumEntryId = useRef<number | null>(null);
  const directoryVersion = useRef(0);
  const savedModel = useRef<Status["model"]>(null);
  const availableProviders = useRef<Provider[]>([]);
  const onEntries = useRef(onEntriesChanged);
  onEntries.current = onEntriesChanged;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    let active = true;
    setCatalogError("");
    void invoke<{ items: Provider[] }>("provider_list").then((catalog) => {
      if (!active) return;
      availableProviders.current = catalog.items;
      setProviders(catalog.items);
      const restored = savedModel.current;
      setProviderId((current) => catalog.items.some((item) => item.id === current) ? current :
        (restored && catalog.items.some((item) => item.id === restored.providerId) ? restored.providerId :
          (catalog.items.find((item) => item.id === "deepseek")?.id ?? catalog.items[0]?.id ?? "")));
    }).catch(() => { if (active) setCatalogError("服务商目录读取失败，请刷新模型目录。"); });
    return () => { active = false; };
  }, [revision, catalogRevision]);
  useEffect(() => {
    setModelError("");
    if (!providerId) { setModels([]); setModelId(""); setModelsLoading(false); return; }
    let active = true;
    setModelsLoading(true);
    setModels([]);
    void invoke<{ items: Model[] }>("model_list", { providerId }).then((catalog) => {
      if (!active) return;
      setModels(catalog.items);
      setModelId((current) => catalog.items.some((item) => item.id === current) ? current :
        (savedModel.current?.providerId === providerId ?
          (catalog.items.some((item) => item.id === savedModel.current?.modelId) ? savedModel.current.modelId : "") :
          (catalog.items.find((item) => supported(item.api))?.id ?? "")));
    }).catch(() => { if (active) setModelError("模型目录读取失败，请刷新模型目录。"); })
      .finally(() => { if (active) setModelsLoading(false); });
    return () => { active = false; };
  }, [providerId, revision, catalogRevision]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = true;
    let latest: number | null | undefined;
    async function poll() {
      const permissionVersion = directoryVersion.current;
      try {
        const next = await invoke<Status>("conversation_chat_status", { conversationId });
        if (!active) return;
        if (permissionVersion !== directoryVersion.current) return;
        if (minimumEntryId.current !== null && (next.latestEntryId === null || next.latestEntryId < minimumEntryId.current)) return;
        setStatus(next);
        setStatusError("");
        if (first) {
          savedModel.current = next.model;
          if (next.model) setThinkingChoice({ ...next.model, level: next.thinkingLevel ?? "off" });
          if (!pending.current) { setSandbox(next.sandbox ?? false); setAnalysis(next.analysis ?? false); setToolRounds(next.toolRounds ?? 3); }
          if (next.model && availableProviders.current.some((item) => item.id === next.model?.providerId)) { setProviderId(next.model.providerId); setModelId(next.model.modelId); }
          first = false;
        }
        if (latest !== undefined && latest !== next.latestEntryId) onEntries.current();
        latest = next.latestEntryId;
      } catch {
        if (active) { setStatus(null); setStatusError("生成状态读取失败，正在重新确认；请勿重复创建消息。"); }
      } finally {
        if (active) timer = setTimeout(() => void poll(), 1000);
      }
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [conversationId]);

  const selectedScriptProfile = (status?.scriptProfiles ?? []).find(profile => profile.id === scriptProfileId) ?? null;

  useEffect(() => {
    if (scriptProfileId && !(status?.scriptProfiles ?? []).some(profile => profile.id === scriptProfileId)) setScriptProfileId(null);
  }, [status?.scriptProfiles, scriptProfileId]);

  useEffect(() => {
    setScriptProfileRename(selectedScriptProfile?.name ?? "");
    setScriptProfileDetails(false);
    setScriptProfileCheck(null);
    setScriptProfileCheckError("");
  }, [scriptProfileId, selectedScriptProfile?.id]);

  async function renameScriptProfile() {
    const name = scriptProfileRename.trim();
    if (working.current || !scriptProfileId || !status?.workspaceGrant || !name || name === selectedScriptProfile?.name) return;
    const profileId = scriptProfileId;
    working.current = true;
    setAction("workspace");
    setError("");
    try {
      const result = await invoke<{ profile: ScriptProfileSummary }>("conversation_workspace_command_profile_rename", { input: { conversationId, profileId, name } });
      if (mounted.current) {
        setScriptProfileRename(result.profile.name);
        setStatus(previous => previous ? { ...previous, scriptProfiles: (previous.scriptProfiles ?? []).map(profile => profile.id === profileId ? result.profile : profile) } : previous);
      }
    } catch (cause: unknown) {
      if (mounted.current) setError(message(cause));
    } finally {
      working.current = false;
      if (mounted.current) setAction(null);
    }
  }

  async function checkScriptProfile() {
    if (working.current || !selectedScriptProfile || !status?.workspaceGrant) return;
    working.current = true;
    setAction("workspace");
    setScriptProfileCheck(null);
    setScriptProfileCheckError("");
    try {
      const result = await invoke<ScriptProfileCheck>("conversation_workspace_command_profile_check", { input: { conversationId, profileId: selectedScriptProfile.id } });
      if (mounted.current) setScriptProfileCheck(result);
    } catch (cause: unknown) {
      if (mounted.current) setScriptProfileCheckError(message(cause));
    } finally {
      working.current = false;
      if (mounted.current) setAction(null);
    }
  }

  async function duplicateScriptProfile() {
    const name = scriptProfileRename.trim();
    if (working.current || !scriptProfileId || !status?.workspaceGrant || !name || name.toLocaleLowerCase() === selectedScriptProfile?.name.toLocaleLowerCase()) return;
    const profileId = scriptProfileId;
    working.current = true;
    setAction("workspace");
    setError("");
    try {
      const result = await invoke<{ profile: ScriptProfileSummary }>("conversation_workspace_command_profile_duplicate", { input: { conversationId, profileId, name } });
      if (mounted.current) {
        setStatus(previous => previous ? { ...previous, scriptProfiles: [...(previous.scriptProfiles ?? []), result.profile] } : previous);
        setScriptProfileId(result.profile.id);
      }
    } catch (cause: unknown) {
      if (mounted.current) setError(message(cause));
    } finally {
      working.current = false;
      if (mounted.current) setAction(null);
    }
  }

  async function importScriptProfiles() {
    if (working.current || !status?.workspaceGrant) return;
    let parsed: unknown;
    try { parsed = JSON.parse(profileImportText); }
    catch { setProfileImportError("导入内容不是有效的 JSON。"); return; }
    if (!Array.isArray(parsed) || !parsed.length) { setProfileImportError("导入内容须为非空配置数组。"); return; }
    working.current = true;
    setAction("workspace");
    setProfileImportError("");
    try {
      const result = await invoke<{ profiles: ScriptProfileSummary[] }>("conversation_workspace_command_profile_import", { input: { conversationId, profiles: parsed } });
      if (mounted.current) {
        setStatus(previous => previous ? { ...previous, scriptProfiles: [...(previous.scriptProfiles ?? []), ...result.profiles] } : previous);
        setScriptProfileId(result.profiles[0]?.id ?? null);
        setProfileImportText("");
        setProfileTransfer(false);
      }
    } catch (cause: unknown) {
      if (mounted.current) setProfileImportError(message(cause));
    } finally {
      working.current = false;
      if (mounted.current) setAction(null);
    }
  }

  async function deleteScriptProfile() {
    if (working.current || !scriptProfileId || !status?.workspaceGrant) return;
    const profileId = scriptProfileId;
    working.current = true;
    setAction("workspace");
    setError("");
    try {
      await invoke("conversation_workspace_command_profile_delete", { input: { conversationId, profileId } });
      if (mounted.current) {
        setScriptProfileId(null);
        setStatus(previous => previous ? { ...previous, scriptProfiles: (previous.scriptProfiles ?? []).filter(profile => profile.id !== profileId) } : previous);
      }
    } catch (cause: unknown) {
      if (mounted.current) setError(message(cause));
    } finally {
      working.current = false;
      if (mounted.current) setAction(null);
    }
  }

  async function send() {
    if (working.current || !status || status.running || modelsLoading || confirmReset || hasPendingReset || confirmCompact || hasPendingCompact) return;
    if (!pending.current && fileContext && fileContext.grantId !== status.workspaceGrant?.id) return;
    if (!pending.current) pending.current = { conversationId, requestId: crypto.randomUUID(), providerId, modelId, content: content.trim(),
      ...(thinkingLevel !== "off" ? { thinkingLevel } : {}), ...(sandbox ? { sandbox: true } : {}),
      ...(analysis ? { analysis: true } : {}),
      ...(analysis && analysisCompute ? { analysisCompute: true } : {}),
      ...(analysis && analysisRounds !== 3 ? { analysisRounds } : {}),
      ...(analysis && analysisTestGrantId && analysisTestGrantId === status.workspaceGrant?.id ? { analysisTests: true, analysisTestGrantId,
        ...(analysisEditGrantId === analysisTestGrantId ? { analysisEdits: true } : {}) } : {}),
      ...(analysis && analysisCommandGrantId && analysisCommandGrantId === status.workspaceGrant?.id ? { analysisCommands: true, analysisCommandGrantId } : {}),
      ...(fileContext ? { fileContext } : {}),
      ...(testGrantId && testGrantId === status.workspaceGrant?.id ? { projectTests: true, testGrantId } : {}),
      ...(commandGrantId && commandGrantId === status.workspaceGrant?.id ? { projectCommands: true, commandGrantId,
        ...(scriptProfileId && (status.scriptProfiles ?? []).some(profile => profile.id === scriptProfileId) ? { scriptProfileId } : {}) } : {}),
      ...(skillGrantId && skillGrantId === status.workspaceGrant?.id ? { projectSkills: true, skillGrantId } : {}),
      ...(toolRounds !== 3 ? { toolRounds } : {}) };
    const input = pending.current;
    if (!input.content) return;
    onDraftUpdate({ type: "pending", content, input });
    working.current = true;
    setAction("send");
    setError("");
    try {
      await invoke("conversation_chat_submit", { input });
      onDraftUpdate({ type: "settled", requestId: input.requestId, clear: true });
      if (mounted.current) {
        pending.current = null;
        setHasPending(false);
        setContent("");
        setFileContext(null);
        setStatus((previous) => previous ? { ...previous, running: true, failureReason: null, phase: "waiting", partialThinking: "", partialText: "" } : previous);
        onEntries.current();
      }
    } catch (cause: unknown) {
      const definitive = rejected(cause);
      if (definitive) onDraftUpdate({ type: "settled", requestId: input.requestId, clear: false });
      if (mounted.current) {
        setError(message(cause));
        if (definitive) pending.current = null;
        setHasPending(!definitive);
      }
    } finally {
      working.current = false;
      if (mounted.current) setAction(null);
    }
  }
  async function resume() {
    if (working.current || !status || status.running || hasPending || confirmReset || hasPendingReset || confirmCompact || hasPendingCompact) return;
    if (!pendingResume.current) pendingResume.current = { conversationId, requestId: crypto.randomUUID() };
    working.current = true;
    setAction("resume");
    setError("");
    try {
      await invoke("conversation_chat_resume", { input: pendingResume.current });
      if (mounted.current) {
        pendingResume.current = null;
        setHasPendingResume(false);
        setStatus((previous) => previous ? { ...previous, running: true, failureReason: null, canResume: false, phase: "waiting", partialThinking: "", partialText: "" } : previous);
        onEntries.current();
      }
    } catch (cause: unknown) {
      if (mounted.current) {
        setError(message(cause));
        if (rejected(cause)) pendingResume.current = null;
        setHasPendingResume(!rejected(cause));
      }
    } finally { working.current = false; if (mounted.current) setAction(null); }
  }
  async function stop() {
    if (working.current) return;
    working.current = true;
    setAction("stop");
    setError("");
    try {
      await invoke("conversation_chat_abort", { conversationId });
      if (mounted.current) onEntries.current();
    } catch { if (mounted.current) setError("停止结果尚未确认，请等待状态刷新。"); }
    finally { working.current = false; if (mounted.current) setAction(null); }
  }
  async function resetContext() {
    if (working.current || !status || status.running || hasPending || hasPendingResume || confirmCompact || hasPendingCompact) return;
    if (!pendingReset.current) pendingReset.current = { conversationId, requestId: crypto.randomUUID() };
    working.current = true;
    setAction("reset"); setError("");
    try {
      const result = await invoke<{ entryId: number }>("conversation_context_reset", { input: pendingReset.current });
      if (mounted.current) {
        minimumEntryId.current = result.entryId;
        pendingReset.current = null;
        setHasPendingReset(false); setConfirmReset(false);
        setStatus((previous) => previous ? { ...previous, contextReset: true, failureReason: null, canResume: false } : previous);
        onEntries.current();
      }
    } catch (cause: unknown) {
      if (mounted.current) {
        const definitive = rejected(cause);
        if (definitive) pendingReset.current = null;
        setHasPendingReset(!definitive);
        setError(definitive ? message(cause) : "上下文重置结果尚未确认，请重试同一重置请求。");
      }
    } finally { working.current = false; if (mounted.current) setAction(null); }
  }
  async function compactContext() {
    if (working.current || !status || (status.running && !pendingCompact.current) || hasPending || hasPendingResume || confirmReset || hasPendingReset) return;
    pendingCompact.current ??= { conversationId, requestId: crypto.randomUUID() };
    const input = pendingCompact.current;
    onDraftUpdate({ type: "compact-pending", input });
    working.current = true; setAction("compact"); setError("");
    try {
      const result = await invoke<{ taskId: number; entryId: number }>("conversation_context_compact", { input });
      onDraftUpdate({ type: "compact-settled", requestId: input.requestId });
      if (mounted.current) {
        minimumEntryId.current = result.entryId;
        pendingCompact.current = null; setHasPendingCompact(false); setConfirmCompact(false);
        setStatus(previous => previous ? { ...previous, running: true, phase: "compacting", compaction: { taskId: result.taskId, status: "running" } } : previous);
        onEntries.current();
      }
    } catch (cause: unknown) {
      const definitive = rejected(cause);
      if (definitive) onDraftUpdate({ type: "compact-settled", requestId: input.requestId });
      if (mounted.current) {
        if (definitive) pendingCompact.current = null;
        setHasPendingCompact(!definitive);
        setError(definitive ? message(cause) : "整理请求结果尚未确认，请重试同一请求。");
      }
    } finally { working.current = false; if (mounted.current) setAction(null); }
  }
  const selected = models.find((item) => item.id === modelId);
  const thinkingLevels = selected?.thinkingLevels?.length ? selected.thinkingLevels : ["off" as const];
  const thinkingLevel = thinkingChoice?.providerId === providerId && thinkingChoice.modelId === modelId && thinkingLevels.includes(thinkingChoice.level)
    ? thinkingChoice.level : thinkingLevels[0];
  const disabled = !status || status.running || action !== null || hasPending || hasPendingResume || confirmReset || hasPendingReset || confirmCompact || hasPendingCompact;
  function selectFiles(next: FileContext | null) {
    setFileContext(next);
    onDraftUpdate({ type: "files", fileContext: next });
  }
  return (
    <div className="chat-panel" aria-label="模型对话">
      {status?.plan && <ConversationPlan plan={status.plan} />}
      {status?.fileChange && <ConversationFileChange key={status.fileChange.id} conversationId={conversationId} change={status.fileChange}
        locked={action !== null} onBusy={busy => { working.current = busy; setAction(busy ? "workspace" : null); }}
        onChange={next => { directoryVersion.current++; setStatus(previous => previous ? { ...previous, fileChange: next } : previous); }} />}
      {status?.scriptApproval?.status === "pending" && <ConversationScriptApproval key={status.scriptApproval.id} conversationId={conversationId} approval={status.scriptApproval}
        profileNames={(status.scriptProfiles ?? []).map(profile => profile.name)}
        locked={action !== null} onBusy={busy => { working.current = busy; setAction(busy ? "workspace" : null); }}
        onChange={(next, saved) => { directoryVersion.current++; setStatus(previous => previous ? { ...previous, scriptApproval: next,
          ...(saved ? { scriptProfiles: [...(previous.scriptProfiles ?? []).filter(profile => profile.id !== saved.replacedProfileId && profile.id !== saved.profile.id), saved.profile] } : {}) } : previous); }} />}
      {fileContext && <div className="chat-file-references" aria-label="待发送的文件">
        {fileContext.files.map(path => <button type="button" key={path} disabled={disabled} aria-label={`移除引用 ${path}`} title="发送时读取文件快照；点击移除"
          onClick={() => { const files = fileContext.files.filter(item => item !== path); selectFiles(files.length ? { ...fileContext, files } : null); }}>{path}<span aria-hidden="true">×</span></button>)}
        {status && !hasPending && fileContext.grantId !== status.workspaceGrant?.id && <span role="status" className="error">目录授权已变化，请移除引用或重新选择文件。</span>}
      </div>}
      <textarea aria-label="消息内容" value={content} maxLength={8000} rows={3} disabled={disabled}
        placeholder="输入消息..." title="Ctrl / ⌘ + Enter 发送，Enter 换行" aria-describedby="chat-shortcut" onKeyDown={(event) => {
          if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey) || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (!event.repeat && !event.currentTarget.disabled && !modelsLoading && content.trim() && selected && supported(selected.api)) void send();
        }} onChange={(event) => {
          setContent(event.target.value);
          onDraftUpdate({ type: "edit", content: event.target.value });
        }} />
      <p id="chat-shortcut" className="muted chat-shortcut sr-only">Ctrl / ⌘ + Enter 发送，Enter 换行。</p>
      <div className="provider-actions composer-actions">
        <ConversationModelPicker providers={providers} models={models} providerId={providerId} modelId={modelId}
          thinkingLevels={thinkingLevels} thinkingLevel={thinkingLevel} onThinking={level => setThinkingChoice({ providerId, modelId, level })}
          disabled={disabled} loading={modelsLoading} supported={supported}
          onProvider={setProviderId} onModel={setModelId} onRefresh={() => setRevision(value => value + 1)} />
        <label className="appearance-checkbox" title="运行隔离 Python / JavaScript，无法访问本机文件、终端或网络。">
          <input type="checkbox" checked={sandbox} disabled={disabled} onChange={event => setSandbox(event.target.checked)} />沙箱计算
        </label>
        <label className="appearance-checkbox" title="允许向同一模型的独立助手委派分析，可附上明确选择的已授权文件快照；会额外调用模型。">
          <input type="checkbox" checked={analysis} disabled={disabled} onChange={event => { setAnalysis(event.target.checked); if (!event.target.checked) { setAnalysisCompute(false); setAnalysisTestGrantId(null); setAnalysisCommandGrantId(null); setAnalysisEditGrantId(null); } }} />分析助手
        </label>
        {analysis && <label className="appearance-checkbox" title="允许独立助手使用隔离 Python / JavaScript，轮次由“助手轮次”限制；不开放文件、终端或网络。">
          <input type="checkbox" checked={analysisCompute} disabled={disabled} onChange={event => setAnalysisCompute(event.target.checked)} />允许助手计算
        </label>}
        {analysis && <label className="appearance-checkbox" title="允许独立助手运行明确选定的 JS / TS 测试快照；需当前目录授权及 Windows 隔离，不授予项目目录或命令权限。">
          <input type="checkbox" checked={Boolean(analysisTestGrantId && analysisTestGrantId === status?.workspaceGrant?.id)} disabled={disabled || !status?.workspaceGrant || !status.projectTestsAvailable}
            onChange={event => { setAnalysisTestGrantId(event.target.checked ? status?.workspaceGrant?.id ?? null : null); setAnalysisEditGrantId(null); }} />允许助手测试
        </label>}
        {analysis && <label className="appearance-checkbox" title="允许独立助手请求运行主助手明确选定的一个 JS / TS 入口脚本快照及本地数据文件；每次执行还需当前会话单独人工批准，沿用 Windows 隔离与固定 3 秒 / 64 MiB 堆限制，不读取项目 package.json，不执行 Shell、npm、安装依赖或任意命令，不授予目录或文件写入权限。">
          <input type="checkbox" checked={Boolean(analysisCommandGrantId && analysisCommandGrantId === status?.workspaceGrant?.id)} disabled={disabled || !status?.workspaceGrant || !status.projectCommandsAvailable}
            onChange={event => setAnalysisCommandGrantId(event.target.checked ? status?.workspaceGrant?.id ?? null : null)} />允许助手脚本
        </label>}
        {analysis && analysisTestGrantId && analysisTestGrantId === status?.workspaceGrant?.id && <label className="appearance-checkbox" title="允许助手对已捕获的 JS / TS 源码提出一处或至多八处同时替换，或在已有捕获源码的目录中建议新建一个 JS / TS 文件，并在固定快照副本中测试、修订；不写入项目，仍需主助手提交差异并逐次批准。">
          <input type="checkbox" checked={analysisEditGrantId === analysisTestGrantId} disabled={disabled}
            onChange={event => setAnalysisEditGrantId(event.target.checked ? analysisTestGrantId : null)} />允许助手提案
        </label>}
        <label className="appearance-checkbox" title="执行授权目录中的 JavaScript / TypeScript 测试快照；隔离且离线，不检查类型、不读取 tsconfig，不挂载正式项目或安装依赖。">
          <input type="checkbox" checked={Boolean(testGrantId && testGrantId === status?.workspaceGrant?.id)} disabled={disabled || !status?.workspaceGrant || !status.projectTestsAvailable} onChange={event => setTestGrantId(event.target.checked ? status?.workspaceGrant?.id ?? null : null)} />隔离测试
        </label>
        <label className="appearance-checkbox" title="请求运行明确选择的 JS / TS 入口脚本快照；每次执行前需当前会话单独人工批准，固定离线 Node，不执行 Shell、npm、安装依赖或任意命令，不挂载正式项目。">
          <input type="checkbox" checked={Boolean(commandGrantId && commandGrantId === status?.workspaceGrant?.id)} disabled={disabled || !status?.workspaceGrant || !status.projectCommandsAvailable} onChange={event => setCommandGrantId(event.target.checked ? status?.workspaceGrant?.id ?? null : null)} />项目脚本
        </label>
        {commandGrantId && commandGrantId === status?.workspaceGrant?.id && <label className="tool-rounds" title="选择本次消息允许助手请求运行的已保存固定脚本配置；每次执行仍会重新捕获快照并要求单独人工批准。">
          固定配置
          <select className="script-profile-select" aria-label="固定脚本配置" value={scriptProfileId ?? ""} disabled={disabled || !(status.scriptProfiles ?? []).length} onChange={event => setScriptProfileId(event.target.value || null)}>
            <option value="">{(status.scriptProfiles ?? []).length ? "不使用固定配置" : "无已保存配置"}</option>
            {(status.scriptProfiles ?? []).map(profile => <option key={profile.id} value={profile.id}>{profile.name} · {profile.entry}</option>)}
          </select>
        </label>}
        {commandGrantId && commandGrantId === status?.workspaceGrant?.id && selectedScriptProfile && <button type="button" disabled={disabled} onClick={() => setScriptProfileDetails(true)}>查看配置</button>}
        {commandGrantId && commandGrantId === status?.workspaceGrant?.id && <button type="button" disabled={disabled} onClick={() => { setProfileImportError(""); setProfileTransfer(true); }}>导入/导出</button>}
        {commandGrantId && commandGrantId === status?.workspaceGrant?.id && scriptProfileId && <label className="tool-rounds" title="只修改固定配置名称；入口、文件清单、参数与格式保持不可变，重命名后旧消息中的配置选择不再可用于执行。">
          重命名
          <input className="script-profile-rename" aria-label="重命名固定配置" maxLength={40} value={scriptProfileRename} disabled={disabled} onChange={event => setScriptProfileRename(event.target.value)} />
        </label>}
        {commandGrantId && commandGrantId === status?.workspaceGrant?.id && scriptProfileId && <button type="button" disabled={disabled || !scriptProfileRename.trim() || scriptProfileRename.trim() === selectedScriptProfile?.name} onClick={() => void renameScriptProfile()}>重命名配置</button>}
        {commandGrantId && commandGrantId === status?.workspaceGrant?.id && scriptProfileId && <button type="button" title="以输入名称为当前固定配置创建副本；副本使用新 id，入口、文件、参数与格式相同。" disabled={disabled || !scriptProfileRename.trim() || scriptProfileRename.trim().toLocaleLowerCase() === selectedScriptProfile?.name.toLocaleLowerCase()} onClick={() => void duplicateScriptProfile()}>复制配置</button>}
        {commandGrantId && commandGrantId === status?.workspaceGrant?.id && scriptProfileId && <button type="button" disabled={disabled} onClick={() => void deleteScriptProfile()}>删除配置</button>}
        <label className="appearance-checkbox" title="允许发现并按需读取已授权目录下 .agents/skills/<名称>/SKILL.md；内容会发送给模型，不授予工具权限或执行脚本。启用分析助手后可显式委派所选技能文档快照给独立助手。">
          <input type="checkbox" checked={Boolean(skillGrantId && skillGrantId === status?.workspaceGrant?.id)} disabled={disabled || !status?.workspaceGrant}
            onChange={event => setSkillGrantId(event.target.checked ? status?.workspaceGrant?.id ?? null : null)} />项目技能
        </label>
        <ConversationDirectory conversationId={conversationId} state={{ workspace: status?.workspace ?? null, workspaceGrant: status?.workspaceGrant ?? null }}
          fileContext={fileContext} onFiles={selectFiles}
          disabled={disabled} locked={action !== null} onBusy={busy => { working.current = busy; setAction(busy ? "workspace" : null); }}
          onChange={next => { directoryVersion.current++; setStatus(previous => previous ? { ...previous, ...next } : previous); }} />
        {analysis && <label className="tool-rounds" title="具备工具的独立助手每次委派允许的模型轮次，包含最终回答；增加上限可能增加模型费用，到达上限后不自动继续，纯文本分析仍为一轮。">助手轮次
          <select aria-label="助手轮次" value={analysisRounds} disabled={disabled} onChange={event => setAnalysisRounds(Number(event.target.value))}>
            {Array.from({ length: 8 }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
          </select></label>}
        {(sandbox || analysis || status?.workspaceGrant) && <label className="tool-rounds" title="每次发送允许的工具轮次上限；同一轮可含多个调用。增加上限可能增加模型费用，到达上限后可手动继续。">工具轮次
          <select aria-label="工具轮次" value={toolRounds} disabled={disabled} onChange={event => setToolRounds(Number(event.target.value))}>
            {Array.from({ length: 12 }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
          </select></label>}
        <button type="button" className="primary" disabled={!status || status.running || action !== null || hasPendingResume || confirmReset || hasPendingReset || confirmCompact || hasPendingCompact || modelsLoading || !content.trim() || (!hasPending && (!selected || !supported(selected.api) || Boolean(fileContext && fileContext.grantId !== status.workspaceGrant?.id)))} onClick={() => void send()}>
          {action === "send" ? "提交中..." : hasPending ? "重试同一请求" : "发送消息"}<StudioIcon name="send" />
        </button>
        <button type="button" disabled={!status?.running || action !== null} onClick={() => void stop()}>{action === "stop" ? "正在停止..." : "停止生成"}</button>
        {(status?.canResume || hasPendingResume) && <button type="button" disabled={!status || status.running || action !== null || hasPending || confirmReset || hasPendingReset || confirmCompact || hasPendingCompact} onClick={() => void resume()}>
          {action === "resume" ? "正在继续..." : hasPendingResume ? "重试同一继续请求" : "继续上次生成"}
        </button>}
        <button type="button" disabled={disabled} onClick={() => { setError(""); setConfirmReset(true); }}>开始新上下文</button>
        {status && <ConversationContextUsage conversationId={conversationId} latestEntryId={status.latestEntryId} contextReset={status.contextReset}
          catalogRevision={catalogRevision} disabled={disabled} onReset={() => { setError(""); setConfirmReset(true); }} onCompact={() => { setError(""); setConfirmCompact(true); }} />}
      </div>
      {scriptProfileDetails && selectedScriptProfile && <div className="modal-backdrop" role="presentation">
        <section className="script-profile-details" role="dialog" aria-modal="true" aria-label="固定脚本配置详情">
          <header><strong>固定脚本配置 · {selectedScriptProfile.name}</strong><button type="button" aria-label="关闭配置详情" onClick={() => setScriptProfileDetails(false)}>×</button></header>
          <dl>
            <div><dt>入口</dt><dd>{selectedScriptProfile.entry}</dd></div>
            <div><dt>格式</dt><dd>{selectedScriptProfile.format === "module" ? "ES module" : "CommonJS"}</dd></div>
            <div><dt>文件数</dt><dd>{selectedScriptProfile.fileCount}</dd></div>
          </dl>
          <p>参数：</p>
          <pre className="transcript-content" aria-label="固定配置参数">{selectedScriptProfile.args.length ? JSON.stringify(selectedScriptProfile.args) : "无参数"}</pre>
          <p>文件清单（运行时重新捕获当前内容）：</p>
          <pre className="transcript-content" aria-label="固定配置文件清单">{selectedScriptProfile.files.join("\n")}</pre>
          <p className="muted">配置不保存源码快照或哈希；每次运行仍会重新读取这些文件、展示捕获源码与哈希，并要求单独人工批准。查看配置不会执行脚本。</p>
          <div className="provider-actions">
            <button type="button" disabled={action !== null} onClick={() => void checkScriptProfile()}>{action === "workspace" ? "正在检查..." : "检查当前文件"}</button>
            <button type="button" className="primary" onClick={() => setScriptProfileDetails(false)}>关闭</button>
          </div>
          {scriptProfileCheck && <div className="script-profile-check" aria-label="固定配置当前文件">
            <p>当前文件快照（仅本次检查，不发送给模型）：</p>
            <pre className="transcript-content">{scriptProfileCheck.files.map(file => `${file.path} · ${file.bytes} B · ${file.sha256}`).join("\n")}</pre>
          </div>}
          {scriptProfileCheckError && <p className="error" role="alert">{scriptProfileCheckError}</p>}
        </section>
      </div>}
      {profileTransfer && status?.workspaceGrant && <div className="modal-backdrop" role="presentation">
        <section className="script-profile-details" role="dialog" aria-modal="true" aria-label="导入或导出固定配置">
          <header><strong>导入 / 导出固定配置</strong><button type="button" aria-label="关闭导入导出" onClick={() => setProfileTransfer(false)}>×</button></header>
          <p>导出仅包含本目录配置的名称、入口、文件清单、参数与格式，不包含 id、源码、哈希、审批或运行记录。</p>
          <label>导出配置 JSON
            <textarea aria-label="导出配置 JSON" readOnly rows={7} value={JSON.stringify((status.scriptProfiles ?? []).map(({ name, entry, files, args, format }) => ({ name, entry, files, args, format })), null, 2)} />
          </label>
          <label>导入配置 JSON
            <textarea aria-label="导入配置 JSON" rows={7} value={profileImportText} disabled={action !== null} onChange={event => setProfileImportText(event.target.value)} />
          </label>
          <p className="muted">导入会校验名称、入口、文件清单、参数与格式，并拒绝额外字段；导入不会读取源码、覆盖同名配置或批准任何执行，每个目录仍最多 8 个配置。</p>
          {profileImportError && <p className="error" role="alert">{profileImportError}</p>}
          <div className="provider-actions">
            <button type="button" disabled={action !== null || !profileImportText.trim()} onClick={() => void importScriptProfiles()}>{action === "workspace" ? "正在导入..." : "导入配置"}</button>
            <button type="button" className="primary" onClick={() => setProfileTransfer(false)}>关闭</button>
          </div>
        </section>
      </div>}
      {confirmReset && <div className="result" role="group" aria-label="确认开始新上下文">
        <p>后续模型请求将不再携带此前对话。旧消息、会话、模型选择和累计用量会保留，未发送的草稿也会保留。重置本身不调用模型。</p>
        <div className="provider-actions">
          <button type="button" disabled={!status || status.running || action !== null || hasPending || hasPendingResume} onClick={() => void resetContext()}>
            {action === "reset" ? "正在重置..." : hasPendingReset ? "重试同一重置请求" : "确认开始新上下文"}
          </button>
          <button type="button" disabled={action !== null || hasPendingReset} onClick={() => setConfirmReset(false)}>取消重置</button>
        </div>
      </div>}
      {confirmCompact && <div className="result" role="group" aria-label="确认整理上下文">
        <p>使用本会话上次的模型生成摘要并保留近期上下文，旧消息和草稿保留。摘要可能遗漏细节，整理会调用模型并产生费用；内容较少时不调用模型。</p>
        <div className="provider-actions"><button type="button" disabled={!status || (status.running && !hasPendingCompact) || action !== null || hasPending || hasPendingResume} onClick={() => void compactContext()}>
          {action === "compact" ? "提交整理中..." : hasPendingCompact ? "重试同一整理请求" : "确认整理上下文"}</button>
          <button type="button" disabled={action !== null || hasPendingCompact} onClick={() => setConfirmCompact(false)}>取消整理</button></div>
      </div>}
      {status?.compaction && status.compaction.status !== "running" && <p role="status" className="muted">{{ completed: "上下文已整理，摘要和旧消息可在历史中查看。", unchanged: "当前内容较少，无需整理；未调用模型。", stopped: "整理已停止，原上下文保留。", failed: "整理未完成，原上下文保留；请检查模型、凭据或网络。" }[status.compaction.status]}</p>}
      {status?.contextReset && <p className="provider-notice" role="status">已开始新上下文。此前消息仍可在历史中查看。</p>}
      {(status?.canResume || hasPendingResume) && <p className="muted">继续使用上次发送时的模型{status?.model ? `（${status.model.providerId} / ${status.model.modelId}）` : ""}{status?.thinkingLevel && status.thinkingLevel !== "off" ? `及推理强度“${thinkingLabels[status.thinkingLevel]}”` : ""}，不新增用户消息；会再次调用模型，可能产生费用。</p>}
      <details className="chat-notes"><summary>对话说明</summary><div><p className="muted">草稿在本次打开期间按会话保留。</p>      <p className="muted">发送会调用所选服务商，可能产生费用。开启沙箱计算后，助手可运行 Python 或 JavaScript；每次执行限时 3 秒，Python 内存 256 MiB、JavaScript 内存 32 MiB。Python 支持标准库，每次执行状态独立；沙箱无法访问本机文件、终端或网络。</p>
      <p className="muted">工具轮次默认 3 轮，可调整为 1～12 轮；同一轮可包含多个调用，到达上限后暂停，可点击“继续上次生成”沿用上次轮次上限继续。提高上限或继续生成可能增加模型费用。通过“目录”单独授权文件访问，修改和新建仍需逐次批准；2～4 个文件的联动提案可用 workspace_propose_batch 合并为一次审阅，任一目标变化或新建路径已存在时拒绝整体写入，写入中断可能保留隐藏临时 / 备份文件。撤销只阻止后续读取，已进入对话的文件内容仍会随上下文发送。</p>
      <p className="muted">在目录中点击“引用文件”，最多选择 4 个文件，内容合计不超过 16 KiB。发送时读取快照，正文与 SHA-256 随消息保存并发送给所选模型；文件之后的修改或权限撤销不会删除已有快照。草稿只保留路径，尚未发送时不会读取文件正文。</p>
      <p className="muted">分析助手使用当前模型，只接收显式任务文本及选定的文件快照；最多 4 个文件，附带文件时任务与文件内容合计限 16 KiB。它不继承历史或文件、计算、修改工具。已交付的快照会进入历史并用于恢复，撤销目录权限不会删除这些内容。每条用户消息最多一次，手动继续不会重置次数，全局最多同时两个；开启会增加模型调用，用量见对应分析结果。</p>
      <p className="muted">另行勾选“允许助手计算”后，独立助手可使用已有 Python / JavaScript 沙箱，默认三轮，可用“助手轮次”调整为 1～8 轮（含最终回答），不能继续委派、访问本机文件、写入或运行项目命令。每次计算沿用三秒及内存限制，与主助手共用执行名额；结果附上实际计算输出节选和错误状态，计算不等于项目测试通过。重新进入会话默认关闭此选项，未知发送重试保持原请求。</p>
      <p className="muted">“允许助手测试”绑定当前目录授权，默认关闭。主助手显式选择最多 12 个 JS / TS / JSON 文件和其中最多 3 个测试入口，单文件 64 KiB、合计 128 KiB；子助手只能运行交付时固定的快照，不能选择新文件或修改代码。文件正文仅保存在原生子会话供隔离执行，不自动全部注入模型；结果与诊断会进入对话。同一条委派可同时附带普通文件快照与固定测试快照，分别沿用 16 KiB 任务与文件总额及测试 128 KiB 限额，仍需各自的同意项；子助手会同时收到文件正文与测试清单 / 工具，代码片段可放入任务文本。授权撤销阻止新的快照交付，已交付副本在停止任务前仍可测试；结果针对捕获版本，不表示当前项目通过验证。子助手默认三轮，可用“助手轮次”调整为 1～8 轮，不安装依赖或执行项目命令；更换授权或重进会话需重新勾选。</p>
      <p className="muted">“允许助手脚本”绑定当前目录授权，默认关闭，可与“允许助手测试”分别启用。主助手可显式委派一个 JS / TS 入口脚本及最多 12 个本地导入 / 数据文件快照，入口不能是 .test 文件，参数最多 8 个、每个 200 字符、合计 1000 字符；子助手只能用无参数的 snapshot_run_script 请求并运行交付时固定的入口、参数和文件，用 snapshot_script_read 读取固定源码行窗口，不能改变入口、追加文件或传参。每次运行都需要在当前会话中单独人工批准，批准窗口展示固定入口、参数、源码与哈希；拒绝、停止或撤销授权会阻止执行，一次批准不会授权后续调用。执行沿用同时最多两个任务、3 秒、256 MiB Job、64 MiB 堆、离线且无写入 / 子进程 / Worker / 插件 / 网络的隔离环境，不挂载正式目录，不执行 Shell、npm、安装依赖或任意命令；结果只针对捕获版本，撤销授权阻止新的快照交付，已交付副本在恢复时继续使用且已保存结果不重复执行。子助手默认三轮，可用“助手轮次”调整；更换授权或重进会话需重新勾选。</p>
      <p className="muted">开启“项目技能”后，助手可发现 .agents/skills 下的技能名称，再按需读取 SKILL.md 及同一技能 references 下指定的非隐藏文本说明（md / txt / json / yaml / yml / csv，每份限 16 KiB）。名称限 64 个英文字母、数字、连字符或下划线，首字符为字母或数字。一次最多检查 20 个候选目录，达到上限会提示。不自动载入全部引用文件、安装依赖或执行脚本。载入内容进入对话并发送给模型，撤销权限不删除已有副本；重进会话或重新授权后需重新勾选。同时开启“分析助手”后，可显式委派最多 8 份已选技能文档快照，并可与文件快照、测试快照或两者一起委派；子助手只能按需读取这些已交付内容，不能发现或读取其他技能，也不获得目录权限；正文保存在子会话，结果附捕获路径与哈希。</p>
      <p className="muted">勾选“项目脚本”后，助手可请求运行一个明确选择的 JS / TS 入口脚本快照，并附带最多 12 个本地导入 / 数据文件。入口必须是所选文件之一，不能是 .test 测试入口；参数最多 8 个、每个 200 字符、合计 1000 字符。每次执行前都会弹出单独的人工审批，展示入口、参数、捕获源码与文件哈希；只有批准后才执行一次，拒绝、参数或源文件变化、撤销授权都会阻止执行。批准时可选择把当前入口、文件清单、参数与格式保存为本目录的固定脚本配置（最多 8 个，不保存源码）；发送下一条消息时选择一个配置后，助手只能通过 workspace_run_script_profile 请求运行该固定选择，仍会重新捕获当前文件并要求新的人工批准，可随时删除配置。固定离线 Node 执行，不读取项目 package.json，不执行 Shell、npm、安装依赖或任意可执行文件，也不挂载正式项目；.js / .ts 按所选 module / commonjs 运行，.mjs / .mts 与 .cjs / .cts 固定格式。沿用 3 秒、256 MiB Job 与 64 MiB 堆限制，写文件、子进程、Worker、插件与网络被拒绝，输出与退出码保持纯文本并最多保留 12 KiB。此功能不等于带依赖项目构建或完整 Shell 命令执行；源文件变化或撤销授权时不返回过期输出，重新进入会话或更换授权需重新勾选。</p>
      <p className="muted">“允许助手提案”需先启用助手测试，默认关闭。独立助手只能对捕获的 JS / TS 源码提出一处或最多八处同时精确替换，或在已有捕获源码的目录中建议新建一个 JS / TS 文件，不能修改测试入口或提议新目录；每处替换前后、新建内容各限 4000 字符，建议合计限 16 KiB，候选文件总数仍限 12 个 / 128 KiB。主助手转交修改建议时保留原文件哈希，版本变化会拒绝套用；新建建议转交 workspace_propose_create，附测试时把新路径加入原测试文件列表，同名路径已存在时拒绝。写入仍需现有差异审批；主助手另行开启“隔离测试”后，可在审批弹窗测试修改或新建提案。空参数快照测试仍使用原始内容；传入建议时只在固定副本中同时应用替换或临时加入新文件，不改变原快照、snapshot_read 或项目文件。候选内容哈希与建议匹配时才把测试结果关联到当前建议。</p>
      <p className="muted">生成期间退出后，未完成请求会在重启时恢复，可能再次调用模型；需要结束时请先停止生成。</p>
</div></details>
      {status?.running && <div className="chat-live">
        <p role="status">{status.phase === "compacting" ? "正在整理上下文..." : status.phase === "approval" ? status.scriptApproval?.status === "pending" ? "等待批准脚本执行..." : "等待批准文件修改..." : status.phase === "analyzing" ? "分析助手正在处理..." : status.phase === "testing" ? "正在隔离运行测试..." : status.phase === "scripting" ? "正在隔离运行脚本..." : status.phase === "checking" ? "正在检查语法..." : status.phase === "searching" ? "正在搜索文件..." : status.phase === "reading" ? "正在读取文件..." : status.phase === "computing" ? "正在计算..." : status.phase === "thinking" ? "正在思考..." : status.phase === "responding" ? "正在回复..." : "正在生成回复..."}
          {status.toolProgress && <span className="muted"> · 工具 {status.toolProgress.used} / {status.toolProgress.limit}</span>}</p>
        <ThinkingBlock text={status.partialThinking ?? ""} truncated={status.thinkingTruncated} />
        {status.partialText && <pre className="transcript-content">{status.partialText}</pre>}
      </div>}
      {!status?.running && status?.failureReason && <p role="status" className="muted">{status.failureReason === "aborted" ? "生成已停止，已产生的历史会保留。" : status.failureReason === "turn_limit" ? "已达到本轮工具轮次上限，可点击“继续上次生成”接着完成。" : "本轮未完成回复，请检查模型、凭据或网络后再发送。"}</p>}
      {(error || catalogError || modelError || statusError) && <div role="alert" className="error">{error || catalogError || modelError || statusError}</div>}
    </div>
  );
}
