import { LiveDoc, ResetEntry, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { compactionState } from "./compaction.js";

export const resumableReasons = new Set(["aborted", "model_error", "interrupted", "restart_limit", "no_model", "turn_limit"]);
type Phase = "waiting" | "thinking" | "responding" | "computing" | "reading" | "searching" | "checking" | "testing" | "scripting" | "analyzing" | "compacting" | "approval" | null;

/** Shared read projection; Durable remains the sole owner of execution state. */
export async function readChatState(tx: Tx, conversationId: ConversationId, fileChange: { status: string } | null, scriptApproval: { status: string } | null = null) {
  const latest = await tx.latestEntryId(conversationId);
  const contextReset = Boolean(latest && (await tx.entry(latest))?.kind === ResetEntry.kind);
  const live = await tx.doc(LiveDoc, conversationId);
  const content = live.run ? live.generation?.message?.content ?? [] : [];
  const compaction = await compactionState(tx, conversationId);
  let phase: Phase = live.run ? "waiting" : compaction?.status === "running" ? "compacting" : null;
  for (const item of content) {
    if (item.type === "thinking" && (item.thinking || item.redacted)) phase = "thinking";
    if (item.type === "text" && item.text) phase = "responding";
  }
  const pendingTool = live.tools?.find(tool => tool.status !== "done");
  if (live.run && pendingTool) phase = pendingTool.name === "update_plan" ? "responding" : pendingTool.name === "agent_analyze" ? "analyzing" : pendingTool.name === "workspace_test" ? "testing" : pendingTool.name === "workspace_run_script" ? "scripting" : pendingTool.name === "workspace_check" ? "checking" : pendingTool.name === "workspace_search" ? "searching" : pendingTool.name.startsWith("workspace_") || pendingTool.name.startsWith("skill_") ? "reading" : "computing";
  if (live.run && (fileChange?.status === "pending" || scriptApproval?.status === "pending")) phase = "approval";
  const activity = {
    conversationId, running: Boolean(live.run || compaction?.status === "running"), phase,
    failureReason: contextReset ? null : live.runFailure?.reason ?? null,
    canResume: !contextReset && !live.run && compaction?.status !== "running" && Boolean(live.runFailure && resumableReasons.has(live.runFailure.reason)),
  };
  return { activity, live, content, compaction, latest, contextReset };
}
