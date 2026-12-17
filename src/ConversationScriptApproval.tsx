import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export type ScriptApproval = {
  id: string; status: "pending" | "approved" | "rejected" | "expired"; origin: "project" | "assistant"; profileName?: string;
  entry: string; args: string[]; format: "module" | "commonjs"; files: { path: string; sha256: string }[];
};
type Preview = Omit<ScriptApproval, "files"> & { files: { path: string; sha256: string; text: string }[] };

type SavedProfile = { profile: { id: string; name: string; entry: string; args: string[]; format: "module" | "commonjs"; files: string[]; fileCount: number }; replacedProfileId?: string };

export default function ConversationScriptApproval({ conversationId, approval, profileNames, locked, onBusy, onChange }: {
  conversationId: number; approval: ScriptApproval; profileNames: string[]; locked: boolean; onBusy: (busy: boolean) => void;
  onChange: (approval: ScriptApproval, saved?: SavedProfile) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const working = useRef(false);
  const version = useRef(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [acting, setActing] = useState(false);
  const [error, setError] = useState("");
  const [saveProfile, setSaveProfile] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [replaceProfile, setReplaceProfile] = useState(false);
  const duplicateName = saveProfile && Boolean(saveName.trim()) && profileNames.some(name => name.toLocaleLowerCase() === saveName.trim().toLocaleLowerCase());
  useEffect(() => { setSaveProfile(false); setSaveName(""); setReplaceProfile(false); }, [approval.id]);
  useEffect(() => { mounted.current = true; return () => {
    mounted.current = false; dialog.current?.close();
    if (working.current) onBusy(false);
  }; }, []);
  async function load() {
    const current = ++version.current;
    setLoading(true); setError("");
    try {
      const result = await invoke<Preview>("conversation_workspace_command", { input: { conversationId, commandId: approval.id } });
      if (mounted.current && current === version.current && result.id === approval.id) setPreview(result);
    } catch { if (mounted.current && current === version.current) setError("脚本快照读取失败，请刷新；授权失效后不能批准执行。"); }
    finally { if (mounted.current && current === version.current) setLoading(false); }
  }
  async function decide(approved: boolean) {
    if (working.current || locked || acting || loading || approval.status !== "pending" || (approved && !preview)) return;
    working.current = true; setActing(true); setError(""); onBusy(true);
    try {
      const result = await invoke<{ approval: ScriptApproval } & Partial<SavedProfile>>("conversation_workspace_command_decide", { input: { conversationId, commandId: approval.id, approved,
        ...(approved && saveProfile && saveName.trim() ? { saveProfileName: saveName.trim(), ...(duplicateName && replaceProfile ? { replaceProfile: true } : {}) } : {}) } });
      if (mounted.current && result.approval.id === approval.id) onChange(result.approval, result.profile ? { profile: result.profile, ...(result.replacedProfileId ? { replacedProfileId: result.replacedProfileId } : {}) } : undefined);
    } catch {
      try {
        const result = await invoke<{ scriptApproval: ScriptApproval | null }>("conversation_chat_status", { conversationId });
        if (mounted.current) {
          if (result.scriptApproval?.id === approval.id) {
            onChange(result.scriptApproval);
            if (result.scriptApproval.status === "pending") setError("决定尚未确认，可重试同一审批。");
          } else setError("审批已失效，请检查最新历史。");
        }
      } catch { if (mounted.current) setError("决定结果尚未确认，请等待状态恢复；不要重复创建脚本执行。"); }
    } finally { working.current = false; if (mounted.current) { setActing(false); onBusy(false); } }
  }
  return <div className="script-approval" aria-label="脚本执行审批">
    <span className="script-approval-entry" title={approval.entry}>{approval.profileName ? `固定脚本 · ${approval.profileName}` : approval.origin === "assistant" ? "助手脚本" : "项目脚本"} · {approval.entry}</span><span>待批准</span>
    <button ref={trigger} type="button" onClick={() => { dialog.current?.showModal(); if (!preview) void load(); }}>查看脚本</button>
    <dialog ref={dialog} className="context-usage-dialog file-change-dialog script-approval-dialog" aria-label="审阅脚本执行" onClose={() => trigger.current?.focus()}>
      <header><strong>脚本执行审批 · {approval.origin === "assistant" ? "分析助手请求" : "主助手请求"}{approval.profileName ? ` · ${approval.profileName}` : ""}</strong><button type="button" aria-label="关闭脚本审批" onClick={() => dialog.current?.close()}>×</button></header>
      {loading && <p role="status">正在读取脚本快照...</p>}
      {preview && <div className="script-approval-preview">
        <dl>
          <div><dt>入口</dt><dd>{preview.entry}</dd></div>
          <div><dt>格式</dt><dd>{preview.format === "module" ? "ES module" : "CommonJS"}</dd></div>
        </dl>
        <p>参数：</p>
        <pre className="transcript-content" aria-label="脚本文本参数">{preview.args.length ? JSON.stringify(preview.args) : "无参数"}</pre>
        <p>文件快照（捕获版本）：</p>
        <pre className="transcript-content">{preview.files.map(file => `${file.path} · ${file.sha256}`).join("\n")}</pre>
        {preview.files.map(file => <details key={file.path} className="chat-notes" open={file.path === preview.entry}>
          <summary>{file.path}</summary><pre className="transcript-content">{file.text}</pre>
        </details>)}
      </div>}
      {preview && <div className="script-profile-save">
        <label className="appearance-checkbox"><input type="checkbox" checked={saveProfile} disabled={locked || acting} onChange={event => { setSaveProfile(event.target.checked); if (!event.target.checked) setReplaceProfile(false); }} />保存为固定脚本配置</label>
        {saveProfile && <label className="tool-rounds">配置名称
          <input aria-label="固定脚本配置名称" value={saveName} maxLength={40} disabled={locked || acting} placeholder="例如：生成报告" onChange={event => setSaveName(event.target.value)} />
        </label>}
        {duplicateName && <label className="appearance-checkbox"><input type="checkbox" checked={replaceProfile} disabled={locked || acting} onChange={event => setReplaceProfile(event.target.checked)} />同名配置另存为新版本（旧配置失效）</label>}
      </div>}
      <p className="context-basis muted">仅批准这一次固定快照执行：批准后会在隔离环境运行一次，不读取其他文件或依赖。拒绝、目录授权撤销或主助手脚本源文件变化都会阻止执行；每次新的脚本调用都需要重新批准。保存固定配置只保存入口、文件清单、参数与格式，不保存源码快照，也不免除后续每次人工批准；每个目录最多 8 个配置。同名另存会生成新配置 id 并使旧配置与旧消息中的配置选择失效，不能覆盖待审批的旧配置执行。</p>
      <footer><span role="status">{approval.status === "pending" ? "待批准" : approval.status === "approved" ? "已批准" : approval.status === "rejected" ? "已拒绝" : "已失效"}</span><div className="provider-actions">
        <button type="button" disabled={locked || acting || loading} onClick={() => void decide(false)}>拒绝</button>
        <button type="button" className="primary" disabled={locked || acting || loading || !preview || (saveProfile && !saveName.trim()) || (duplicateName && !replaceProfile)} onClick={() => void decide(true)}>批准并运行</button>
        {!preview && !loading && <button type="button" onClick={() => void load()}>刷新脚本</button>}
      </div></footer>
      {error && <p className="error" role="alert">{error}</p>}
    </dialog>
  </div>;
}
