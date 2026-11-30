import { CompactionTask, InboxDoc, LiveDoc, defineDoc, type Conversation, type ConversationId, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { RuntimeApplicationError } from "../protocol/errors.js";

// Only IPC admission links; task state, summaries and recovery belong to Durable.
const Requests = defineDoc<{ tasks: Record<string, number>; latest: number | null }>({
  kind: "studio.compaction-requests", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ tasks: {}, latest: null }), checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});
const requestKind = "studio.context-compact-request";

export async function clearCompactionNotice(tx: Tx, conversationId: ConversationId): Promise<void> {
  (await tx.doc(Requests, conversationId)).latest = null;
}

export async function priorCompaction(tx: Tx, conversationId: ConversationId, requestId: string) {
  const prior = await tx.submissionByRequest(conversationId, requestId);
  if (!prior) return undefined;
  const entry = prior.entry ? await tx.entry(prior.entry) : undefined;
  if (prior.type !== "write" || entry?.kind !== requestKind) throw new RuntimeApplicationError("REQUEST_ID_CONFLICT", "Request id belongs to another operation.");
  const taskId = (await tx.doc(Requests, conversationId)).tasks[requestId];
  if (!taskId) throw new Error("Compaction admission is inconsistent.");
  return { taskId, submissionId: prior.id };
}

export async function requireIdle(tx: Tx, conversationId: ConversationId): Promise<void> {
  const live = await tx.doc(LiveDoc, conversationId);
  const inbox = await tx.doc(InboxDoc, conversationId);
  if (live.run || live.compactions?.length || inbox.items.length) throw new RuntimeApplicationError("CONVERSATION_BUSY", "Conversation is busy.");
}

export async function admitCompaction(tx: Tx, conversation: Conversation, requestId: string) {
  // compact() has no transaction/requestId overload in 1.5.0. Atomically admit its exported native task and status.
  const marker = await conversation.submit(tx, { type: "write", requestId, entry: { kind: requestKind } });
  const taskId = await tx.createTask(CompactionTask, { reason: "manual" }, { conversationId: conversation.id, ownership: { kind: "conversation" }, background: false });
  const live = await tx.doc(LiveDoc, conversation.id);
  live.compactions = [{ taskId, trigger: "manual", blocking: false, attempt: 1 }];
  const requests = await tx.doc(Requests, conversation.id);
  requests.tasks[requestId] = taskId;
  requests.latest = taskId;
  return { taskId, submissionId: marker };
}

export async function compactionState(tx: Tx, conversationId: ConversationId) {
  const latest = (await tx.doc(Requests, conversationId)).latest;
  if (!latest) return null;
  const task = await tx.task(latest as TaskId);
  if (!task) return null;
  let status: "running" | "completed" | "unchanged" | "stopped" | "failed" = "running";
  if (task.state.status === "terminal") {
    const outcome = task.state.outcome;
    status = outcome.status === "aborted" ? "stopped" : "failed";
    if (outcome.status === "completed") {
      const placed = await tx.submissionByRequest(conversationId, `compaction:${latest}`);
      status = placed?.status === "queued" || placed?.status === "placed" ? "running" : placed?.status === "done" ? "completed" : placed ? "failed" : "unchanged";
    }
  }
  return { taskId: latest, status };
}
