import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import StudioIcon from "./StudioIcon";
import type { FileContext } from "./ConversationChat";

export type DirectoryState = {
  workspace: { id: string; name: string } | null;
  workspaceGrant: { id: string; workspaceId: string; name: string } | null;
};

export default function ConversationDirectory({ conversationId, state, disabled, locked, onBusy, onChange, fileContext, onFiles }: {
  conversationId: number; state: DirectoryState; disabled: boolean; locked: boolean;
  fileContext: FileContext | null; onFiles: (value: FileContext | null) => void;
  onBusy: (busy: boolean) => void; onChange: (state: DirectoryState) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const working = useRef(false);
  const [action, setAction] = useState("");
  const [error, setError] = useState("");
  const [browsing, setBrowsing] = useState(false);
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
      {state.workspaceGrant && state.workspaceGrant.workspaceId === state.workspace?.id && <>
        <button type="button" className="directory-file-toggle" disabled={disabled} onClick={() => setBrowsing(value => !value)}>{browsing ? "收起文件" : "引用文件"}</button>
        {browsing && <DirectoryFiles key={state.workspaceGrant.id} grant={state.workspaceGrant} disabled={disabled}
          selected={fileContext?.grantId === state.workspaceGrant.id ? fileContext.files : []}
          onSelect={files => onFiles(files.length ? { grantId: state.workspaceGrant!.id, files } : null)} />}
      </>}
      <p className="context-basis muted">切换或关闭工作目录会撤销所有会话授权；重启和分支会话需要重新授权。</p>
      {error && <p className="error" role="alert">{error}</p>}
    </dialog>
  </div>;
}

type Listing = { workspaceId: string; path: string; items: { name: string; path: string; kind: string; previewable: boolean }[]; truncated: boolean };
function DirectoryFiles({ grant, disabled, selected, onSelect }: {
  grant: NonNullable<DirectoryState["workspaceGrant"]>; disabled: boolean; selected: string[]; onSelect: (files: string[]) => void;
}) {
  const [path, setPath] = useState("");
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setListing(null); setError("");
    void invoke<Listing>("workspace_list", { input: { workspaceId: grant.workspaceId, path } }).then(result => {
      if (active && result.workspaceId === grant.workspaceId && result.path === path) setListing(result);
    }).catch(() => { if (active) setError("文件列表读取失败，请重试或重新授权目录。"); });
    return () => { active = false; };
  }, [grant.workspaceId, path, revision]);
  const current = listing?.path === path && listing.workspaceId === grant.workspaceId ? listing : null;
  return <section className="directory-files" aria-label="选择引用文件">
    <nav className="file-breadcrumb" aria-label="引用文件目录">
      <button type="button" disabled={disabled} onClick={() => setPath("")}>{grant.name}</button>
      {path.split("/").filter(Boolean).map((part, index, all) => <button type="button" disabled={disabled} key={index} onClick={() => setPath(all.slice(0, index + 1).join("/"))}>/ {part}</button>)}
    </nav>
    {!current && !error && <p role="status">正在读取文件列表...</p>}
    {error && <p role="alert" className="error">{error}<button type="button" disabled={disabled} onClick={() => setRevision(value => value + 1)}>重试文件列表</button></p>}
    <div className="directory-file-list">
      {current?.items.filter(item => !item.path.split("/").some(part => part.startsWith(".")) && item.kind !== "blocked").map(item => item.kind === "directory" ?
        <button type="button" key={item.path} disabled={disabled} onClick={() => setPath(item.path)}>▸ {item.name}</button> :
        <label key={item.path}><input type="checkbox" aria-label={`引用 ${item.path}`} checked={selected.includes(item.path)}
          disabled={disabled || !item.previewable || item.path.length > 240 || (!selected.includes(item.path) && selected.length >= 4)}
          onChange={event => onSelect(event.target.checked ? [...selected, item.path] : selected.filter(path => path !== item.path))} /><span>{item.name}</span></label>)}
    </div>
    {current?.truncated && <p className="muted">目录仅显示部分文件（最多 200 项）。</p>}
    <p className="context-basis muted">{selected.length} / 4 · 文件合计限 16 KiB，发送时读取。</p>
  </section>;
}
