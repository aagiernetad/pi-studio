import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import StudioIcon from "./StudioIcon";

export type DirectoryState = {
  workspace: { id: string; name: string } | null;
  workspaceGrant: { id: string; workspaceId: string; name: string } | null;
};

export default function ConversationDirectory({ conversationId, state, disabled, locked, onBusy, onChange }: {
  conversationId: number; state: DirectoryState; disabled: boolean; locked: boolean;
  onBusy: (busy: boolean) => void; onChange: (state: DirectoryState) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const working = useRef(false);
  const [action, setAction] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; dialog.current?.close(); }; }, []);
  async function change(next: "choose" | "authorize" | "revoke") {
    if (working.current || locked || (disabled && next !== "revoke")) return;
    working.current = true; setAction(next); setError(""); onBusy(true);
    try {
      if (next === "choose") {
        const result = await invoke<{ cancelled?: boolean; workspace?: DirectoryState["workspace"] }>("workspace_choose");
        if (mounted.current && !result.cancelled && result.workspace) onChange({ workspace: result.workspace, workspaceGrant: null });
      } else if (next === "authorize" && state.workspace) {
        const result = await invoke<{ grant: DirectoryState["workspaceGrant"] }>("conversation_workspace_authorize", {
          input: { conversationId, workspaceId: state.workspace.id },
        });
        if (mounted.current && result.grant?.workspaceId === state.workspace.id) onChange({ ...state, workspaceGrant: result.grant });
      } else if (next === "revoke" && state.workspaceGrant) {
        await invoke("conversation_workspace_revoke", { input: { conversationId, grantId: state.workspaceGrant.id } });
        if (mounted.current) onChange({ ...state, workspaceGrant: null });
      }
    } catch {
      // Lost replies are reconciled with the authoritative conversation snapshot.
      try {
        const result = await invoke<DirectoryState>("conversation_chat_status", { conversationId });
        if (mounted.current) {
          onChange({ workspace: result.workspace ?? null, workspaceGrant: result.workspaceGrant ?? null });
          if (!((next === "authorize" && result.workspaceGrant?.workspaceId === state.workspace?.id) ||
            (next === "revoke" && !result.workspaceGrant) || (next === "choose" && result.workspace?.id !== state.workspace?.id))) {
            setError("操作未完成，请检查目录状态后重试。");
          }
        }
      } catch { if (mounted.current) setError("目录权限尚未确认，请等待状态恢复后再操作。"); }
    } finally {
      working.current = false;
      if (mounted.current) { setAction(""); onBusy(false); }
    }
  }
  return <div className="directory-access">
    <button ref={trigger} type="button" className="context-usage-trigger" aria-haspopup="dialog" aria-label="会话目录权限"
      title={state.workspaceGrant ? `已授权：${state.workspaceGrant.name}` : "目录未授权"} onClick={() => dialog.current?.showModal()}>
      <StudioIcon name="workspace" /><span>{state.workspaceGrant ? "目录已授权" : "目录"}</span>
    </button>
    <dialog ref={dialog} className="context-usage-dialog directory-dialog" aria-label="会话目录权限"
      onClose={() => trigger.current?.focus()} onClick={event => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.current?.close();
      }}>
      <header><strong>会话目录</strong><button type="button" aria-label="关闭目录权限" onClick={() => dialog.current?.close()}>×</button></header>
      <p className="context-model">{state.workspace?.name ?? "尚未选择目录"}</p>
      <p>授权后，助手可读取目录内的非隐藏文本，并将内容写入对话、发送给模型服务商。撤销不会删除已有内容。</p>
      <p>文件修改需逐次查看差异并批准，读取授权不会自动允许写入。</p>
      <div className="provider-actions">
        <button type="button" disabled={disabled || action !== ""} onClick={() => void change("choose")}>{action === "choose" ? "选择中..." : state.workspace ? "切换目录" : "选择目录"}</button>
        {state.workspaceGrant ? <button type="button" disabled={locked || action !== ""} onClick={() => void change("revoke")}>{action === "revoke" ? "撤销中..." : "撤销授权"}</button> :
          <button type="button" className="primary" disabled={disabled || action !== "" || !state.workspace} onClick={() => void change("authorize")}>{action === "authorize" ? "授权中..." : "授权只读访问"}</button>}
      </div>
      <p className="context-basis muted">切换或关闭工作目录会撤销所有会话授权；重启和分支会话需要重新授权。</p>
      {error && <p className="error" role="alert">{error}</p>}
    </dialog>
  </div>;
}
