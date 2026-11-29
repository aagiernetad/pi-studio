import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export type FileChange = { id: string; path: string; operation?: "edit" | "create"; status: "pending" | "applying" | "applied" | "rejected" | "failed" };
type Preview = FileChange & { before: string; after: string };
const labels = { pending: "待批准", applying: "写入中", applied: "已写入", rejected: "已拒绝", failed: "未完成，请检查文件与历史" };

function Diff({ before, after }: { before: string; after: string }) {
  const oldLines = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const newLines = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let start = 0, end = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  while (end < oldLines.length - start && end < newLines.length - start && oldLines[oldLines.length - 1 - end] === newLines[newLines.length - 1 - end]) end++;
  const lines = (values: string[], prefix: string) => values.map(line => prefix + line + (line.endsWith("\n") ? "" : "\n\\ 文件末尾无换行\n")).join("");
  return <pre className="file-diff" aria-label="文件差异"><span>{`@@ 原文件第 ${start + 1} 行起 @@\n`}{lines(oldLines.slice(Math.max(0, start - 3), start), " ")}</span>
    <span className="diff-removed">{lines(oldLines.slice(start, oldLines.length - end), "− ")}</span>
    <span className="diff-added">{lines(newLines.slice(start, newLines.length - end), "+ ")}</span>
    <span>{lines(oldLines.slice(oldLines.length - end, oldLines.length - end + 3), " ")}</span></pre>;
}

export default function ConversationFileChange({ conversationId, change, locked, onBusy, onChange }: {
  conversationId: number; change: FileChange; locked: boolean; onBusy: (busy: boolean) => void; onChange: (change: FileChange) => void;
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
  useEffect(() => { mounted.current = true; return () => {
    mounted.current = false; dialog.current?.close();
    if (working.current) onBusy(false);
  }; }, []);
  async function load() {
    const current = ++version.current;
    setLoading(true); setError("");
    try {
      const result = await invoke<Preview>("conversation_workspace_change", { input: { conversationId, changeId: change.id } });
      if (mounted.current && current === version.current && result.id === change.id) { setPreview(result); onChange(result); }
    } catch { if (mounted.current && current === version.current) setError("差异读取失败，请刷新；权限失效后需重新生成提案。"); }
    finally { if (mounted.current && current === version.current) setLoading(false); }
  }
  async function decide(approved: boolean) {
    if (working.current || locked || change.status !== "pending" || (approved && (!preview || loading))) return;
    working.current = true; setActing(true); setError(""); onBusy(true);
    try {
      const result = await invoke<{ change: FileChange }>("conversation_workspace_decide", { input: { conversationId, changeId: change.id, approved } });
      if (mounted.current && result.change.id === change.id) onChange(result.change);
    } catch {
      try {
        const result = await invoke<{ fileChange: FileChange | null }>("conversation_chat_status", { conversationId });
        if (mounted.current) {
          if (result.fileChange?.id === change.id) {
            onChange(result.fileChange);
            if (result.fileChange.status === "pending") setError("决定尚未确认，可重试同一提案。");
          } else setError("提案已失效，请检查最新历史。");
        }
      } catch { if (mounted.current) setError("决定结果尚未确认，请等待状态恢复；不要重复生成提案。"); }
    } finally { working.current = false; if (mounted.current) { setActing(false); onBusy(false); } }
  }
  return <div className="file-change" aria-label="文件修改提案">
    <span className="file-change-path" title={change.path}>{change.path}</span><span>{labels[change.status]}</span>
    <button ref={trigger} type="button" onClick={() => { dialog.current?.showModal(); if (!preview) void load(); }}>查看差异</button>
    <dialog ref={dialog} className="context-usage-dialog file-change-dialog" aria-label="审阅文件修改" onClose={() => trigger.current?.focus()}>
      <header><strong>{change.operation === "create" ? "新建 · " : ""}{change.path}</strong><button type="button" aria-label="关闭文件差异" onClick={() => dialog.current?.close()}>×</button></header>
      {loading && <p role="status">正在读取差异...</p>}
      {preview && <><Diff before={preview.before} after={preview.after} />
        <details className="chat-notes"><summary>完整文件</summary>{change.operation !== "create" && <><p>原内容</p><pre className="transcript-content">{preview.before}</pre></>}<p>{change.operation === "create" ? "新文件" : "修改后"}</p><pre className="transcript-content">{preview.after}</pre></details></>}
      <footer><span role="status">{labels[change.status]}</span><div className="provider-actions">
        {change.status === "pending" && <><button type="button" disabled={locked || acting} onClick={() => void decide(false)}>拒绝</button>
          <button type="button" className="primary" disabled={locked || acting || loading || !preview} onClick={() => void decide(true)}>批准并写入</button></>}
        {!preview && !loading && <button type="button" onClick={() => void load()}>刷新差异</button>}
      </div></footer>
      <p className="context-basis muted">{change.operation === "create" ? "仅新建此文件，同名路径已存在时拒绝写入。" : "仅替换此文件，原内容已变化时拒绝写入。"}写入开始后停止或撤销可能无法撤回。</p>
      {error && <p className="error" role="alert">{error}</p>}
    </dialog>
  </div>;
}
