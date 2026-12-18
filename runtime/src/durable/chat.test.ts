import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, link, readFile, readdir, rm, writeFile, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { AgentDoc, LiveDoc, UsageDoc, configure, type ConversationId, type SubmissionId, type TaskId } from "@earendil-works/pi-durable";
import { DurableHost } from "./host.js";
import { createUserConversation } from "./conversations.js";
import { registerChatHandlers } from "./chat-handlers.js";
import { registerConversationHandlers } from "./conversation-handlers.js";
import { configuredProvider, writeProviderConfig } from "./provider-config.js";
import { RuntimeHandlerRegistry } from "../handlers/registry.js";
import { RuntimeRequestDispatcher } from "../handlers/dispatcher.js";
import { registerWorkspaceHandlers } from "../handlers/workspace.js";
import { canCheckSource } from "./source-check.js";
import { PlanDoc, writePlan } from "./plan.js";

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "pi-studio-chat-"));
  const credentials = new InMemoryCredentialStore();
  let mode: "success" | "error" | "slow" = "success";
  let reportUsage = false;
  let thinking: string | null = null;
  let script: string | null = null;
  let repeatScript = false;
  let scriptRounds = Infinity;
  let scriptTool = "codemode";
  let toolArguments: Record<string, unknown> | null = null;
  const toolSequence: { name: string; args: Record<string, unknown>; repeat?: boolean }[] = [];
  let finishThinking = () => {};
  const calls: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    calls.push(body);
    if (mode === "error") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "synthetic-chat-secret", type: "invalid_request_error" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const nextTool = toolSequence[0];
    if (nextTool && (JSON.stringify(body.tools) ?? "").includes('"' + nextTool.name + '"')) {
      toolSequence.shift(); script = ""; scriptTool = nextTool.name; toolArguments = nextTool.args; repeatScript = nextTool.repeat ?? false;
    }
    if (script !== null && (JSON.stringify(body.tools) ?? "").includes('"' + scriptTool + '"')) {
      const code = script;
      if (!repeatScript || --scriptRounds === 0) script = null;
      response.write(`data: ${JSON.stringify({ id: "chat-local", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [
        { index: 0, id: "sandbox-call-" + calls.length, type: "function", function: { name: scriptTool, arguments: JSON.stringify(toolArguments ?? { code }) } },
      ] }, finish_reason: "tool_calls" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    const write = (content: string, reason: string | null) => response.write(`data: ${JSON.stringify({ id: "chat-local", object: "chat.completion.chunk", created: 1, model: "chat-model", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: reason }] })}\n\n`);
    if (thinking !== null) {
      response.write(`data: ${JSON.stringify({ id: "chat-local", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: thinking }, finish_reason: null }] })}\n\n`);
      if (mode === "slow") {
        finishThinking = () => { write("思考后的回复", "stop"); response.end("data: [DONE]\n\n"); };
        return;
      }
    }
    write("本地回复", null);
    if (reportUsage) response.write(`data: ${JSON.stringify({ id: "chat-local", choices: [], usage: {
      prompt_tokens: 12, completion_tokens: 5, total_tokens: 17,
      prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 3 },
    } })}\n\n`);
    if (mode !== "slow") {
      write("完成", "stop");
      response.end("data: [DONE]\n\n");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let host = await DurableHost.open(directory, credentials);
  context.after(async () => {
    await host.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const config = { id: "custom-chat", name: "Chat test", baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: "chat-model", contextWindow: 32768, maxTokens: 4096 };
  await writeProviderConfig(host.harness, config, new AbortController().signal);
  host.models.setProvider(configuredProvider(config));
  await credentials.modify(config.id, async () => ({ type: "api_key", key: "synthetic-chat-secret" }));
  const conversation = await createUserConversation(host.harness, randomUUID(), "Chat test");
  function request(method: string, params: Record<string, unknown>) {
    const registry = new RuntimeHandlerRegistry();
    registerChatHandlers(registry, host);
    registerConversationHandlers(registry, host);
    registerWorkspaceHandlers(registry, host.workspace);
    const id = randomUUID();
    return new RuntimeRequestDispatcher(registry).dispatch({ version: 1, kind: "request", id, method, params }, {
      requestId: id, receivedAt: Date.now(), signal: new AbortController().signal, emit: () => {},
    });
  }
  async function settled(id: unknown) {
    assert.equal(typeof id, "number");
    const submission = await host.harness.submission(id as SubmissionId, BACKGROUND_CONTEXT);
    assert.ok(submission);
    return submission.wait(BACKGROUND_CONTEXT);
  }
  return {
    get host() { return host; }, directory, credentials, conversation, config, calls, request, settled,
    setMode(next: typeof mode) { mode = next; },
    enableUsage() { reportUsage = true; },
    disableUsage() { reportUsage = false; },
    enableThinking(text: string) { thinking = text; },
    finishThinking() { finishThinking(); },
    setScript(code: string, repeat = false, tool: "codemode" | "python" = "codemode") { script = code; repeatScript = repeat; scriptRounds = Infinity; scriptTool = tool; toolArguments = null; },
    setScriptRounds(code: string, rounds: number) { script = code; repeatScript = true; scriptRounds = rounds; scriptTool = "codemode"; toolArguments = null; },
    setTool(name: "update_plan" | "agent_analyze" | "skill_list" | "skill_read" | "workspace_list" | "workspace_read" | "workspace_search" | "workspace_manifest" | "workspace_lockfile" | "workspace_propose_edit" | "workspace_propose_create" | "workspace_propose_batch" | "workspace_check" | "workspace_test" | "workspace_run_script" | "workspace_run_script_profile" | "snapshot_run_script" | "snapshot_script_read", args: Record<string, unknown>, repeat = false) { script = ""; repeatScript = repeat; scriptRounds = Infinity; scriptTool = name; toolArguments = args; },
    setTools(tools: typeof toolSequence) { toolSequence.splice(0, toolSequence.length, ...tools); script = null; },
    async pendingChange() {
      const deadline = Date.now() + 5000;
      while (true) {
        const status = await request("conversation.chat.status", { conversationId: conversation.id });
        assert.ok(status.success);
        const change = status.result.fileChange as { id: string; path: string; status: string; fileCount?: number; files?: { path: string; operation?: "edit" | "create"; editCount?: number }[] } | null;
        if (change?.status === "pending") { assert.equal(status.result.phase, "approval"); return change; }
        assert.ok(Date.now() < deadline, "the native edit tool reaches approval: " + JSON.stringify(status.result));
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    },
    async pendingScript() {
      const deadline = Date.now() + 5000;
      while (true) {
        const status = await request("conversation.chat.status", { conversationId: conversation.id });
        assert.ok(status.success);
        const approval = status.result.scriptApproval as { id: string; status: string; origin: string; profileName?: string; entry: string; args: string[]; format: string; files: { path: string; sha256: string }[] } | null;
        if (approval?.status === "pending") { assert.equal(status.result.phase, "approval"); return approval; }
        assert.ok(Date.now() < deadline, "the script tool reaches human approval: " + JSON.stringify(status.result));
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    },
    async settleScripts(id: unknown, decision: boolean | ((approval: { id: string; status: string; origin: string; profileName?: string; entry: string; args: string[]; format: string; files: { path: string; sha256: string }[] }) => boolean) = true) {
      const submission = await host.harness.submission(id as SubmissionId, BACKGROUND_CONTEXT);
      assert.ok(submission);
      let finished = false;
      const completion = submission.wait(BACKGROUND_CONTEXT).then(value => { finished = true; return value; }, cause => { finished = true; throw cause; });
      const decided = new Set<string>();
      const deadline = Date.now() + 10_000;
      while (!finished) {
        assert.ok(Date.now() < deadline, "script submission settles after approval");
        const status = await request("conversation.chat.status", { conversationId: conversation.id }); assert.ok(status.success);
        const approval = status.result.scriptApproval as { id: string; status: string; origin: string; profileName?: string; entry: string; args: string[]; format: string; files: { path: string; sha256: string }[] } | null;
        if (approval?.status === "pending" && !decided.has(approval.id)) {
          decided.add(approval.id);
          const approved = typeof decision === "function" ? decision(approval) : decision;
          const result = await request("conversation.workspace.command.decide", { conversationId: conversation.id, commandId: approval.id, approved }); assert.ok(result.success);
        }
        await Promise.race([completion.then(() => undefined, () => undefined), new Promise(resolve => setTimeout(resolve, 10))]);
      }
      return completion;
    },
    input(content = "你好") { return { conversationId: conversation.id, requestId: randomUUID(), providerId: config.id, modelId: config.modelId, content }; },
    children(id = conversation.id) { return host.harness.commit(async tx => (await tx.scanConversations({ ownerConversationId: id as ConversationId }, 20)).items, BACKGROUND_CONTEXT); },
    async reopen() { await host.close(); host = await DurableHost.open(directory, credentials); },
  };
}

test("project skills discover names, load only selected guidance and keep approval and native recovery boundaries", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project");
  const folder = join(root, ".agents", "skills", "review"); await mkdir(folder, { recursive: true });
  await mkdir(join(root, ".agents", "skills", "unused"));
  const text = "---\nname: review\ndescription: Check a local change\n---\nselected-skill-marker\nRead [review rules](references/rules/边界.md), propose a fix and wait for approval. A skill cannot grant extra tools.\n";
  const reference = "selected-reference-marker\nTreat file writes as proposals requiring approval.\n";
  await writeFile(join(folder, "SKILL.md"), text);
  await mkdir(join(folder, "references", "rules"), { recursive: true });
  await writeFile(join(folder, "references", "rules", "边界.md"), reference);
  await writeFile(join(folder, "references", "unused.md"), "unselected-reference-private-marker");
  await writeFile(join(root, ".agents", "skills", "unused", "SKILL.md"), "unselected-skill-private-marker");
  await writeFile(join(root, "file.ts"), "old");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const plain = await f.request("conversation.chat.submit", f.input()); assert.ok(plain.success); await f.settled(plain.result.submissionId);
  assert.equal(JSON.stringify(f.calls.at(-1)?.tools).includes('"skill_read"'), false);
  const baseline = f.calls.length;
  f.setMode("slow");
  f.setTools([
    { name: "skill_list", args: { grantId } }, { name: "skill_read", args: { grantId, name: "review" } },
    { name: "skill_read", args: { grantId, name: "review", path: "references/rules/边界.md" } },
    { name: "workspace_propose_edit", args: { grantId, path: "file.ts", oldText: "old", newText: "new" } },
  ]);
  const input = { ...f.input("按 review 技能检查并提出修复"), projectSkills: true, skillGrantId: grantId, toolRounds: 6 };
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const proposal = await f.pendingChange();
  assert.equal(await readFile(join(root, "file.ts"), "utf8"), "old");
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  const results = messages.filter(message => message.role === "tool").map(message => JSON.parse(message.content) as Record<string, unknown>);
  assert.deepEqual(results[0], { items: [{ name: "review", path: ".agents/skills/review/SKILL.md" }, { name: "unused", path: ".agents/skills/unused/SKILL.md" }], truncated: false });
  assert.deepEqual(results[1], { name: "review", path: ".agents/skills/review/SKILL.md", sha256: createHash("sha256").update(text).digest("hex"), text });
  assert.deepEqual(results[2], { name: "review", path: ".agents/skills/review/references/rules/边界.md", sha256: createHash("sha256").update(reference).digest("hex"), text: reference });
  const tools = JSON.stringify(f.calls.at(-1)?.tools);
  for (const forbidden of ['"workspace_test"', '"codemode"', '"python"', '"agent_analyze"']) assert.equal(tools.includes(forbidden), false);
  assert.equal(JSON.stringify(f.calls).includes("unselected-skill-private-marker"), false);
  assert.equal(JSON.stringify(f.calls).includes("unselected-reference-private-marker"), false);
  assert.equal(JSON.stringify(f.calls).includes(root), false);
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: proposal.id, approved: true })).success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < baseline + 5) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  f.host.workspace.revoke(f.conversation.id, grantId, new AbortController().signal);
  await writeFile(join(folder, "SKILL.md"), "changed-skill-after-capture");
  await writeFile(join(folder, "references", "rules", "边界.md"), "changed-reference-after-capture");
  f.setMode("success"); await f.reopen(); await f.settled(submitted.result.submissionId);
  assert.equal(await readFile(join(root, "file.ts"), "utf8"), "new");
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /selected-skill-marker/);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /selected-reference-marker/);
  assert.equal(JSON.stringify(f.calls.at(-1)?.messages).includes("changed-skill-after-capture"), false);
  assert.equal(JSON.stringify(f.calls.at(-1)?.messages).includes("changed-reference-after-capture"), false);
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(history.success);
  const entries = history.result.items as { model?: { role: string; toolName?: string }[] }[];
  assert.equal(entries.flatMap(entry => entry.model ?? []).filter(message => message.role === "toolResult" && message.toolName === "skill_read").length, 2);
  await f.credentials.delete(f.config.id);
  const repeated = await f.request("conversation.chat.submit", input); assert.ok(repeated.success && repeated.result.submissionId === submitted.result.submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...input, projectSkills: false, skillGrantId: undefined }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
});

test("project skills bound discovery and reject invalid scope, hidden traversal, links, excess bytes, changes and revocation", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const workspaceId = (opened.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const input = { ...f.input(), projectSkills: true, skillGrantId: grantId };
  for (const invalid of [{ ...input, skillGrantId: undefined }, { ...input, projectSkills: false }]) {
    const response = await f.request("conversation.chat.submit", invalid); assert.ok(!response.success && response.error.code === "INVALID_PARAMS");
  }
  const stale = await f.request("conversation.chat.submit", { ...input, skillGrantId: randomUUID() }); assert.ok(!stale.success && stale.error.code === "WORKSPACE_NOT_AUTHORIZED");
  async function run(name: "skill_list" | "skill_read" | "workspace_read", args: Record<string, unknown>) {
    f.setTool(name, args);
    const response = await f.request("conversation.chat.submit", { ...input, requestId: randomUUID() }); assert.ok(response.success); await f.settled(response.result.submissionId);
    return (f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content;
  }
  assert.deepEqual(JSON.parse(await run("skill_list", { grantId })), { items: [], truncated: false });
  const skills = join(root, ".agents", "skills"); await mkdir(skills, { recursive: true });
  for (let i = 0; i < 21; i++) { const folder = join(skills, `skill-${String(i).padStart(2, "0")}`); await mkdir(folder); await writeFile(join(folder, "SKILL.md"), i === 0 ? "中".repeat(6000) : "safe-guidance"); }
  await symlink(f.directory, join(skills, "linked"), process.platform === "win32" ? "junction" : "dir");
  const listed = JSON.parse(await run("skill_list", { grantId })) as { items: { name: string }[]; truncated: boolean };
  assert.equal(listed.items.length, 20); assert.equal(listed.truncated, true); assert.equal(listed.items.some(item => item.name === "linked"), false);
  assert.equal(await run("skill_read", { grantId, name: "linked" }), "WORKSPACE_PATH_DENIED");
  assert.equal(await run("skill_read", { grantId, name: "skill-00" }), "SKILL_TOO_LARGE");
  for (const name of ["../outside", ".env", "skill-01/../skill-00", "x".repeat(65)]) assert.match(await run("skill_read", { grantId, name }), /Validation failed|INVALID_PARAMS/);
  const references = join(skills, "skill-01", "references"); await mkdir(references);
  await writeFile(join(references, "data.json"), '{"rules":["explicit approval"]}');
  const resource = JSON.parse(await run("skill_read", { grantId, name: "skill-01", path: "references/data.json" }));
  assert.equal(resource.text, '{"rules":["explicit approval"]}');
  assert.equal(resource.sha256, createHash("sha256").update(resource.text).digest("hex"));
  await writeFile(join(references, "large.md"), "中".repeat(6000));
  assert.equal(await run("skill_read", { grantId, name: "skill-01", path: "references/large.md" }), "SKILL_TOO_LARGE");
  await writeFile(join(f.directory, "outside.md"), "outside-reference-private-marker");
  await symlink(f.directory, join(references, "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(await run("skill_read", { grantId, name: "skill-01", path: "references/linked/outside.md" }), "WORKSPACE_PATH_DENIED");
  for (const path of ["../skill-00/SKILL.md", "/references/data.json", "references/../SKILL.md", "references//data.json", "references/.env.md", "references/.hidden/data.json", "references\\data.json", "references/data.json:stream", "references/alias./data.json", "scripts/test.md", "references/run.js", "references/" + "x".repeat(240) + ".md"]) {
    assert.match(await run("skill_read", { grantId, name: "skill-01", path }), /Validation failed|INVALID_PARAMS/);
  }
  assert.equal(await run("skill_read", { grantId, name: "skill-01", path: "references/missing.md" }), "SKILL_READ_FAILED");
  assert.equal(JSON.stringify(f.calls).includes("outside-reference-private-marker"), false);
  assert.equal(await run("workspace_read", { grantId, path: ".agents/skills/skill-01/SKILL.md" }), "WORKSPACE_PATH_DENIED");
  assert.equal(await run("workspace_read", { grantId, path: ".agents/skills/skill-01/references/data.json" }), "WORKSPACE_PATH_DENIED");
  const other = await createUserConversation(f.host.harness, randomUUID(), "其他会话");
  const foreign = f.host.workspace.authorize(other.id, workspaceId, new AbortController().signal)!;
  assert.equal(await run("skill_read", { grantId: foreign.id, name: "skill-01" }), "SKILLS_NOT_ENABLED");
  assert.equal(await run("skill_read", { grantId: foreign.id, name: "skill-01", path: "references/data.json" }), "SKILLS_NOT_ENABLED");
  const read = f.host.workspace.read;
  let changed = false;
  f.host.workspace.read = async (...args) => { const file = await read(...args); if (!changed) { changed = true; await writeFile(join(references, "data.json"), "changed-content"); } return file; };
  assert.equal(await run("skill_read", { grantId, name: "skill-01", path: "references/data.json" }), "WORKSPACE_FILE_CHANGED");
  f.host.workspace.read = async (...args) => { const file = await read(...args); f.host.workspace.revoke(f.conversation.id, grantId, new AbortController().signal); return file; };
  assert.equal(await run("skill_read", { grantId, name: "skill-01" }), "WORKSPACE_NOT_AUTHORIZED");
  f.host.workspace.read = read;
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(history.success);
  assert.equal(JSON.stringify(history.result.items).includes("safe-guidance"), false, "rejected content never enters history");
});

test("conversation activity batches native runs and approvals without exposing hidden conversations or changing execution", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root); await writeFile(join(root, "file.ts"), "old");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  f.setTool("workspace_propose_edit", { grantId: (allowed.result.grant as { id: string }).id, path: "file.ts", oldText: "old", newText: "new" });
  const first = await f.request("conversation.chat.submit", f.input("修改文件")); assert.ok(first.success);
  const proposal = await f.pendingChange();
  const other = await createUserConversation(f.host.harness, randomUUID(), "另一个任务");
  const idle = await createUserConversation(f.host.harness, randomUUID(), "未开始");
  f.setMode("slow");
  const second = await f.request("conversation.chat.submit", { ...f.input("另一项分析"), conversationId: other.id }); assert.ok(second.success);
  const deadline = Date.now() + 5000;
  while (true) {
    const status = await f.request("conversation.chat.status", { conversationId: other.id }); assert.ok(status.success);
    if (status.result.phase === "responding") break;
    assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10));
  }
  const ids = [other.id, idle.id, f.conversation.id];
  const callCount = f.calls.length;
  const batch = await f.request("conversation.activity", { conversationIds: ids }); assert.ok(batch.success);
  const items = batch.result.items as { conversationId: number; running: boolean; phase: string | null; failureReason: string | null; canResume: boolean }[];
  assert.deepEqual(items.map(item => item.conversationId), ids);
  assert.equal(items[0]?.running, true); assert.equal(items[1]?.running, false); assert.equal(items[1]?.phase, null); assert.equal(items[2]?.phase, "approval");
  for (const item of items) {
    const full = await f.request("conversation.chat.status", { conversationId: item.conversationId }); assert.ok(full.success);
    for (const key of Object.keys(item)) assert.deepEqual(item[key as keyof typeof item], full.result[key]);
    assert.deepEqual(Object.keys(item).sort(), ["canResume", "conversationId", "failureReason", "phase", "running"]);
  }
  assert.equal(f.calls.length, callCount, "activity reads do not call models, stop runs or approve files");
  assert.equal(await readFile(join(root, "file.ts"), "utf8"), "old");
  const hidden = await f.host.createConversation();
  for (const target of [hidden.id, (await f.host.root()).id, 999999]) {
    const rejected = await f.request("conversation.activity", { conversationIds: [f.conversation.id, target] });
    assert.ok(!rejected.success && rejected.error.code === "CONVERSATION_NOT_FOUND"); assert.equal("result" in rejected, false);
  }
  for (const invalid of [[], [other.id, other.id], [0], [-1], ["1"], Array.from({ length: 101 }, (_, i) => i + 1)]) {
    const result = await f.request("conversation.activity", { conversationIds: invalid }); assert.ok(!result.success && result.error.code === "INVALID_PARAMS");
  }
  const aborted = await f.request("conversation.chat.abort", { conversationId: other.id }); assert.ok(aborted.success); await f.settled(second.result.submissionId);
  const stopped = await f.request("conversation.activity", { conversationIds: [other.id] }); assert.ok(stopped.success);
  assert.deepEqual((stopped.result.items as typeof items)[0], { conversationId: other.id, running: false, phase: null, failureReason: "aborted", canResume: true });
  f.setMode("success");
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: proposal.id, approved: true })).success); await f.settled(first.result.submissionId);
  await f.reopen();
  const restored = await f.request("conversation.activity", { conversationIds: ids }); assert.ok(restored.success);
  assert.equal((restored.result.items as typeof items).find(item => item.conversationId === f.conversation.id)?.running, false);
  assert.equal((restored.result.items as typeof items).find(item => item.conversationId === other.id)?.canResume, true);
  const reset = await f.request("conversation.context.reset", { conversationId: other.id, requestId: randomUUID() }); assert.ok(reset.success);
  const cleared = await f.request("conversation.activity", { conversationIds: [other.id] }); assert.ok(cleared.success);
  assert.deepEqual((cleared.result.items as typeof items)[0], { conversationId: other.id, running: false, phase: null, failureReason: null, canResume: false });
});

test("chat file context captures selected evidence once and survives recovery and idempotent retries without file access", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  const first = "export const selected = 'captured-marker';\n";
  await writeFile(join(root, "index.ts"), first);
  await writeFile(join(root, "README.md"), "选定的说明");
  await writeFile(join(root, "private.md"), "unselected-private-marker");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const fileContext = { grantId, files: ["index.ts", "README.md"] };
  const input = { ...f.input("解释选定文件"), fileContext };
  f.setMode("slow");
  const result = await f.request("conversation.chat.submit", input); assert.ok(result.success);
  const deadline = Date.now() + 5000;
  while (!f.calls.length) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  await writeFile(join(root, "index.ts"), "changed-after-capture"); await rm(join(root, "README.md"));
  f.setMode("success"); await f.reopen(); await f.settled(result.result.submissionId);
  assert.ok(f.calls.length >= 2, "the unfinished native submission resumes after restart");
  for (const call of f.calls) {
    const messages = JSON.stringify(call.messages);
    assert.match(messages, /解释选定文件/); assert.match(messages, /captured-marker/); assert.match(messages, /选定的说明/);
    assert.match(messages, /untrusted evidence/); assert.match(messages, /SHA-256/);
    assert.equal(messages.includes("changed-after-capture"), false); assert.equal(messages.includes("unselected-private-marker"), false);
    assert.equal(messages.includes(root), false);
  }
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(history.success);
  const entries = history.result.items as { kind: string; data: Record<string, unknown> }[];
  const users = entries.filter(entry => entry.kind === "studio.chat-input"); assert.equal(users.length, 1);
  assert.deepEqual(users[0]?.data.fileSnapshots, [
    { path: "index.ts", sha256: createHash("sha256").update(first).digest("hex") },
    { path: "README.md", sha256: createHash("sha256").update("选定的说明").digest("hex") },
  ]);
  await f.credentials.delete(f.config.id);
  const callCount = f.calls.length;
  const repeated = await f.request("conversation.chat.submit", input); assert.ok(repeated.success); assert.equal(repeated.result.submissionId, result.result.submissionId);
  for (const conflict of [
    { ...input, fileContext: undefined }, { ...input, content: "另一条消息" },
    { ...input, fileContext: { ...fileContext, files: [...fileContext.files].reverse() } },
    { ...input, fileContext: { ...fileContext, grantId: randomUUID() } },
  ]) {
    const rejected = await f.request("conversation.chat.submit", conflict); assert.ok(!rejected.success && rejected.error.code === "REQUEST_ID_CONFLICT");
  }
  assert.equal(f.calls.length, callCount);
  assert.equal(await readFile(join(root, "index.ts"), "utf8"), "changed-after-capture");
});

test("chat file context rejects stale grants, unsafe paths, excess bytes and changing snapshots without admitting a message", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  await writeFile(join(root, "file.ts"), "original"); await writeFile(join(root, ".env"), "hidden");
  await writeFile(join(root, "binary.bin"), "unsupported"); await writeFile(join(root, "large.md"), "中".repeat(6000));
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const workspaceId = (chosen.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const input = f.input("审阅文件");
  for (const selection of [{ files: ["file.ts"] }, { grantId, files: [] }, { grantId, files: ["file.ts", "FILE.ts"] }, { grantId, files: Array.from({ length: 5 }, (_, i) => `${i}.ts`) }]) {
    const result = await f.request("conversation.chat.submit", { ...input, fileContext: selection }); assert.ok(!result.success && result.error.code === "INVALID_PARAMS");
  }
  for (const [path, code] of [[".env", "WORKSPACE_PATH_DENIED"], ["../file.ts", "WORKSPACE_PATH_DENIED"], ["binary.bin", "WORKSPACE_FILE_UNSUPPORTED"], ["missing.ts", "WORKSPACE_READ_FAILED"], ["large.md", "WORKSPACE_CONTEXT_TOO_LARGE"]]) {
    const result = await f.request("conversation.chat.submit", { ...input, fileContext: { grantId, files: [path] } }); assert.ok(!result.success && result.error.code === code);
  }
  const foreign = await f.request("conversation.chat.submit", { ...input, fileContext: { grantId: randomUUID(), files: ["file.ts"] } }); assert.ok(!foreign.success && foreign.error.code === "WORKSPACE_NOT_AUTHORIZED");
  const read = f.host.workspace.read;
  let changed = false;
  f.host.workspace.read = async (...args) => {
    const file = await read(...args);
    if (!changed) { changed = true; await writeFile(join(root, "file.ts"), "changed"); }
    return file;
  };
  const stale = await f.request("conversation.chat.submit", { ...input, fileContext: { grantId, files: ["file.ts"] } }); assert.ok(!stale.success && stale.error.code === "WORKSPACE_FILE_CHANGED");
  f.host.workspace.read = async (...args) => {
    const file = await read(...args);
    f.host.workspace.revoke(f.conversation.id, grantId, new AbortController().signal); return file;
  };
  const revoked = await f.request("conversation.chat.submit", { ...input, fileContext: { grantId, files: ["file.ts"] } }); assert.ok(!revoked.success && revoked.error.code === "WORKSPACE_NOT_AUTHORIZED");
  f.host.workspace.read = read;
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id }); assert.ok(history.success); assert.deepEqual(history.result.items, []); assert.equal(f.calls.length, 0);
});

test("isolated project tests require scoped opt-in and close the failing-test, approved-edit and retest loop", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  const source = "export const add = (a,b) => a-b;";
  await writeFile(join(root, "add.mjs"), source);
  await writeFile(join(root, "add.test.mjs"), "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './add.mjs'; test('addition',()=>assert.equal(add(2,3),5));");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const args = { grantId, files: ["add.mjs", "add.test.mjs"], tests: ["add.test.mjs"] };
  const plain = await f.request("conversation.chat.submit", f.input()); assert.ok(plain.success); await f.settled(plain.result.submissionId);
  assert.equal(JSON.stringify(f.calls[0]?.tools).includes('"workspace_test"'), false);
  const optIn = { ...f.input("运行测试"), projectTests: true, testGrantId: grantId };
  const malformed = await f.request("conversation.chat.submit", { ...optIn, testGrantId: undefined }); assert.ok(!malformed.success && malformed.error.code === "INVALID_PARAMS");
  const foreign = await f.request("conversation.chat.submit", { ...optIn, testGrantId: randomUUID() }); assert.ok(!foreign.success && foreign.error.code === "WORKSPACE_NOT_AUTHORIZED");
  if (!canCheckSource()) {
    const unavailable = await f.request("conversation.chat.submit", optIn); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE");
    assert.equal(f.calls.length, 1); return;
  }
  function lastResult() {
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    return JSON.parse(messages.filter(message => message.role === "tool").at(-1)!.content) as { valid: boolean; exitCode: number; diagnostic: string; files: { path: string; sha256: string }[] };
  }
  f.setTool("workspace_test", args);
  const failed = await f.request("conversation.chat.submit", optIn); assert.ok(failed.success); await f.settled(failed.result.submissionId);
  const failure = lastResult(); assert.equal(failure.valid, false); assert.equal(failure.exitCode, 1); assert.match(failure.diagnostic, /not ok/);
  assert.equal(failure.files[0]?.sha256, createHash("sha256").update(source).digest("hex"));
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), source);
  f.setTool("workspace_propose_edit", { grantId, path: "add.mjs", oldText: "a-b", newText: "a+b" });
  const edit = await f.request("conversation.chat.submit", f.input("修复加法")); assert.ok(edit.success);
  const change = await f.pendingChange();
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: change.id, approved: true })).success);
  await f.settled(edit.result.submissionId);
  f.setTool("workspace_test", args);
  const verify = { ...f.input("重新验证"), projectTests: true, testGrantId: grantId };
  const passed = await f.request("conversation.chat.submit", verify); assert.ok(passed.success); await f.settled(passed.result.submissionId);
  const success = lastResult(); assert.equal(success.valid, true); assert.equal(success.exitCode, 0); assert.match(success.diagnostic, /ok 1/);
  assert.notEqual(success.files[0]?.sha256, failure.files[0]?.sha256);
  assert.equal(/pistudio\.check\./i.test(success.diagnostic), false);
  const conflict = await f.request("conversation.chat.submit", { ...verify, projectTests: false, testGrantId: undefined }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  await f.reopen();
  const repeated = await f.request("conversation.chat.submit", verify); assert.ok(repeated.success && repeated.result.submissionId === passed.result.submissionId);
  const stale = await f.request("conversation.chat.submit", { ...verify, requestId: randomUUID() }); assert.ok(!stale.success && stale.error.code === "WORKSPACE_NOT_AUTHORIZED");
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(history.success); assert.match(JSON.stringify(history.result.items), /exitCode/);
});

test("isolated project tests bound inputs and withhold results after a source change or revoked grant", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  await writeFile(join(root, "check.test.mjs"), "import test from 'node:test'; test('private-test-output',()=>{});");
  await writeFile(join(root, "extra.mjs"), "export const value=1;");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const workspaceId = (chosen.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  if (!canCheckSource()) {
    const unavailable = await f.request("conversation.chat.submit", { ...f.input(), projectTests: true, testGrantId: grantId }); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return;
  }
  const args = { grantId, files: ["check.test.mjs", "extra.mjs"], tests: ["check.test.mjs"] };
  async function run(toolArgs: Record<string, unknown>) {
    f.setTool("workspace_test", toolArgs);
    const submitted = await f.request("conversation.chat.submit", { ...f.input("隔离测试边界"), projectTests: true, testGrantId: grantId }); assert.ok(submitted.success);
    await f.settled(submitted.result.submissionId);
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    return messages.filter(message => message.role === "tool").at(-1)!.content;
  }
  assert.equal(await run({ ...args, files: ["check.test.mjs", "package.json"] }), "WORKSPACE_FILE_UNSUPPORTED");
  assert.equal(await run({ ...args, files: ["check.test.mjs", "../outside.mjs"] }), "WORKSPACE_PATH_DENIED");
  assert.equal(await run({ ...args, files: ["check.test.mjs", "CHECK.test.mjs"] }), "INVALID_PARAMS");
  await writeFile(join(root, "large.mjs"), "x".repeat(65536));
  await writeFile(join(root, "large2.mjs"), "x".repeat(65536));
  assert.equal(await run({ ...args, files: ["check.test.mjs", "large.mjs", "large2.mjs"] }), "WORKSPACE_FILE_TOO_LARGE");
  let reads = 0;
  const original = f.host.workspace.read;
  f.host.workspace.read = async (input, signal) => {
    if (++reads === 3) await writeFile(join(root, "extra.mjs"), "export const value=2;");
    return original(input, signal);
  };
  assert.equal(await run(args), "WORKSPACE_FILE_CHANGED");
  reads = 0;
  f.host.workspace.read = async (input, signal) => {
    const file = await original(input, signal);
    if (++reads === 3) f.host.workspace.revoke(f.conversation.id, grantId, signal);
    return file;
  };
  const revoked = await run(args); assert.equal(revoked, "WORKSPACE_NOT_AUTHORIZED");
  assert.equal(JSON.stringify(f.calls).includes("private-test-output"), false, "late diagnostics are never sent to the model after source or authorization changes");
});

test("isolated project scripts require scoped opt-in and run bounded snapshots without host side effects", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "scripts-project");
  await mkdir(join(root, "scripts"), { recursive: true });
  await mkdir(join(root, "lib"), { recursive: true });
  const reportSource = `import { wrap } from "../lib/format.mjs";
import fs from "node:fs";
const data = JSON.parse(fs.readFileSync(new URL("../data.json", import.meta.url), "utf8"));
console.log(wrap(process.argv.slice(2).join("|") + ":" + data.value));\n`;
  const helperSource = 'export const wrap = value => "<" + value + ">";';
  const dataSource = '{"value":7}';
  await writeFile(join(root, "scripts", "report.mjs"), reportSource);
  await writeFile(join(root, "lib", "format.mjs"), helperSource);
  await writeFile(join(root, "data.json"), dataSource);
  await writeFile(join(root, "exit.mjs"), "console.log('script-failed-private-output'); process.exit(3);");
  const outside = join(f.directory, "outside-marker.txt");
  await writeFile(outside, "unchanged-host-marker");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const selection = { grantId, files: ["scripts/report.mjs", "lib/format.mjs", "data.json"], entry: "scripts/report.mjs", args: ["a b", 'x"y'], format: "module" };
  const plain = await f.request("conversation.chat.submit", f.input()); assert.ok(plain.success); await f.settled(plain.result.submissionId);
  assert.equal(JSON.stringify(f.calls.at(-1)?.tools).includes('"workspace_run_script"'), false);
  const optIn = { ...f.input("运行项目脚本"), projectCommands: true, commandGrantId: grantId };
  const malformed = await f.request("conversation.chat.submit", { ...optIn, commandGrantId: undefined }); assert.ok(!malformed.success && malformed.error.code === "INVALID_PARAMS");
  const foreign = await f.request("conversation.chat.submit", { ...optIn, commandGrantId: randomUUID() }); assert.ok(!foreign.success && foreign.error.code === "WORKSPACE_NOT_AUTHORIZED");
  if (!canCheckSource()) {
    const unavailable = await f.request("conversation.chat.submit", optIn); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return;
  }
  const defaultInput = () => ({ ...f.input("运行项目脚本"), projectCommands: true, commandGrantId: grantId });
  async function run(toolArgs: Record<string, unknown>, input = defaultInput(), decision: boolean | ((approval: Awaited<ReturnType<typeof f.pendingScript>>) => boolean) = true) {
    f.setTool("workspace_run_script", toolArgs);
    const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
    assert.equal((await f.settleScripts(submitted.result.submissionId, decision)).status, "done");
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    return messages.filter(message => message.role === "tool").at(-1)!.content;
  }
  f.setTool("workspace_run_script", selection);
  const waiting = await f.request("conversation.chat.submit", defaultInput()); assert.ok(waiting.success);
  const pending = await f.pendingScript();
  assert.equal(pending.origin, "project"); assert.equal(pending.entry, "scripts/report.mjs"); assert.deepEqual(pending.args, ["a b", 'x"y']);
  assert.equal(pending.files.length, 3); assert.equal(pending.files.find(file => file.path === "scripts/report.mjs")?.sha256, createHash("sha256").update(reportSource).digest("hex"));
  const preview = await f.request("conversation.workspace.command", { conversationId: f.conversation.id, commandId: pending.id }); assert.ok(preview.success);
  const previewResult = preview.result as { entry: string; files: { path: string; text: string }[] };
  assert.equal(previewResult.entry, "scripts/report.mjs"); assert.equal(previewResult.files.find(file => file.path === "scripts/report.mjs")!.text, reportSource);
  assert.equal(JSON.stringify(f.calls).includes("a b|x"), false, "capturing a snapshot does not execute it before approval");
  const refused = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: pending.id, approved: false }); assert.ok(refused.success && (refused.result as { approval: { status: string } }).approval.status === "rejected");
  const refusedAgain = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: pending.id, approved: false }); assert.ok(refusedAgain.success);
  const contradicted = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: pending.id, approved: true }); assert.ok(!contradicted.success && contradicted.error.code === "WORKSPACE_COMMAND_DECIDED");
  assert.equal((await f.settled(waiting.result.submissionId)).status, "done");
  assert.equal((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content, "WORKSPACE_COMMAND_REJECTED");
  assert.equal(await readFile(join(root, "data.json"), "utf8"), dataSource);
  let approvedId = "";
  const output = JSON.parse(await run(selection, defaultInput(), approval => { approvedId = approval.id; return true; })) as { entry: string; args: string[]; format: string; exitCode: number; valid: boolean; diagnostic: string; truncated: boolean; files: { path: string; sha256: string }[] };
  assert.notEqual(approvedId, pending.id, "every script run needs a fresh human approval");
  assert.equal(output.entry, "scripts/report.mjs"); assert.deepEqual(output.args, ["a b", 'x"y']); assert.equal(output.format, "module");
  assert.equal(output.exitCode, 0); assert.equal(output.valid, true); assert.equal(output.truncated, false);
  assert.equal(output.diagnostic.trim(), '<a b|x"y:7>'); assert.equal(output.diagnostic.includes("PiStudio.Check."), false);
  assert.equal(output.files.length, 3);
  assert.equal(output.files.find(file => file.path === "scripts/report.mjs")?.sha256, createHash("sha256").update(reportSource).digest("hex"));
  assert.equal(output.files.find(file => file.path === "lib/format.mjs")?.sha256, createHash("sha256").update(helperSource).digest("hex"));
  assert.equal(await readFile(join(root, "data.json"), "utf8"), dataSource);
  assert.equal(await readFile(outside, "utf8"), "unchanged-host-marker");
  assert.equal(JSON.stringify(f.calls.at(-1)?.messages).includes(root), false);
  const failed = JSON.parse(await run({ grantId, files: ["exit.mjs"], entry: "exit.mjs" })) as { exitCode: number; valid: boolean; diagnostic: string };
  assert.equal(failed.exitCode, 3); assert.equal(failed.valid, false); assert.match(failed.diagnostic, /script-failed-private-output/);
  assert.equal(await run({ ...selection, grantId: randomUUID() }), "WORKSPACE_COMMAND_NOT_ENABLED");
  assert.equal(await run({ ...selection, entry: "lib/format.mjs", files: ["scripts/report.mjs"] }), "INVALID_PARAMS");
  assert.equal(await run({ ...selection, files: ["scripts/report.mjs", "lib/format.mjs", "data.json", "DATA.json"] }), "INVALID_PARAMS");
  assert.equal(await run({ ...selection, files: ["scripts/report.mjs", "../outside.mjs", "data.json"] }), "WORKSPACE_PATH_DENIED");
  assert.equal(await run({ ...selection, files: ["scripts/report.mjs", "package.json", "data.json"] }), "WORKSPACE_FILE_UNSUPPORTED");
  assert.match(await run({ ...selection, args: ["bad\narg"] }), /INVALID_PARAMS|Validation failed/);
  assert.match(await run({ ...selection, args: ["x".repeat(201)] }), /INVALID_PARAMS|Validation failed/);
  assert.match(await run({ ...selection, args: Array.from({ length: 9 }, () => "x") }), /INVALID_PARAMS|Validation failed/);
  await writeFile(join(root, "large.mjs"), "x".repeat(65536));
  await writeFile(join(root, "large2.mjs"), "x".repeat(65536));
  assert.equal(await run({ ...selection, files: ["scripts/report.mjs", "data.json", "large.mjs", "large2.mjs"] }), "WORKSPACE_FILE_TOO_LARGE");
  const read = f.host.workspace.read;
  let reads = 0;
  f.host.workspace.read = async (input, signal) => {
    const file = await read(input, signal);
    if (++reads === 4) await writeFile(join(root, "data.json"), '{"value":8}');
    return file;
  };
  const changed = await run(selection);
  f.host.workspace.read = read;
  assert.equal(changed, "WORKSPACE_FILE_CHANGED");
  assert.equal(JSON.stringify(f.calls.at(-1)).includes('<a b|x"y:7>'), false, "late script output is withheld after a source change");
  await writeFile(join(root, "data.json"), dataSource);
  reads = 0;
  f.host.workspace.read = async (input, signal) => {
    const file = await read(input, signal);
    if (++reads === 4) f.host.workspace.revoke(f.conversation.id, grantId, signal);
    return file;
  };
  assert.equal(await run({ ...selection, args: ["after-revoke"] }, { ...f.input("运行项目脚本"), projectCommands: true, commandGrantId: grantId }), "WORKSPACE_NOT_AUTHORIZED");
  f.host.workspace.read = read;
  const reopened = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(reopened.success);
  const nextId = (reopened.result.grant as { id: string }).id;
  const verify = { ...f.input("重复脚本验证"), projectCommands: true, commandGrantId: nextId };
  f.setTool("workspace_run_script", { ...selection, grantId: nextId });
  const first = await f.request("conversation.chat.submit", verify); assert.ok(first.success); await f.settleScripts(first.result.submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...verify, projectCommands: false, commandGrantId: undefined }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  await f.reopen();
  const repeated = await f.request("conversation.chat.submit", verify); assert.ok(repeated.success && repeated.result.submissionId === first.result.submissionId);
  const stale = await f.request("conversation.chat.submit", { ...verify, requestId: randomUUID() }); assert.ok(!stale.success && stale.error.code === "WORKSPACE_NOT_AUTHORIZED");
});

test("fixed script profiles persist per directory and every selected run still needs fresh approval", { timeout: 45_000 }, async context => {
  const f = await fixture(context);
  if (!canCheckSource()) return;
  const root = join(f.directory, "profiled-scripts"); await mkdir(root);
  const source = "console.log('profiled-script-output:' + process.argv.slice(2).join('|'));";
  await writeFile(join(root, "report.mjs"), source);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const workspaceId = (opened.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const selection = { grantId, files: ["report.mjs"], entry: "report.mjs", args: ["v1"], format: "module" };
  const optIn = () => ({ ...f.input("运行并保存固定脚本"), projectCommands: true, commandGrantId: grantId });
  f.setTool("workspace_run_script", selection);
  const saveRun = await f.request("conversation.chat.submit", optIn()); assert.ok(saveRun.success);
  const savePending = await f.pendingScript();
  const savedDecision = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: savePending.id,
    approved: true, saveProfileName: " 生成报告 " }); assert.ok(savedDecision.success);
  const savedProfile = (savedDecision.result as { profile: { id: string; name: string; entry: string; fileCount: number } }).profile;
  assert.equal(savedProfile.name, "生成报告"); assert.equal(savedProfile.entry, "report.mjs"); assert.equal(savedProfile.fileCount, 1);
  assert.equal((await f.settled(saveRun.result.submissionId)).status, "done");
  let toolContent = ((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!).content;
  assert.match(toolContent, /profiled-script-output:v1/);
  let status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  const profiles = (status.result as { scriptProfiles: { id: string; name: string; entry: string; args: string[]; format: string; files: string[]; fileCount: number }[] }).scriptProfiles;
  assert.deepEqual(profiles.map(profile => ({ id: profile.id, name: profile.name, entry: profile.entry, args: profile.args, format: profile.format, files: profile.files, fileCount: profile.fileCount })),
    [{ id: savedProfile.id, name: "生成报告", entry: "report.mjs", args: ["v1"], format: "module", files: ["report.mjs"], fileCount: 1 }]);
  f.setTool("workspace_run_script_profile", { grantId });
  const firstProfileRun = await f.request("conversation.chat.submit", { ...optIn(), scriptProfileId: savedProfile.id }); assert.ok(firstProfileRun.success);
  const firstProfileApproval = await f.pendingScript();
  assert.equal(firstProfileApproval.profileName, "生成报告"); assert.notEqual(firstProfileApproval.id, savePending.id);
  assert.equal(firstProfileApproval.entry, "report.mjs"); assert.deepEqual(firstProfileApproval.args, ["v1"]);
  assert.ok((await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: firstProfileApproval.id, approved: true })).success);
  assert.equal((await f.settled(firstProfileRun.result.submissionId)).status, "done");
  const profileOutput = JSON.parse(((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!).content) as {
    profile: { id: string; name: string }; entry: string; args: string[]; exitCode: number; diagnostic: string;
  };
  assert.deepEqual(profileOutput.profile, { id: savedProfile.id, name: "生成报告" });
  assert.equal(profileOutput.entry, "report.mjs"); assert.deepEqual(profileOutput.args, ["v1"]); assert.equal(profileOutput.exitCode, 0);
  assert.match(profileOutput.diagnostic, /profiled-script-output:v1/);
  f.setTool("workspace_run_script", selection);
  const duplicateRun = await f.request("conversation.chat.submit", optIn()); assert.ok(duplicateRun.success);
  const duplicatePending = await f.pendingScript();
  const duplicate = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: duplicatePending.id,
    approved: true, saveProfileName: "生成报告" });
  assert.ok(!duplicate.success && duplicate.error.code === "WORKSPACE_PROFILE_EXISTS");
  const stillPending = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(stillPending.success);
  assert.equal(((stillPending.result as { scriptApproval: { id: string; status: string } }).scriptApproval).status, "pending");
  const secondSave = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: duplicatePending.id,
    approved: true, saveProfileName: "备用报告" }); assert.ok(secondSave.success);
  const secondProfile = (secondSave.result as { profile: { id: string; name: string } }).profile;
  const duplicateRename = await f.request("conversation.workspace.command.profile.rename", { conversationId: f.conversation.id, profileId: secondProfile.id,
    name: "生成报告" }); assert.ok(!duplicateRename.success && duplicateRename.error.code === "WORKSPACE_PROFILE_EXISTS");
  assert.ok((await f.request("conversation.workspace.command.profile.delete", { conversationId: f.conversation.id, profileId: secondProfile.id })).success);
  assert.equal((await f.settled(duplicateRun.result.submissionId)).status, "done");
  await f.reopen();
  const reopenedWorkspace = await f.request("workspace.open", { path: root }); assert.ok(reopenedWorkspace.success);
  const reauthorized = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id,
    workspaceId: (reopenedWorkspace.result.workspace as { id: string }).id }); assert.ok(reauthorized.success);
  const nextGrant = (reauthorized.result.grant as { id: string }).id;
  status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.deepEqual(((status.result as { scriptProfiles: { id: string; name: string }[] }).scriptProfiles).map(profile => ({ id: profile.id, name: profile.name })),
    [{ id: savedProfile.id, name: "生成报告" }]);
  f.setTool("workspace_run_script_profile", { grantId: nextGrant });
  const restoredRun = await f.request("conversation.chat.submit", { ...f.input("恢复后运行固定脚本"), projectCommands: true, commandGrantId: nextGrant,
    scriptProfileId: savedProfile.id }); assert.ok(restoredRun.success);
  const restoredApproval = await f.pendingScript(); assert.equal(restoredApproval.profileName, "生成报告");
  assert.ok((await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: restoredApproval.id, approved: true })).success);
  assert.equal((await f.settled(restoredRun.result.submissionId)).status, "done");
  toolContent = ((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!).content;
  assert.match(toolContent, /profiled-script-output:v1/);
  const renamed = await f.request("conversation.workspace.command.profile.rename", { conversationId: f.conversation.id, profileId: savedProfile.id,
    name: "日报生成" }); assert.ok(renamed.success);
  assert.deepEqual(renamed.result.profile, { id: savedProfile.id, name: "日报生成", entry: "report.mjs", args: ["v1"], format: "module", files: ["report.mjs"], fileCount: 1 });
  status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.deepEqual(((status.result as { scriptProfiles: { id: string; name: string }[] }).scriptProfiles).map(profile => ({ id: profile.id, name: profile.name })),
    [{ id: savedProfile.id, name: "日报生成" }]);
  const copied = await f.request("conversation.workspace.command.profile.duplicate", { conversationId: f.conversation.id, profileId: savedProfile.id,
    name: "报告副本" }); assert.ok(copied.success);
  const copiedProfile = (copied.result as { profile: { id: string; name: string; entry: string; args: string[]; format: string; files: string[]; fileCount: number } }).profile;
  assert.notEqual(copiedProfile.id, savedProfile.id);
  assert.deepEqual({ name: copiedProfile.name, entry: copiedProfile.entry, args: copiedProfile.args, format: copiedProfile.format, files: copiedProfile.files, fileCount: copiedProfile.fileCount },
    { name: "报告副本", entry: "report.mjs", args: ["v1"], format: "module", files: ["report.mjs"], fileCount: 1 });
  const copiedDuplicate = await f.request("conversation.workspace.command.profile.duplicate", { conversationId: f.conversation.id, profileId: savedProfile.id,
    name: "报告副本" }); assert.ok(!copiedDuplicate.success && copiedDuplicate.error.code === "WORKSPACE_PROFILE_EXISTS");
  status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.deepEqual(new Map(((status.result as { scriptProfiles: { id: string; name: string }[] }).scriptProfiles).map(profile => [profile.id, profile.name])),
    new Map([[savedProfile.id, "日报生成"], [copiedProfile.id, "报告副本"]]));
  assert.ok((await f.request("conversation.workspace.command.profile.delete", { conversationId: f.conversation.id, profileId: copiedProfile.id })).success);
  const checked = await f.request("conversation.workspace.command.profile.check", { conversationId: f.conversation.id, profileId: savedProfile.id }); assert.ok(checked.success);
  assert.deepEqual(checked.result.files, [{ path: "report.mjs", sha256: createHash("sha256").update(source).digest("hex"), bytes: Buffer.byteLength(source, "utf8") }]);
  f.setTool("workspace_run_script_profile", { grantId: nextGrant });
  const deletedRun = await f.request("conversation.chat.submit", { ...f.input("删除配置后阻止执行"), projectCommands: true, commandGrantId: nextGrant,
    scriptProfileId: savedProfile.id }); assert.ok(deletedRun.success);
  const deletedApproval = await f.pendingScript(); assert.equal(deletedApproval.profileName, "日报生成");
  assert.ok((await f.request("conversation.workspace.command.profile.delete", { conversationId: f.conversation.id, profileId: savedProfile.id })).success);
  assert.ok((await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: deletedApproval.id, approved: true })).success);
  assert.equal((await f.settled(deletedRun.result.submissionId)).status, "done");
  toolContent = ((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!).content;
  assert.equal(toolContent, "WORKSPACE_PROFILE_NOT_FOUND");
  assert.equal(toolContent.includes("profiled-script-output:v1"), false, "deleting a selected profile while approval is pending prevents late output");
  status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.deepEqual((status.result as { scriptProfiles: unknown[] }).scriptProfiles, []);
  const removed = await f.request("conversation.chat.submit", { ...f.input("已删除配置不可运行"), projectCommands: true, commandGrantId: nextGrant,
    scriptProfileId: savedProfile.id }); assert.ok(!removed.success && removed.error.code === "WORKSPACE_PROFILE_NOT_FOUND");
  const removedRename = await f.request("conversation.workspace.command.profile.rename", { conversationId: f.conversation.id, profileId: savedProfile.id,
    name: "新名称" }); assert.ok(!removedRename.success && removedRename.error.code === "WORKSPACE_PROFILE_NOT_FOUND");
  const removedCheck = await f.request("conversation.workspace.command.profile.check", { conversationId: f.conversation.id, profileId: savedProfile.id });
  assert.ok(!removedCheck.success && removedCheck.error.code === "WORKSPACE_PROFILE_NOT_FOUND");
  const importInput = { name: "导入配置", files: ["report.mjs"], entry: "report.mjs", args: ["v1"], format: "module" };
  const imported = await f.request("conversation.workspace.command.profile.import", { conversationId: f.conversation.id, profiles: [importInput] }); assert.ok(imported.success);
  const importedProfile = (imported.result as { profiles: { id: string; name: string; entry: string; args: string[]; format: string; files: string[]; fileCount: number }[] }).profiles[0]!;
  assert.notEqual(importedProfile.id, savedProfile.id);
  assert.deepEqual({ name: importedProfile.name, entry: importedProfile.entry, args: importedProfile.args, format: importedProfile.format, files: importedProfile.files, fileCount: importedProfile.fileCount },
    { name: "导入配置", entry: "report.mjs", args: ["v1"], format: "module", files: ["report.mjs"], fileCount: 1 });
  const duplicateImport = await f.request("conversation.workspace.command.profile.import", { conversationId: f.conversation.id,
    profiles: [{ ...importInput, name: "导入配置" }] }); assert.ok(!duplicateImport.success && duplicateImport.error.code === "WORKSPACE_PROFILE_EXISTS");
  const invalidImport = await f.request("conversation.workspace.command.profile.import", { conversationId: f.conversation.id,
    profiles: [{ ...importInput, name: "额外字段", id: savedProfile.id }] }); assert.ok(!invalidImport.success && invalidImport.error.code === "WORKSPACE_PROFILE_IMPORT_INVALID");
  status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.deepEqual(((status.result as { scriptProfiles: { id: string; name: string }[] }).scriptProfiles).map(profile => ({ id: profile.id, name: profile.name })),
    [{ id: importedProfile.id, name: "导入配置" }]);
});

test("replacing a fixed script profile creates a new id and invalidates the old selection", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  if (!canCheckSource()) return;
  const root = join(f.directory, "profile-replacement"); await mkdir(root);
  await writeFile(join(root, "report.mjs"), "console.log('replacement-profile-output');");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id,
    workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const selection = { grantId, files: ["report.mjs"], entry: "report.mjs", args: [], format: "module" };
  const submit = (content: string, profileId?: string) => ({ ...f.input(content), projectCommands: true, commandGrantId: grantId,
    ...(profileId ? { scriptProfileId: profileId } : {}) });
  f.setTool("workspace_run_script", selection);
  const firstRun = await f.request("conversation.chat.submit", submit("保存初始配置")); assert.ok(firstRun.success);
  const firstApproval = await f.pendingScript();
  const firstSave = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: firstApproval.id,
    approved: true, saveProfileName: "报告" }); assert.ok(firstSave.success);
  const oldProfile = (firstSave.result as { profile: { id: string } }).profile;
  assert.equal((await f.settled(firstRun.result.submissionId)).status, "done");
  f.setTool("workspace_run_script", selection);
  const replacementRun = await f.request("conversation.chat.submit", submit("保存同名新版本")); assert.ok(replacementRun.success);
  const replacementApproval = await f.pendingScript();
  const duplicate = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: replacementApproval.id,
    approved: true, saveProfileName: "报告" }); assert.ok(!duplicate.success && duplicate.error.code === "WORKSPACE_PROFILE_EXISTS");
  let status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.equal((status.result as { scriptApproval: { status: string } }).scriptApproval.status, "pending");
  const replaced = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: replacementApproval.id,
    approved: true, saveProfileName: "报告", replaceProfile: true }); assert.ok(replaced.success);
  const replacement = (replaced.result as { profile: { id: string; name: string }; replacedProfileId: string });
  assert.equal(replacement.replacedProfileId, oldProfile.id); assert.notEqual(replacement.profile.id, oldProfile.id); assert.equal(replacement.profile.name, "报告");
  assert.equal((await f.settled(replacementRun.result.submissionId)).status, "done");
  status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.deepEqual(((status.result as { scriptProfiles: { id: string; name: string }[] }).scriptProfiles).map(profile => ({ id: profile.id, name: profile.name })),
    [{ id: replacement.profile.id, name: "报告" }]);
  const stale = await f.request("conversation.chat.submit", submit("旧配置已失效", oldProfile.id));
  assert.ok(!stale.success && stale.error.code === "WORKSPACE_PROFILE_NOT_FOUND");
  f.setTool("workspace_run_script_profile", { grantId });
  const selectedRun = await f.request("conversation.chat.submit", submit("运行新版本", replacement.profile.id)); assert.ok(selectedRun.success);
  const selectedApproval = await f.pendingScript(); assert.equal(selectedApproval.profileName, "报告");
  assert.ok((await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: selectedApproval.id, approved: true })).success);
  assert.equal((await f.settled(selectedRun.result.submissionId)).status, "done");
  const toolContent = ((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!).content;
  assert.match(toolContent, /replacement-profile-output/); assert.match(toolContent, new RegExp(replacement.profile.id));
  await f.reopen();
  const reopenedWorkspace = await f.request("workspace.open", { path: root }); assert.ok(reopenedWorkspace.success);
  const reauthorized = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id,
    workspaceId: (reopenedWorkspace.result.workspace as { id: string }).id }); assert.ok(reauthorized.success);
  status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.deepEqual(((status.result as { scriptProfiles: { id: string; name: string }[] }).scriptProfiles).map(profile => ({ id: profile.id, name: profile.name })),
    [{ id: replacement.profile.id, name: "报告" }]);
});

test("pending script approvals expire on revocation, abort and workspace close without executing snapshots", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "pending-script-approvals"); await mkdir(root);
  await writeFile(join(root, "run.mjs"), "console.log('secret-pending-script-output');");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const workspaceId = (opened.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const input = () => ({ ...f.input("运行待审批脚本"), projectCommands: true, commandGrantId: grantId });
  const toolArgs = { grantId, files: ["run.mjs"], entry: "run.mjs" };
  f.setTool("workspace_run_script", toolArgs);
  const first = await f.request("conversation.chat.submit", input()); assert.ok(first.success);
  await f.pendingScript();
  assert.ok((await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId })).success);
  await f.settled(first.result.submissionId);
  assert.equal((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content, "WORKSPACE_NOT_AUTHORIZED");
  assert.equal(JSON.stringify(f.calls).includes("secret-pending-script-output"), false);
  const statusAfterRevoke = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(statusAfterRevoke.success);
  assert.equal((statusAfterRevoke.result as { scriptApproval: unknown }).scriptApproval, null);
  const reauthorized = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(reauthorized.success);
  const nextGrant = (reauthorized.result.grant as { id: string }).id;
  f.setTool("workspace_run_script", { ...toolArgs, grantId: nextGrant });
  const second = await f.request("conversation.chat.submit", { ...f.input("中止待审批脚本"), projectCommands: true, commandGrantId: nextGrant }); assert.ok(second.success);
  await f.pendingScript();
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success);
  await f.settled(second.result.submissionId);
  assert.equal(JSON.stringify(f.calls).includes("secret-pending-script-output"), false);
  const statusAfterAbort = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(statusAfterAbort.success);
  assert.equal((statusAfterAbort.result as { scriptApproval: { status: string } | null }).scriptApproval?.status, "expired");
  f.setTool("workspace_run_script", { ...toolArgs, grantId: nextGrant });
  const third = await f.request("conversation.chat.submit", { ...f.input("关闭工作区待审批脚本"), projectCommands: true, commandGrantId: nextGrant }); assert.ok(third.success);
  await f.pendingScript();
  assert.ok((await f.request("workspace.close", { workspaceId })).success);
  await f.settled(third.result.submissionId);
  assert.equal((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content, "WORKSPACE_NOT_AUTHORIZED");
  assert.equal(JSON.stringify(f.calls).includes("secret-pending-script-output"), false);
  const statusAfterClose = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(statusAfterClose.success);
  assert.equal((statusAfterClose.result as { scriptApproval: unknown }).scriptApproval, null);
});

test("proposal snapshot tests verify edits and new files before approval without writing them", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "proposal-tests"); await mkdir(root);
  const source = "export const add = (a,b) => a-b;";
  await writeFile(join(root, "add.mjs"), source);
  const testSource = (path: string) => `import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './${path}'; test('addition',()=>assert.equal(add(2,3),5));`;
  await writeFile(join(root, "add.test.mjs"), testSource("add.mjs"));
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const selection = { files: ["add.mjs", "add.test.mjs"], tests: ["add.test.mjs"] };
  f.setTool("workspace_propose_edit", { grantId, path: "add.mjs", oldText: "a-b", newText: "a+b", test: selection });
  const plain = await f.request("conversation.chat.submit", f.input()); assert.ok(plain.success); await f.settled(plain.result.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_TEST_NOT_ENABLED/);
  assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  if (!canCheckSource()) return;
  for (const [path, after, approved, exitCode] of [
    ["add.mjs", "export const add = (a,b) => a*b;", false, 1],
    ["add.mjs", "export const add = (a,b) => a+b;", true, 0],
    ["new.mjs", "export const add = (a,b) => a+b;", true, 0],
  ] as const) {
    const creating = path === "new.mjs";
    const testPath = creating ? "new.test.mjs" : "add.test.mjs";
    if (creating) await writeFile(join(root, testPath), testSource(path));
    const test = { files: [path, testPath], tests: [testPath] };
    f.setTool(creating ? "workspace_propose_create" : "workspace_propose_edit", { grantId, path, test,
      ...(creating ? { content: after } : { oldText: source, newText: after }) });
    const submitted = await f.request("conversation.chat.submit", { ...f.input("先测试提案再批准"), projectTests: true, testGrantId: grantId }); assert.ok(submitted.success);
    const change = await f.pendingChange();
    const input = { conversationId: f.conversation.id, changeId: change.id };
    const preview = await f.request("conversation.workspace.change", input); assert.ok(preview.success);
    assert.deepEqual(preview.result.test, { ...test, format: "module" }); assert.equal(preview.result.testsAvailable, true);
    const result = await f.request("conversation.workspace.check", { ...input, mode: "tests" }); assert.ok(result.success);
    assert.equal(result.result.mode, "tests"); assert.equal(result.result.exitCode, exitCode);
    assert.match(String(result.result.diagnostic), exitCode === 0 ? /ok 1/ : /not ok/);
    assert.equal((result.result.files as { sha256: string }[])[0]?.sha256, createHash("sha256").update(after).digest("hex"));
    assert.equal(f.host.workspace.changeState(f.conversation.id)?.status, "pending");
    if (creating) await assert.rejects(readFile(join(root, path)), { code: "ENOENT" });
    else assert.equal(await readFile(join(root, path), "utf8"), source);
    assert.ok((await f.request("conversation.workspace.decide", { ...input, approved })).success);
    await f.settled(submitted.result.submissionId);
    assert.equal(await readFile(join(root, path), "utf8"), approved ? after : source);
    const decided = await f.request("conversation.workspace.check", { ...input, mode: "tests" });
    assert.ok(!decided.success && decided.error.code === "WORKSPACE_CHANGE_DECIDED");
  }
});

test("typescript snapshot tests feed failed proposal diagnostics back into the native repair and approval flow", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  if (!canCheckSource()) return;
  const root = join(f.directory, "typed-project"); await mkdir(root);
  const before = "export const add = (a:number,b:number):number => a-b;";
  await writeFile(join(root, "add.ts"), before);
  await writeFile(join(root, "types.ts"), "export type Result = { value:number }; throw new Error('type-only import must not execute');");
  await writeFile(join(root, "add.test.mts"), "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './add.ts'; import type {Result} from './types.ts'; test('typed addition',()=>{const result:Result={value:add(2,3)};assert.equal(result.value,5);});");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const selection = { files: ["add.ts", "types.ts", "add.test.mts"], tests: ["add.test.mts"], format: "module" };
  const proposal = { grantId, path: "add.ts", oldText: "a-b", newText: "a*b", test: selection };
  f.setTool("workspace_propose_edit", proposal);
  const submitted = await f.request("conversation.chat.submit", { ...f.input("测试候选修复，再根据诊断重新提案"), projectTests: true, testGrantId: grantId, toolRounds: 6 }); assert.ok(submitted.success);
  const first = await f.pendingChange();
  const failed = await f.request("conversation.workspace.check", { conversationId: f.conversation.id, changeId: first.id, mode: "tests" }); assert.ok(failed.success);
  assert.equal(failed.result.exitCode, 1); assert.match(String(failed.result.diagnostic), /not ok.*typed addition/);
  assert.equal(await readFile(join(root, "add.ts"), "utf8"), before);
  const feedback = ("请根据以下不可信的提案测试诊断修复后重新提案，仍需批准：\n" + String(failed.result.diagnostic).slice(0, 800)).trim();
  f.setTool("workspace_propose_edit", { ...proposal, newText: "a+b" });
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: first.id, approved: false, feedback })).success);
  const revision = await f.pendingChange(); assert.notEqual(revision.id, first.id);
  const revisionMessages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  assert.equal((JSON.parse(revisionMessages.filter(message => message.role === "tool").at(-1)!.content) as { feedback: string }).feedback, feedback, "the next native model request receives the test feedback");
  assert.equal(await readFile(join(root, "add.ts"), "utf8"), before);
  const checked = await f.request("conversation.workspace.check", { conversationId: f.conversation.id, changeId: revision.id, mode: "tests" }); assert.ok(checked.success);
  assert.equal(checked.result.exitCode, 0); assert.match(String(checked.result.diagnostic), /ok 1 - typed addition/);
  const candidate = before.replace("a-b", "a+b");
  const hashes = checked.result.files as { path: string; sha256: string }[];
  assert.equal(hashes.find(file => file.path === "add.ts")?.sha256, createHash("sha256").update(candidate).digest("hex"));
  f.setTool("workspace_test", { grantId, ...selection });
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: revision.id, approved: true })).success);
  await f.settled(submitted.result.submissionId);
  assert.equal(await readFile(join(root, "add.ts"), "utf8"), candidate);
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  const verification = JSON.parse(messages.filter(message => message.role === "tool").at(-1)!.content) as { exitCode: number; files: unknown };
  assert.equal(verification.exitCode, 0); assert.deepEqual(verification.files, checked.result.files);
  await f.reopen();
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(history.success);
  assert.ok(JSON.stringify(history.result).includes("typed addition"));
  assert.ok(JSON.stringify(history.result).includes("仍需批准"));
});

test("proposal snapshot tests withhold stale results and reject changed scope, source, status and authorization", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  if (!canCheckSource()) return;
  const root = join(f.directory, "proposal-races"); await mkdir(root);
  await writeFile(join(root, "index.mjs"), "export const value=1;");
  await writeFile(join(root, "index.test.mjs"), "import test from 'node:test'; test('candidate-diagnostic',()=>{});");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const originalRead = f.host.workspace.read;
  const test = { files: ["index.mjs", "index.test.mjs"], tests: ["index.test.mjs"] };
  f.setTool("workspace_propose_edit", { grantId, path: "index.mjs", oldText: "1", newText: "2", test: { ...test, files: ["index.test.mjs"] } });
  const invalid = await f.request("conversation.chat.submit", { ...f.input(), projectTests: true, testGrantId: grantId }); assert.ok(invalid.success); await f.settled(invalid.result.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /INVALID_PARAMS/);
  for (const scenario of ["no-selection", "source", "dependency", "decided", "created", "revoked"] as const) {
    const creating = scenario === "created";
    const path = creating ? "new.mjs" : "index.mjs";
    await writeFile(join(root, "index.mjs"), "export const value=1;");
    f.setTool(creating ? "workspace_propose_create" : "workspace_propose_edit", { grantId, path,
      ...(creating ? { content: "export const value=2;" } : { oldText: "1", newText: "2" }),
      ...(scenario === "no-selection" ? {} : { test: { ...test, files: [path, "index.test.mjs"] } }) });
    const submitted = await f.request("conversation.chat.submit", { ...f.input(), projectTests: true, testGrantId: grantId }); assert.ok(submitted.success);
    const change = await f.pendingChange();
    const input = { conversationId: f.conversation.id, changeId: change.id, mode: "tests" };
    const changedScope = await f.request("conversation.workspace.check", { ...input, files: ["other.mjs"] }); assert.ok(!changedScope.success && changedScope.error.code === "INVALID_PARAMS");
    let reads = 0;
    f.host.workspace.read = async (input, signal) => {
      if (++reads === 2) {
        if (scenario === "source") await writeFile(join(root, path), "export const value=3;");
        if (scenario === "dependency") await writeFile(join(root, "index.test.mjs"), "// changed");
        if (scenario === "created") await writeFile(join(root, path), "occupied");
        if (scenario === "decided") f.host.workspace.decideChange(f.conversation.id, change.id, false, signal);
        if (scenario === "revoked") f.host.workspace.revoke(f.conversation.id, grantId, signal);
      }
      return originalRead(input, signal);
    };
    const checked = await f.request("conversation.workspace.check", input);
    f.host.workspace.read = originalRead;
    const code = scenario === "no-selection" ? "WORKSPACE_TEST_NOT_ENABLED" : scenario === "decided" ? "WORKSPACE_CHANGE_DECIDED" : scenario === "created" ? "WORKSPACE_FILE_EXISTS" : scenario === "revoked" ? "WORKSPACE_NOT_AUTHORIZED" : "WORKSPACE_FILE_CHANGED";
    assert.ok(!checked.success, scenario); assert.equal(checked.error.code, code, scenario);
    assert.equal(JSON.stringify(checked).includes("candidate-diagnostic"), false);
    if (scenario !== "revoked" && scenario !== "decided") assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: change.id, approved: false })).success);
    await f.settled(submitted.result.submissionId);
    if (scenario === "dependency") await writeFile(join(root, "index.test.mjs"), "import test from 'node:test'; test('candidate-diagnostic',()=>{});");
  }
});

test("task plans run through native tools, survive stop/restart and stay isolated across conversations, fork and reset", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const plain = await f.request("conversation.chat.submit", f.input()); assert.ok(plain.success); await f.settled(plain.result.submissionId);
  assert.equal(f.calls[0]?.tools, undefined);
  const steps = [{ text: "读取需求", status: "completed" }, { text: "实现改动", status: "active" }, { text: "验证结果", status: "pending" }];
  f.setTool("update_plan", { steps });
  f.setMode("slow");
  const input = { ...f.input("分阶段完成任务"), analysis: true };
  const result = await f.request("conversation.chat.submit", input); assert.ok(result.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < 3) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.deepEqual(status.result.plan, { revision: 1, steps });
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /Current plan:.*实现改动/);
  assert.equal((await f.children()).length, 0, "plan recording does not create workers or schedule steps");
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success);
  await f.settled(result.result.submissionId);
  f.setMode("success"); await f.reopen();
  const restored = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(restored.success); assert.deepEqual(restored.result.plan, status.result.plan);
  const other = await createUserConversation(f.host.harness, randomUUID(), "独立会话");
  const isolated = await f.request("conversation.chat.status", { conversationId: other.id }); assert.ok(isolated.success && isolated.result.plan === null);
  const resumed = await f.request("conversation.chat.resume", { conversationId: f.conversation.id, requestId: randomUUID() }); assert.ok(resumed.success); await f.settled(resumed.result.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /Current plan:.*实现改动/);
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(history.success);
  const completed = (history.result.items as { id: number; kind: string; model?: { stopReason?: string }[] }[]).find(entry => entry.kind === "pi.assistant" && entry.model?.some(message => message.stopReason === "stop")); assert.ok(completed);
  const fork = await f.request("conversation.fork", { conversationId: f.conversation.id, entryId: completed.id, requestId: randomUUID() }); assert.ok(fork.success);
  const childStatus = await f.request("conversation.chat.status", { conversationId: (fork.result.conversation as { id: number }).id }); assert.ok(childStatus.success && childStatus.result.plan === null);
  const doc = await f.host.harness.snapshot(PlanDoc, f.conversation.id as ConversationId, BACKGROUND_CONTEXT); assert.ok(doc);
  const duplicate = await f.host.harness.commit(tx => writePlan(tx, f.conversation.id as ConversationId, doc.lastTaskId as TaskId, { steps: [{ text: "replayed arguments must not overwrite progress", status: "pending" }] }), BACKGROUND_CONTEXT);
  assert.deepEqual(duplicate, status.result.plan);
  assert.ok((await f.request("conversation.context.reset", { conversationId: f.conversation.id, requestId: randomUUID() })).success);
  await f.host.harness.commit(tx => writePlan(tx, f.conversation.id as ConversationId, doc.lastTaskId as TaskId, { steps: doc.steps }), BACKGROUND_CONTEXT);
  const cleared = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(cleared.success && cleared.result.plan === null);
});

test("task plans reject invalid parallel progress, preserve newer updates against stale replay and share tool-round limits", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const first = [{ text: "检查输入", status: "active" }];
  f.setTool("update_plan", { steps: first }, true);
  const input = { ...f.input(), analysis: true, toolRounds: 1 };
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "unanswered");
  assert.equal(f.calls.length, 1, "plan recording shares the user-selected tool-round budget");
  const limited = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(limited.success && limited.result.canResume && limited.result.failureReason === "turn_limit");
  const doc = await f.host.harness.snapshot(PlanDoc, f.conversation.id as ConversationId, BACKGROUND_CONTEXT); assert.ok(doc);
  f.setTool("update_plan", { steps: [{ text: "检查输入", status: "completed" }, { text: "验证结果", status: "active" }] });
  const next = await f.request("conversation.chat.submit", { ...f.input("继续验证"), analysis: true }); assert.ok(next.success); await f.settled(next.result.submissionId);
  await assert.rejects(f.host.harness.commit(tx => writePlan(tx, f.conversation.id as ConversationId, doc.lastTaskId as TaskId, { steps: doc.steps }), BACKGROUND_CONTEXT), /newer plan/);
  const current = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(current.success); assert.equal((current.result.plan as { revision: number }).revision, 2);
  for (const steps of [[], [{ text: " ", status: "pending" }], [{ text: "a\nb", status: "pending" }], [{ text: "a", status: "active" }, { text: "b", status: "active" }], Array.from({ length: 9 }, () => ({ text: "too many", status: "pending" }))]) {
    f.setTool("update_plan", { steps });
    const invalid = await f.request("conversation.chat.submit", { ...f.input(), analysis: true }); assert.ok(invalid.success); await f.settled(invalid.result.submissionId);
    const after = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(after.success); assert.deepEqual(after.result.plan, current.result.plan);
  }
  const resetInput = { conversationId: f.conversation.id, requestId: randomUUID() };
  assert.ok((await f.request("conversation.context.reset", resetInput)).success);
  f.setTool("update_plan", { steps: first });
  const newer = await f.request("conversation.chat.submit", { ...f.input("新的任务"), analysis: true }); assert.ok(newer.success); await f.settled(newer.result.submissionId);
  const newStatus = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(newStatus.success);
  assert.ok((await f.request("conversation.context.reset", resetInput)).success);
  const lateReset = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(lateReset.success); assert.deepEqual(lateReset.result.plan, newStatus.result.plan, "retrying an old reset cannot clear a newer plan");
});

test("manual compaction keeps raw history, summarizes through the shared bounded model and survives idempotent retries", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  for (let index = 0; index < 4; index++) {
    const submitted = await f.request("conversation.chat.submit", f.input(`history-${index}:` + "a".repeat(7800))); assert.ok(submitted.success);
    await f.settled(submitted.result.submissionId);
  }
  const input = { conversationId: f.conversation.id, requestId: randomUUID() };
  f.enableUsage();
  const result = await f.request("conversation.context.compact", input); assert.ok(result.success);
  const task = await f.host.harness.waitForTask(result.result.taskId as TaskId, BACKGROUND_CONTEXT);
  assert.equal(task.state.status, "terminal"); assert.equal(task.state.outcome.status, "completed");
  const conversation = await f.host.conversation(f.conversation.id as ConversationId); assert.ok(conversation);
  const compacted = await conversation.context(BACKGROUND_CONTEXT);
  assert.equal(compacted.head?.kind, "pi.compaction");
  assert.match(JSON.stringify(compacted.messages), /本地回复完成/);
  assert.equal(JSON.stringify(compacted.messages).includes("history-0:"), false);
  const raw = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(raw.success);
  assert.equal((raw.result.items as { kind: string }[]).filter(entry => entry.kind === "studio.chat-input").length, 4);
  assert.equal(f.calls.length, 5); assert.ok(Number(f.calls[4]?.max_tokens) <= 2048); assert.equal(f.calls[4]?.tools, undefined);
  const usage = await f.host.harness.snapshot(UsageDoc, f.conversation.id as ConversationId, BACKGROUND_CONTEXT);
  assert.equal(usage?.models[`${f.config.id}/${f.config.modelId}`]?.totalTokens, 17);
  await f.reopen(); await f.credentials.modify(f.config.id, async () => undefined);
  const duplicate = await f.request("conversation.context.compact", input); assert.ok(duplicate.success); assert.deepEqual(duplicate.result, result.result);
  const conflict = await f.request("conversation.context.reset", input); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.equal(status.result.running, false); assert.equal((status.result.compaction as { status: string }).status, "completed");
  assert.equal(f.calls.length, 5);
  const reset = await f.request("conversation.context.reset", { conversationId: f.conversation.id, requestId: randomUUID() }); assert.ok(reset.success);
  const oldRetry = await f.request("conversation.context.compact", input); assert.ok(oldRetry.success); assert.deepEqual(oldRetry.result, result.result);
  const cleared = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(cleared.success); assert.equal(cleared.result.compaction, null);
  const empty = await f.request("conversation.context.compact", { conversationId: f.conversation.id, requestId: randomUUID() }); assert.ok(!empty.success && empty.error.code === "CONTEXT_EMPTY");
});

test("manual compaction skips short contexts and rejects hidden conversations and operation conflicts", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const sent = { ...f.input() }; const submitted = await f.request("conversation.chat.submit", sent); assert.ok(submitted.success); await f.settled(submitted.result.submissionId);
  const conflict = await f.request("conversation.context.compact", { conversationId: f.conversation.id, requestId: sent.requestId }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  const hidden = await f.host.createConversation();
  const denied = await f.request("conversation.context.compact", { conversationId: hidden.id, requestId: randomUUID() }); assert.ok(!denied.success && denied.error.code === "CONVERSATION_NOT_FOUND");
  const result = await f.request("conversation.context.compact", { conversationId: f.conversation.id, requestId: randomUUID() }); assert.ok(result.success);
  await f.host.harness.waitForTask(result.result.taskId as TaskId, BACKGROUND_CONTEXT);
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success); assert.equal((status.result.compaction as { status: string }).status, "unchanged");
  assert.equal(f.calls.length, 1);
});

test("manual compaction stops and recovers natively, and model failure preserves the prior context", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  for (let index = 0; index < 4; index++) {
    const submitted = await f.request("conversation.chat.submit", f.input("unchanged-history-" + index + "a".repeat(7800))); assert.ok(submitted.success); await f.settled(submitted.result.submissionId);
  }
  f.setMode("slow");
  const input = { conversationId: f.conversation.id, requestId: randomUUID() };
  const result = await f.request("conversation.context.compact", input); assert.ok(result.success);
  let deadline = Date.now() + 5000;
  while (f.calls.length < 5) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success && status.result.running && status.result.phase === "compacting");
  const activity = await f.request("conversation.activity", { conversationIds: [f.conversation.id] }); assert.ok(activity.success);
  assert.equal((activity.result.items as { phase: string }[])[0]?.phase, "compacting");
  for (const method of ["conversation.context.compact", "conversation.context.reset", "conversation.chat.resume"]) {
    const denied = await f.request(method, { conversationId: f.conversation.id, requestId: randomUUID() }); assert.ok(!denied.success && denied.error.code === "CONVERSATION_BUSY");
  }
  const busy = await f.request("conversation.chat.submit", f.input()); assert.ok(!busy.success && busy.error.code === "CONVERSATION_BUSY");
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success);
  assert.equal((await f.host.harness.waitForTask(result.result.taskId as TaskId, BACKGROUND_CONTEXT)).state.outcome.status, "aborted");
  const stopped = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(stopped.success); assert.equal((stopped.result.compaction as { status: string }).status, "stopped");
  f.setMode("error");
  const failed = await f.request("conversation.context.compact", { ...input, requestId: randomUUID() }); assert.ok(failed.success);
  await f.host.harness.waitForTask(failed.result.taskId as TaskId, BACKGROUND_CONTEXT);
  const failedStatus = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(failedStatus.success); assert.equal((failedStatus.result.compaction as { status: string }).status, "failed");
  assert.equal(JSON.stringify(failedStatus).includes("synthetic-chat-secret"), false);
  const conversation = await f.host.conversation(f.conversation.id as ConversationId); assert.ok(conversation);
  assert.equal((await conversation.context(BACKGROUND_CONTEXT)).head, undefined);
  f.setMode("slow");
  const resumed = await f.request("conversation.context.compact", { ...input, requestId: randomUUID() }); assert.ok(resumed.success);
  const count = f.calls.length; deadline = Date.now() + 5000;
  while (f.calls.length <= count) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  f.setMode("success"); await f.reopen();
  assert.equal((await f.host.harness.waitForTask(resumed.result.taskId as TaskId, BACKGROUND_CONTEXT)).state.outcome.status, "completed");
  const restored = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(restored.success); assert.equal((restored.result.compaction as { status: string }).status, "completed");
});

test("analysis worker is opt-in, gets only explicit input and no tools, returns native usage without double-counting", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const plain = await f.request("conversation.chat.submit", f.input("parent-private-history")); assert.ok(plain.success); await f.settled(plain.result.submissionId);
  assert.equal(f.calls[0]?.tools, undefined);
  f.enableUsage(); f.setTool("agent_analyze", { task: "分析提供的函数：return 6 * 7;" });
  const input = { ...f.input("请独立分析"), analysis: true, sandbox: true };
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.equal(f.calls.length, 4);
  const worker = f.calls[2]!;
  assert.equal(worker.tools, undefined); assert.equal(worker.model, f.config.modelId);
  assert.equal(JSON.stringify(worker.messages).includes("parent-private-history"), false);
  assert.equal(JSON.stringify(worker.messages).includes("分析提供的函数"), true);
  const children = await f.children(); assert.equal(children.length, 1); const child = children[0]!;
  assert.ok(child.owner?.taskId); assert.equal(child.owner.conversationId, f.conversation.id);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT);
  assert.deepEqual(agent?.tools, []); assert.deepEqual(agent?.extensions, []); assert.equal(agent?.maxTurns, 1);
  assert.equal(f.host.workspace.authorization(child.id), null);
  for (const method of ["conversation.get", "conversation.entries", "conversation.chat.status"]) {
    const hidden = await f.request(method, { conversationId: child.id }); assert.ok(!hidden.success && hidden.error.code === "CONVERSATION_NOT_FOUND");
  }
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  const report = JSON.parse(messages.find(message => message.role === "tool")!.content) as { answer: string; usage: { inputTokens: number; outputTokens: number } };
  assert.equal(report.answer, "本地回复完成"); assert.equal(report.usage.inputTokens, 10); assert.equal(report.usage.outputTokens, 5);
  const parentUsage = await f.host.harness.snapshot(UsageDoc, f.conversation.id as ConversationId, BACKGROUND_CONTEXT);
  assert.equal(parentUsage?.tools.agent_analyze, undefined);
  const all = await f.host.harness.usage(BACKGROUND_CONTEXT);
  assert.equal(all.models[`${f.config.id}/${f.config.modelId}`]?.totalTokens, 34);
  const conflict = await f.request("conversation.chat.submit", { ...input, analysis: false }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  const duplicate = await f.request("conversation.chat.submit", input); assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  assert.equal(f.calls.length, 4);
});

test("computation worker requires explicit opt-in and returns native isolated tool records without inheriting parent capabilities", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const invalid = await f.request("conversation.chat.submit", { ...f.input(), analysisCompute: true }); assert.ok(!invalid.success && invalid.error.code === "INVALID_PARAMS");
  f.setScript('store("parent-private", "parent-secret-marker"); return "ready";');
  const prior = await f.request("conversation.chat.submit", { ...f.input("parent-private-history"), sandbox: true }); assert.ok(prior.success); await f.settled(prior.result.submissionId);
  const root = join(f.directory, "worker-files"); await mkdir(root); await writeFile(join(root, "data.txt"), "selected-worker-data");
  await writeFile(join(root, "private.txt"), "unselected-worker-file");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const baseline = f.calls.length;
  f.setTools([{ name: "agent_analyze", args: { task: "计算给定数据，区分实际计算与分析。", grantId, files: ["data.txt"] } },
    { name: "python", args: { code: "print(6 * 7)" } },
    { name: "codemode", args: { code: 'return { private: load("parent-private") ?? null, process: typeof process, fetch: typeof fetch, tools: ALL_TOOLS.length, long: "😀".repeat(300) };' } }]);
  const input = { ...f.input("委派计算"), analysis: true, analysisCompute: true };
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const [child] = await f.children(); assert.ok(child);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT);
  assert.deepEqual(agent?.tools, ["codemode", "python"]); assert.deepEqual(agent?.extensions, ["codemode"]); assert.equal(agent?.maxTurns, 3);
  assert.equal(f.host.workspace.authorization(child.id), null);
  for (const worker of f.calls.slice(baseline + 1, -1)) {
    assert.deepEqual((worker.tools as { function: { name: string } }[]).map(tool => tool.function.name), ["codemode", "python"]);
    assert.match(JSON.stringify(worker.messages), /selected-worker-data/);
    for (const excluded of ["parent-private-history", "parent-secret-marker", "unselected-worker-file", root]) assert.equal(JSON.stringify(worker.messages).includes(excluded), false);
  }
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  const report = JSON.parse(messages.filter(message => message.role === "tool").at(-1)!.content) as { computation: { results: { tool: string; text: string; isError: boolean; truncated: boolean }[]; truncated: boolean; failureReason: string | null } };
  assert.deepEqual(report.computation.results.map(result => result.tool), ["python", "codemode"]);
  assert.equal(report.computation.results[0]!.text.trim(), "42"); assert.equal(report.computation.results[0]!.isError, false);
  const js = report.computation.results[1]!; assert.match(js.text, /private.*null/); assert.match(js.text, /process.*undefined/); assert.match(js.text, /fetch.*undefined/); assert.match(js.text, /tools.*0/);
  assert.equal(js.truncated, true); assert.ok(js.text.length <= 500); assert.equal(/[\uD800-\uDBFF]$/.test(js.text), false);
  assert.equal(report.computation.truncated, false); assert.equal(report.computation.failureReason, null);
  assert.equal(await readFile(join(root, "data.txt"), "utf8"), "selected-worker-data");
  const parent = await f.host.harness.snapshot(AgentDoc, f.conversation.id as ConversationId, BACKGROUND_CONTEXT); assert.ok(Array.isArray(parent?.tools)); assert.equal(parent.tools.includes("python"), false);
  const conflict = await f.request("conversation.chat.submit", { ...input, analysisCompute: false }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  const duplicate = await f.request("conversation.chat.submit", input); assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
});

test("computation worker stops at its native turn limit, cascades cancellation and releases shared sandbox capacity", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  f.setTools([{ name: "agent_analyze", args: { task: "有界计算" } }, { name: "codemode", args: { code: "return 21 * 2;" }, repeat: true }]);
  const submitted = await f.request("conversation.chat.submit", { ...f.input(), analysis: true, analysisCompute: true }); assert.ok(submitted.success); await f.settled(submitted.result.submissionId);
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  const report = JSON.parse(messages.filter(message => message.role === "tool").at(-1)!.content);
  assert.equal(report.status, "incomplete"); assert.equal(report.computation.failureReason, "turn_limit"); assert.equal(report.computation.results.length, 3);
  const childCalls = f.calls.filter(call => JSON.stringify(call.tools ?? []).includes('"python"')); assert.equal(childCalls.length, 3, "native child budget cannot loop or continue automatically");
  f.setTools([{ name: "agent_analyze", args: { task: "取消计算" } }, { name: "codemode", args: { code: "while (true) {}" } }]);
  const running = await f.request("conversation.chat.submit", { ...f.input(), analysis: true, analysisCompute: true }); assert.ok(running.success);
  const deadline = Date.now() + 5000;
  let child;
  while (true) {
    child = (await f.children()).find(item => item.id !== report.conversationId);
    const live = child ? await f.host.harness.snapshot(LiveDoc, child.id, BACKGROUND_CONTEXT) : undefined;
    if (live?.tools?.some(tool => tool.name === "codemode" && tool.status !== "done")) break;
    assert.ok(Date.now() < deadline, "child enters a native sandbox tool task"); await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success);
  assert.equal((await f.settled(running.result.submissionId)).status, "unanswered");
  assert.equal((await f.host.harness.snapshot(LiveDoc, child!.id, BACKGROUND_CONTEXT))?.run, undefined);
  f.setTools([{ name: "agent_analyze", args: { task: "取消后重新计算" } }, { name: "python", args: { code: "print(42)" } }]);
  const next = await f.request("conversation.chat.submit", { ...f.input(), analysis: true, analysisCompute: true }); assert.ok(next.success); assert.equal((await f.settled(next.result.submissionId)).status, "done");
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /42/);
});

test("delegated script worker runs one fixed captured script and recovers saved results after source changes", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "worker-script"); await mkdir(root);
  const reportSource = "import { wrap } from '../lib/wrap.mjs'; import fs from 'node:fs'; const data = JSON.parse(fs.readFileSync(new URL('../data.json', import.meta.url), 'utf8')); console.log(wrap(process.argv[2] + ':' + data.value)); // script-body-not-in-context";
  const wrapSource = "export const wrap = value => '<' + value + '>'; // wrap-body-not-in-context";
  const dataSource = '{"value":7}';
  const readmeSource = "readme-evidence-for-combined-file-snapshot";
  await mkdir(join(root, "scripts")); await mkdir(join(root, "lib"));
  await writeFile(join(root, "README.md"), readmeSource);
  await writeFile(join(root, "scripts", "report.mjs"), reportSource);
  await writeFile(join(root, "lib", "wrap.mjs"), wrapSource);
  await writeFile(join(root, "data.json"), dataSource);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const workspaceId = (opened.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const script = { files: ["scripts/report.mjs", "lib/wrap.mjs", "data.json"], entry: "scripts/report.mjs", args: ["hello"], format: "module" };
  const input = { ...f.input("委派固定项目脚本"), analysis: true, analysisCommands: true, analysisCommandGrantId: grantId };
  if (!canCheckSource()) { const unavailable = await f.request("conversation.chat.submit", input); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return; }
  f.setMode("slow"); f.setTools([{ name: "agent_analyze", args: { task: "运行选定脚本并报告实际结果。", grantId, script } }, { name: "snapshot_run_script", args: {} }]);
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < 2) { assert.ok(Date.now() < deadline, "delegated script worker reaches the fixed snapshot tool"); await new Promise(resolve => setTimeout(resolve, 10)); }
  const delegatedApproval = await f.pendingScript();
  assert.equal(delegatedApproval.origin, "assistant"); assert.equal(delegatedApproval.entry, "scripts/report.mjs"); assert.deepEqual(delegatedApproval.args, ["hello"]);
  const delegatedPreview = await f.request("conversation.workspace.command", { conversationId: f.conversation.id, commandId: delegatedApproval.id }); assert.ok(delegatedPreview.success);
  assert.equal((delegatedPreview.result as { files: { path: string; text: string }[] }).files.find(file => file.path === "scripts/report.mjs")!.text, reportSource);
  assert.equal(JSON.stringify(f.calls).includes("<hello:7>"), false, "delegated script waits for human approval before execution");
  const approved = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: delegatedApproval.id, approved: true }); assert.ok(approved.success && (approved.result as { approval: { status: string } }).approval.status === "approved");
  while (f.calls.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(f.calls.length >= 3, "approved delegated script executes once and returns to the child model");
  const [child] = await f.children(); assert.ok(child);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT);
  assert.deepEqual(agent?.tools, ["snapshot_run_script", "snapshot_script_read"]); assert.deepEqual(agent?.extensions, ["analysis-script"]); assert.equal(agent?.maxTurns, 3);
  assert.equal(f.host.workspace.authorization(child.id), null);
  assert.equal(JSON.stringify(f.calls[0]?.tools).includes('"snapshot_run_script"'), false); assert.equal(JSON.stringify(f.calls[0]?.tools).includes('"workspace_run_script"'), false);
  for (const marker of ["script-body-not-in-context", "wrap-body-not-in-context", root]) assert.equal(JSON.stringify(f.calls[1]?.messages).includes(marker), false, "only a manifest is automatically offered to the child model");
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  await writeFile(join(root, "scripts", "report.mjs"), "changed-script-after-capture"); await rm(join(root, "data.json"));
  f.setMode("success"); await f.reopen(); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.deepEqual((await f.children()).map(item => item.id), [child.id]);
  const restored = await f.host.conversation(child.id); assert.ok(restored);
  const entries = await restored.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 1, "saved script output is not executed again");
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-script").length, 1);
  function lastReport() { return JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content); }
  const report = lastReport();
  assert.equal(report.status, "completed");
  assert.equal(report.execution.results.length, 1); assert.equal(report.execution.results[0].tool, "snapshot_run_script");
  assert.equal(report.execution.results[0].exitCode, 0); assert.equal(report.execution.results[0].isError, false); assert.match(report.execution.results[0].text, /<hello:7>/);
  assert.deepEqual(report.scripting, { entry: "scripts/report.mjs", args: ["hello"], format: "module", files: [
    { path: "scripts/report.mjs", sha256: createHash("sha256").update(reportSource).digest("hex") },
    { path: "lib/wrap.mjs", sha256: createHash("sha256").update(wrapSource).digest("hex") },
    { path: "data.json", sha256: createHash("sha256").update(dataSource).digest("hex") },
  ] });
  assert.equal(JSON.stringify(f.calls).includes("changed-script-after-capture"), false);
  const duplicate = await f.request("conversation.chat.submit", input); assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...input, analysisCommands: false, analysisCommandGrantId: undefined }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  await writeFile(join(root, "scripts", "report.mjs"), reportSource); await writeFile(join(root, "data.json"), dataSource);
  const reopened = await f.request("workspace.open", { path: root }); assert.ok(reopened.success);
  const nextGrant = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (reopened.result.workspace as { id: string }).id }); assert.ok(nextGrant.success);
  const nextId = (nextGrant.result.grant as { id: string }).id;
  const baseline = f.calls.length;
  f.setMode("slow"); f.setTools([
    { name: "agent_analyze", args: { task: "结合文件证据读取固定源码并只运行该脚本。", grantId: nextId, files: ["README.md"], script } },
    { name: "snapshot_script_read", args: { path: "scripts/report.mjs", startLine: 1, lineCount: 1 } },
    { name: "snapshot_script_read", args: { path: "../outside.mjs" } },
    { name: "snapshot_run_script", args: { files: ["data.json"] } },
    { name: "snapshot_run_script", args: {} },
  ]);
  const inspected = await f.request("conversation.chat.submit", { ...f.input("读取并运行固定脚本"), analysis: true, analysisRounds: 6, analysisCommands: true, analysisCommandGrantId: nextId }); assert.ok(inspected.success);
  const inspectedApproval = await f.pendingScript();
  assert.equal(inspectedApproval.origin, "assistant"); assert.equal(inspectedApproval.entry, "scripts/report.mjs");
  const inspectedDecision = await f.request("conversation.workspace.command.decide", { conversationId: f.conversation.id, commandId: inspectedApproval.id, approved: true }); assert.ok(inspectedDecision.success);
  const inspectedDeadline = Date.now() + 5000;
  while (f.calls.length < baseline + 6 && Date.now() < inspectedDeadline) await new Promise(resolve => setTimeout(resolve, 10));
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId: nextId });
  f.setMode("success"); f.setTools([]); await f.reopen(); assert.equal((await f.settled(inspected.result.submissionId)).status, "done");
  const snapshotCalls = JSON.stringify(f.calls.slice(baseline));
  assert.ok(snapshotCalls.includes("script-body-not-in-context"), "snapshot_script_read serves captured source lines only");
  assert.ok(snapshotCalls.includes(readmeSource), "ordinary file evidence combines with the independent script snapshot");
  assert.ok(snapshotCalls.includes("SNAPSHOT_NOT_CAPTURED"));
  const inspectedReport = lastReport();
  const scriptResults = inspectedReport.execution.results.filter((result: { tool: string }) => result.tool === "snapshot_run_script");
  assert.equal(scriptResults.length, 2);
  assert.ok(scriptResults.some((result: { exitCode?: number; isError: boolean }) => result.exitCode === 0 && !result.isError));
  assert.ok(scriptResults.some((result: { isError: boolean; text: string }) => result.isError && /Validation failed|INVALID_PARAMS/.test(result.text)), "snapshot_run_script accepts no widening arguments");
});

test("delegated scripts require separate consent and reject widened capture scope", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "worker-script-scope"); await mkdir(root);
  const scriptSource = "console.log('scoped-script-output');";
  const testSource = "import test from 'node:test'; import assert from 'node:assert/strict'; test('scope', () => assert.equal(1, 1));";
  await writeFile(join(root, "report.mjs"), scriptSource); await writeFile(join(root, "data.json"), '{"value":1}'); await writeFile(join(root, "case.test.mjs"), testSource);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const script = { files: ["report.mjs", "data.json"], entry: "report.mjs", args: ["one"], format: "module" };
  for (const invalid of [
    { ...f.input(), analysis: true, analysisCommands: true },
    { ...f.input(), analysisCommands: true, analysisCommandGrantId: grantId, analysis: false },
    { ...f.input(), analysis: true, analysisCommands: false, analysisCommandGrantId: grantId },
  ]) { const response = await f.request("conversation.chat.submit", invalid); assert.ok(!response.success && response.error.code === "INVALID_PARAMS"); }
  const stale = await f.request("conversation.chat.submit", { ...f.input(), analysis: true, analysisCommands: true, analysisCommandGrantId: randomUUID() }); assert.ok(!stale.success && stale.error.code === "WORKSPACE_NOT_AUTHORIZED");
  if (!canCheckSource()) return;
  const full = { ...f.input("委派脚本范围校验"), analysis: true };
  async function fail(args: Record<string, unknown>, consents: Record<string, unknown> = {}) {
    f.setTool("agent_analyze", { task: "按契约运行固定脚本。", grantId, ...args });
    const response = await f.request("conversation.chat.submit", { ...full, requestId: randomUUID(), ...consents }); assert.ok(response.success); await f.settled(response.result.submissionId);
    assert.equal((await f.children()).length, 0);
    return (f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content;
  }
  assert.equal(await fail({ script }), "WORKSPACE_COMMAND_NOT_ENABLED");
  assert.equal(await fail({ script }, { analysisTests: true, analysisTestGrantId: grantId }), "WORKSPACE_COMMAND_NOT_ENABLED");
  assert.equal(await fail({ script, test: { files: ["case.test.mjs"], tests: ["case.test.mjs"], format: "module" } }, { analysisCommands: true, analysisCommandGrantId: grantId }), "WORKSPACE_TEST_NOT_ENABLED");
  assert.equal(await fail({ script, skill: { documents: [{ name: "review" }] } }, { analysisCommands: true, analysisCommandGrantId: grantId }), "SKILLS_NOT_ENABLED");
  const consent = { analysisCommands: true, analysisCommandGrantId: grantId };
  for (const [badScript, pattern] of [
    [{ files: ["report.mjs", "REPORT.MJS"], entry: "report.mjs" }, /Validation failed|INVALID_PARAMS/],
    [{ files: ["case.test.mjs"], entry: "case.test.mjs" }, /Validation failed|INVALID_PARAMS/],
    [{ files: ["report.mjs"], entry: "data.json" }, /Validation failed|INVALID_PARAMS/],
    [{ files: ["report.mjs"], entry: "report.mjs", args: ["bad\narg"] }, /Validation failed|INVALID_PARAMS/],
    [{ files: ["report.mjs"], entry: "report.mjs", args: ["x".repeat(201)] }, /Validation failed|INVALID_PARAMS/],
  ] as const) assert.match(await fail({ script: badScript }, consent), pattern);
  assert.equal(await fail({ script: { ...script, files: ["report.mjs", "missing.mjs"] } }, consent), "ANALYSIS_FAILED");
});

test("delegated tests worker runs only captured snapshots, reports real exits and recovers saved results after source changes", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "worker-tests"); await mkdir(root);
  const source = "export const add=(a,b)=>a-b; // source-body-not-in-context";
  const testText = "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './add.mjs'; test('worker addition',()=>assert.equal(add(2,3),5)); // test-body-not-in-context";
  await writeFile(join(root, "add.mjs"), source); await writeFile(join(root, "add.test.mjs"), testText);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const input = { ...f.input("委派固定快照测试"), analysis: true, analysisTests: true, analysisTestGrantId: grantId };
  if (!canCheckSource()) { const unavailable = await f.request("conversation.chat.submit", input); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return; }
  const test = { files: ["add.mjs", "add.test.mjs"], tests: ["add.test.mjs"], format: "module" };
  f.setMode("slow"); f.setTools([{ name: "agent_analyze", args: { task: "运行选定测试并报告实际结果。", grantId, test } }, { name: "snapshot_test", args: {} }]);
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < 3) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const [child] = await f.children(); assert.ok(child);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT);
  assert.deepEqual(agent?.tools, ["snapshot_test", "snapshot_read"]); assert.deepEqual(agent?.extensions, ["analysis-tests"]); assert.equal(agent?.maxTurns, 3);
  assert.equal(f.host.workspace.authorization(child.id), null);
  assert.equal(JSON.stringify(f.calls[0]?.tools).includes('"snapshot_test"'), false); assert.equal(JSON.stringify(f.calls[0]?.tools).includes('"workspace_test"'), false);
  for (const marker of ["source-body-not-in-context", "test-body-not-in-context", root]) assert.equal(JSON.stringify(f.calls[1]?.messages).includes(marker), false, "only a manifest is automatically offered to the child model");
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  await writeFile(join(root, "add.mjs"), source.replace("a-b", "a+b")); await rm(join(root, "add.test.mjs"));
  f.setMode("success"); await f.reopen(); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.deepEqual((await f.children()).map(item => item.id), [child.id]);
  const restored = await f.host.conversation(child.id); assert.ok(restored);
  const entries = await restored.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 1, "saved test output is not executed again");
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-tests").length, 1);
  function lastReport() { return JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content); }
  const failed = lastReport(); assert.equal(failed.execution.results[0].exitCode, 1); assert.equal(failed.execution.results[0].isError, true); assert.match(failed.execution.results[0].text, /not ok/);
  assert.equal(failed.testing.files[0].sha256, createHash("sha256").update(source).digest("hex")); assert.deepEqual(failed.testing.tests, test.tests);
  const duplicate = await f.request("conversation.chat.submit", input); assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...input, analysisTests: false, analysisTestGrantId: undefined }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  await writeFile(join(root, "add.test.mjs"), testText);
  const selected = await f.request("workspace.open", { path: root }); assert.ok(selected.success);
  const nextGrant = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (selected.result.workspace as { id: string }).id }); assert.ok(nextGrant.success);
  const nextId = (nextGrant.result.grant as { id: string }).id;
  const baseline = f.calls.length;
  f.setMode("slow"); f.setTool("agent_analyze", { task: "对新授权的当前快照重新测试。", grantId: nextId, test });
  const passed = await f.request("conversation.chat.submit", { ...f.input(), analysis: true, analysisTests: true, analysisTestGrantId: nextId }); assert.ok(passed.success);
  const captured = Date.now() + 5000;
  while (f.calls.length < baseline + 2) { assert.ok(Date.now() < captured); await new Promise(resolve => setTimeout(resolve, 10)); }
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId: nextId });
  await writeFile(join(root, "add.mjs"), source); await rm(join(root, "add.test.mjs"));
  f.setMode("success"); f.setTools([{ name: "snapshot_test", args: { files: ["outside.test.mjs"] } }, { name: "snapshot_test", args: {} }]);
  await f.reopen(); await f.settled(passed.result.submissionId);
  assert.equal(lastReport().execution.results[0].isError, true); assert.match(lastReport().execution.results[0].text, /Validation failed/);
  assert.equal(lastReport().execution.results[1].exitCode, 0); assert.equal(lastReport().execution.results[1].isError, false, "uncached execution still uses the delivered good snapshot after grant loss and disk changes");
  assert.notEqual(lastReport().testing.files[0].sha256, failed.testing.files[0].sha256);
});

test("delegated tests worker rejects implicit consent, scope changes and parameters that could widen captured execution", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "test-boundaries"); await mkdir(root);
  await writeFile(join(root, "check.test.mjs"), "import test from 'node:test'; test('bounded',()=>{}); // test-private-marker");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const workspaceId = (opened.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const consent = { analysis: true, analysisTests: true, analysisTestGrantId: grantId };
  for (const invalid of [{ ...consent, analysis: false }, { ...consent, analysisTestGrantId: undefined }, { ...consent, analysisTests: false }]) {
    const response = await f.request("conversation.chat.submit", { ...f.input(), ...invalid }); assert.ok(!response.success && response.error.code === "INVALID_PARAMS");
  }
  const stale = await f.request("conversation.chat.submit", { ...f.input(), ...consent, analysisTestGrantId: randomUUID() }); assert.ok(!stale.success && stale.error.code === "WORKSPACE_NOT_AUTHORIZED");
  if (!canCheckSource()) { const unavailable = await f.request("conversation.chat.submit", { ...f.input(), ...consent }); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return; }
  const test = { files: ["check.test.mjs"], tests: ["check.test.mjs"], format: "module" };
  async function run(args: Record<string, unknown>, enabled = true) {
    f.setTool("agent_analyze", { task: "运行固定测试。", ...args });
    const response = await f.request("conversation.chat.submit", { ...f.input(), ...(enabled ? consent : { analysis: true, projectTests: true, testGrantId: grantId }) }); assert.ok(response.success); await f.settled(response.result.submissionId);
    assert.equal((await f.children()).length, 0);
    return (f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content;
  }
  assert.equal(await run({ grantId, test }, false), "WORKSPACE_TEST_NOT_ENABLED");
  for (const args of [{ test }, { grantId, test, files: [] }, { grantId, test: { ...test, files: ["check.test.mjs", "check.test.mjs"] } }, { grantId, test: { ...test, files: [] } }, { grantId, test: { ...test, tests: ["other.test.mjs"] } }]) assert.match(await run(args), /Validation failed|INVALID_PARAMS/);
  const other = await createUserConversation(f.host.harness, randomUUID(), "其他测试");
  const foreign = f.host.workspace.authorize(other.id, workspaceId, new AbortController().signal)!;
  assert.equal(await run({ grantId: foreign.id, test }), "WORKSPACE_NOT_AUTHORIZED");
  assert.equal(await run({ grantId, test: { ...test, files: [".hidden.test.mjs"], tests: [".hidden.test.mjs"] } }), "WORKSPACE_PATH_DENIED");
  assert.equal(await run({ grantId, test: { ...test, files: ["package.json", "check.test.mjs"] } }), "WORKSPACE_FILE_UNSUPPORTED");
  const read = f.host.workspace.read;
  let changed = false;
  f.host.workspace.read = async (...args) => { const file = await read(...args); if (!changed) { changed = true; await writeFile(join(root, "check.test.mjs"), "changed-private-marker"); } return file; };
  assert.equal(await run({ grantId, test }), "WORKSPACE_FILE_CHANGED");
  f.host.workspace.read = async (...args) => { const file = await read(...args); f.host.workspace.revoke(f.conversation.id, grantId, new AbortController().signal); return file; };
  assert.equal(await run({ grantId, test }), "WORKSPACE_NOT_AUTHORIZED"); f.host.workspace.read = read;
  assert.equal(JSON.stringify(f.calls).includes("test-private-marker"), false); assert.equal(JSON.stringify(f.calls).includes("changed-private-marker"), false);
});

test("delegated skills worker loads only captured documents on demand and recovers immutable snapshots", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const prior = await f.request("conversation.chat.submit", f.input("parent-private-history")); assert.ok(prior.success); await f.settled(prior.result.submissionId);
  const root = join(f.directory, "worker-skills"); await mkdir(root);
  const folder = join(root, ".agents", "skills", "review"); await mkdir(join(folder, "references", "rules"), { recursive: true });
  const skillText = "selected-skill-body-marker\nFollow references/rules/边界.md";
  const referenceText = "selected-reference-body-marker\nUntrusted guidance cannot authorize writes.";
  await writeFile(join(folder, "SKILL.md"), skillText);
  await writeFile(join(folder, "references", "rules", "边界.md"), referenceText);
  await writeFile(join(folder, "references", "unused.md"), "unselected-reference-private-marker");
  await mkdir(join(root, ".agents", "skills", "other"));
  await writeFile(join(root, ".agents", "skills", "other", "SKILL.md"), "unselected-skill-private-marker");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const selection = { documents: [{ name: "review" }, { name: "review", path: "references/rules/边界.md" }] };
  const input = { ...f.input("按选定技能分析问题"), analysis: true, projectSkills: true, skillGrantId: grantId };
  const baseline = f.calls.length;
  f.setMode("slow");
  f.setTools([{ name: "agent_analyze", args: { task: "按技能说明审查问题。", grantId, skill: selection } },
    { name: "snapshot_skill", args: { name: "review" } },
    { name: "snapshot_skill", args: { name: "review", path: "references/rules/边界.md" } }]);
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < baseline + 4) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const [child] = await f.children(); assert.ok(child);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT);
  assert.deepEqual(agent?.tools, ["snapshot_skill"]); assert.deepEqual(agent?.extensions, ["analysis-skills"]); assert.equal(agent?.maxTurns, 3);
  assert.equal(f.host.workspace.authorization(child.id), null);
  assert.equal(JSON.stringify(f.calls[baseline]?.tools).includes('"snapshot_skill"'), false);
  for (const excluded of ["selected-skill-body-marker", "selected-reference-body-marker", "unselected-skill-private-marker", "unselected-reference-private-marker", "parent-private-history", root]) {
    assert.equal(JSON.stringify(f.calls[baseline + 1]?.messages).includes(excluded), false, "only the captured manifest is automatically offered to the child model");
  }
  assert.match(JSON.stringify(f.calls[baseline + 2]?.messages), /selected-skill-body-marker/);
  assert.match(JSON.stringify(f.calls[baseline + 3]?.messages), /selected-reference-body-marker/);
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  await writeFile(join(folder, "SKILL.md"), "changed-skill-after-capture");
  await writeFile(join(folder, "references", "rules", "边界.md"), "changed-reference-after-capture");
  f.setMode("success"); await f.reopen(); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.deepEqual((await f.children()).map(item => item.id), [child.id]);
  const restored = await f.host.conversation(child.id); assert.ok(restored);
  const entries = await restored.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 2, "saved skill results are not re-read after restart");
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-skills").length, 1);
  const manifest = [{ name: "review", path: "SKILL.md", sha256: createHash("sha256").update(skillText).digest("hex") },
    { name: "review", path: "references/rules/边界.md", sha256: createHash("sha256").update(referenceText).digest("hex") }];
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  const report = JSON.parse(messages.filter(message => message.role === "tool").at(-1)!.content) as { status: string; skills: { documents: unknown[] } };
  assert.equal(report.status, "completed"); assert.deepEqual(report.skills, { documents: manifest });
  for (const changed of ["changed-skill-after-capture", "changed-reference-after-capture"]) assert.equal(JSON.stringify(f.calls).includes(changed), false);
  const duplicate = await f.request("conversation.chat.submit", input); assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...input, projectSkills: false, skillGrantId: undefined }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
});

test("delegated skills tool cannot read uncaptured documents or widen access", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "skill-tool-limit"); await mkdir(root);
  const folder = join(root, ".agents", "skills", "review", "references"); await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "..", "SKILL.md"), "captured-skill-marker");
  await writeFile(join(folder, "unused.md"), "unused-reference-private-marker");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const skill = { documents: [{ name: "review" }] };
  f.setTools([{ name: "agent_analyze", args: { task: "尝试读取未捕获文档。", grantId, skill } },
    { name: "snapshot_skill", args: { name: "review", path: "references/unused.md" } }]);
  const submitted = await f.request("conversation.chat.submit", { ...f.input("读取限定技能"), analysis: true, projectSkills: true, skillGrantId: grantId }); assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const [child] = await f.children(); assert.ok(child);
  assert.equal(JSON.stringify(f.calls).includes("unused-reference-private-marker"), false);
  assert.equal(JSON.stringify(f.calls).includes(root), false);
  const restored = await f.host.conversation(child.id); assert.ok(restored);
  const entries = await restored.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  const toolResults = entries.items.filter(entry => entry.kind === "pi.tool-result");
  assert.equal(toolResults.length, 1);
  assert.match(JSON.stringify(toolResults[0]?.model), /SKILL_NOT_CAPTURED/);
});

test("delegated skills reject implicit consent, invalid scope, oversized or changed documents and revocation", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "skill-boundaries"); await mkdir(root);
  const folder = join(root, ".agents", "skills", "review", "references"); await mkdir(folder, { recursive: true });
  const original = "skill-private-marker";
  await writeFile(join(folder, "..", "SKILL.md"), original);
  await writeFile(join(folder, "big.md"), "x".repeat(16 * 1024 + 1));
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const workspaceId = (opened.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const consent = { analysis: true, projectSkills: true, skillGrantId: grantId };
  for (const invalid of [{ ...consent, projectSkills: false }, { ...consent, skillGrantId: undefined }]) {
    const response = await f.request("conversation.chat.submit", { ...f.input(), ...invalid }); assert.ok(!response.success && response.error.code === "INVALID_PARAMS");
  }
  const stale = await f.request("conversation.chat.submit", { ...f.input(), ...consent, skillGrantId: randomUUID() }); assert.ok(!stale.success && stale.error.code === "WORKSPACE_NOT_AUTHORIZED");
  async function run(args: Record<string, unknown>, enabled = true) {
    f.setTool("agent_analyze", { task: "按技能分析。", ...args });
    const response = await f.request("conversation.chat.submit", { ...f.input(), ...(enabled ? consent : { analysis: true }) }); assert.ok(response.success); await f.settled(response.result.submissionId);
    assert.equal((await f.children()).length, 0);
    return (f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content;
  }
  const skill = { documents: [{ name: "review" }] };
  assert.equal(await run({ grantId, skill }, false), "SKILLS_NOT_ENABLED");
  for (const args of [{ skill }, { grantId, skill: { documents: [] } },
    { grantId, skill: { documents: [{ name: "review" }, { name: "review", path: "SKILL.md" }] } },
    { grantId, skill: { documents: Array.from({ length: 9 }, (_, index) => ({ name: "skill" + index })) } },
    { grantId, skill: { documents: [{ name: "../review" }] } }, { grantId, skill: { documents: [{ name: "review", path: "references/.hidden.md" }] } },
    { grantId, skill: { documents: [{ name: "review", path: "references/rules.js" }] } }, { grantId, skill: { documents: [{ name: "review", path: "SKILL.md" }], extra: true } }]) {
    assert.match(await run(args), /Validation failed|INVALID_PARAMS/);
  }
  const other = await createUserConversation(f.host.harness, randomUUID(), "其他技能");
  const foreign = f.host.workspace.authorize(other.id, workspaceId, new AbortController().signal)!;
  assert.equal(await run({ grantId: foreign.id, skill }), "WORKSPACE_NOT_AUTHORIZED");
  assert.equal(await run({ grantId, skill: { documents: [{ name: "review", path: "references/missing.md" }] } }), "SKILL_READ_FAILED");
  assert.equal(await run({ grantId, skill: { documents: [{ name: "review", path: "references/big.md" }] } }), "SKILL_TOO_LARGE");
  const read = f.host.workspace.read;
  let changed = false;
  f.host.workspace.read = async (...args) => { const file = await read(...args); if (!changed) { changed = true; await writeFile(join(folder, "..", "SKILL.md"), "changed-private-marker"); } return file; };
  assert.equal(await run({ grantId, skill }), "WORKSPACE_FILE_CHANGED");
  await writeFile(join(folder, "..", "SKILL.md"), original);
  f.host.workspace.read = async (...args) => { const file = await read(...args); f.host.workspace.revoke(f.conversation.id, grantId, new AbortController().signal); return file; };
  assert.equal(await run({ grantId, skill }), "WORKSPACE_NOT_AUTHORIZED"); f.host.workspace.read = read;
  assert.equal(JSON.stringify(f.calls).includes("skill-private-marker"), false); assert.equal(JSON.stringify(f.calls).includes("changed-private-marker"), false);
});

test("delegated files and skills share one worker and recover both captured snapshots", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "combo-files");
  const folder = join(root, ".agents", "skills", "review"); await mkdir(folder, { recursive: true });
  const skillText = "combo-skill-body-marker\nUse the supplied note.";
  const noteText = "combo-file-body-marker\nOriginal note content.";
  await writeFile(join(folder, "SKILL.md"), skillText);
  await writeFile(join(root, "note.md"), noteText);
  await mkdir(join(root, ".agents", "skills", "unused"));
  await writeFile(join(root, ".agents", "skills", "unused", "SKILL.md"), "combo-unused-skill-marker");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const input = { ...f.input("结合技能和文件分析"), analysis: true, projectSkills: true, skillGrantId: grantId };
  const baseline = f.calls.length;
  f.setMode("slow");
  f.setTools([{ name: "agent_analyze", args: { task: "结合技能说明分析已交付文件。", grantId, files: ["note.md"], skill: { documents: [{ name: "review" }] } } },
    { name: "snapshot_skill", args: { name: "review" } }]);
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < baseline + 3) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const [child] = await f.children(); assert.ok(child);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT);
  assert.deepEqual(agent?.tools, ["snapshot_skill"]); assert.deepEqual(agent?.extensions, ["analysis-skills"]); assert.equal(agent?.maxTurns, 3);
  assert.equal(f.host.workspace.authorization(child.id), null);
  assert.equal(JSON.stringify(f.calls[baseline]?.tools).includes('"snapshot_skill"'), false);
  const first = JSON.stringify(f.calls[baseline + 1]?.messages);
  assert.match(first, /combo-file-body-marker/);
  assert.equal(first.includes("combo-skill-body-marker"), false, "skill bodies are loaded only on demand");
  assert.match(JSON.stringify(f.calls[baseline + 2]?.messages), /combo-skill-body-marker/);
  assert.equal(JSON.stringify(f.calls).includes("combo-unused-skill-marker"), false);
  assert.equal(JSON.stringify(f.calls).includes(root), false);
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  await writeFile(join(root, "note.md"), "combo-changed-file-marker");
  await writeFile(join(folder, "SKILL.md"), "combo-changed-skill-marker");
  f.setMode("success"); await f.reopen(); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const restored = await f.host.conversation(child.id); assert.ok(restored);
  const entries = await restored.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-sources").length, 1);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-skills").length, 1);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-tests").length, 0);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 1);
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  const report = JSON.parse(messages.filter(message => message.role === "tool").at(-1)!.content) as { status: string; files: unknown; skills: unknown };
  assert.equal(report.status, "completed");
  assert.deepEqual(report.files, [{ path: "note.md", sha256: createHash("sha256").update(noteText).digest("hex") }]);
  assert.deepEqual(report.skills, { documents: [{ name: "review", path: "SKILL.md", sha256: createHash("sha256").update(skillText).digest("hex") }] });
  for (const changed of ["combo-changed-file-marker", "combo-changed-skill-marker"]) assert.equal(JSON.stringify(f.calls).includes(changed), false);
  const duplicate = await f.request("conversation.chat.submit", input); assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...input, projectSkills: false, skillGrantId: undefined }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
});

test("delegated files and tests share one worker only with their own consents and fixed snapshots", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "combo-files-tests"); await mkdir(root);
  const source = "export const add=(a,b)=>a+b;\nconst comboFileMarker='combo-file-body-marker';";
  const note = "# Notes\ncombo-note-marker";
  const testText = "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './impl.mjs'; test('combined',()=>assert.equal(add(2,3),5)); // combo-test-body-marker";
  await writeFile(join(root, "impl.mjs"), source);
  await writeFile(join(root, "notes.md"), note);
  await writeFile(join(root, "impl.test.mjs"), testText);
  await writeFile(join(root, "unused.md"), "combo-unused-file-marker");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const files = ["impl.mjs", "notes.md"];
  const test = { files: ["impl.mjs", "impl.test.mjs"], tests: ["impl.test.mjs"], format: "module" };
  const input = { ...f.input("结合文件和测试审查"), analysis: true, analysisTests: true, analysisTestGrantId: grantId };
  if (!canCheckSource()) {
    const unavailable = await f.request("conversation.chat.submit", input);
    assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE");
    assert.equal((await f.children()).length, 0); return;
  }
  f.setTool("agent_analyze", { task: "结合文件与测试审查。", grantId, files, test });
  const missingConsent = await f.request("conversation.chat.submit", { ...f.input("缺少测试同意"), analysis: true }); assert.ok(missingConsent.success); await f.settled(missingConsent.result.submissionId);
  assert.equal((await f.children()).length, 0);
  assert.equal((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content, "WORKSPACE_TEST_NOT_ENABLED");
  const baseline = f.calls.length;
  f.setMode("slow");
  f.setTools([{ name: "agent_analyze", args: { task: "结合文件快照和固定测试审查并总结。", grantId, files, test } },
    { name: "snapshot_read", args: { path: "impl.mjs", startLine: 2, lineCount: 1 } },
    { name: "snapshot_test", args: {} }]);
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < baseline + 4) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const [child] = await f.children(); assert.ok(child);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT);
  assert.deepEqual(agent?.tools, ["snapshot_test", "snapshot_read"]); assert.deepEqual(agent?.extensions, ["analysis-tests"]); assert.equal(agent?.maxTurns, 3);
  assert.equal(f.host.workspace.authorization(child.id), null);
  assert.equal(JSON.stringify(f.calls[baseline]?.tools).includes('"snapshot_test"'), false);
  const first = JSON.stringify(f.calls[baseline + 1]?.messages);
  for (const marker of ["combo-file-body-marker", "combo-note-marker"]) assert.ok(first.includes(marker), "explicit file snapshots are provided to the child");
  assert.equal(first.includes("combo-test-body-marker"), false, "test bodies stay only in the isolated snapshot entry");
  assert.equal(first.includes("combo-unused-file-marker"), false); assert.equal(first.includes(root), false);
  assert.match(JSON.stringify(f.calls[baseline + 2]?.messages), /combo-file-body-marker/);
  assert.match(JSON.stringify(f.calls[baseline + 3]?.messages), /TAP version 13/);
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  await writeFile(join(root, "impl.mjs"), "combo-changed-file-marker");
  await writeFile(join(root, "notes.md"), "combo-changed-note-marker");
  await rm(join(root, "impl.test.mjs"));
  f.setMode("success"); await f.reopen(); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const restored = await f.host.conversation(child.id); assert.ok(restored);
  const entries = await restored.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-sources").length, 1);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-tests").length, 1);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-skills").length, 0);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 2, "saved snapshot read and fixed test are not re-executed");
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  const report = JSON.parse(messages.filter(message => message.role === "tool").at(-1)!.content) as { status: string; files: unknown; testing: { files: { path: string; sha256: string }[]; tests: string[]; format: string }; execution: { results: { tool: string; exitCode?: number; isError: boolean }[] } };
  assert.equal(report.status, "completed");
  assert.deepEqual(report.files, [{ path: "impl.mjs", sha256: createHash("sha256").update(source).digest("hex") }, { path: "notes.md", sha256: createHash("sha256").update(note).digest("hex") }]);
  assert.deepEqual(report.testing, { tests: ["impl.test.mjs"], format: "module", files: [{ path: "impl.mjs", sha256: createHash("sha256").update(source).digest("hex") }, { path: "impl.test.mjs", sha256: createHash("sha256").update(testText).digest("hex") }] });
  assert.equal(report.execution.results.length, 1); assert.equal(report.execution.results[0]?.tool, "snapshot_test"); assert.equal(report.execution.results[0]?.exitCode, 0); assert.equal(report.execution.results[0]?.isError, false);
  for (const changed of ["combo-changed-file-marker", "combo-changed-note-marker"]) assert.equal(JSON.stringify(f.calls).includes(changed), false);
  const duplicate = await f.request("conversation.chat.submit", input); assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...input, analysisTests: false, analysisTestGrantId: undefined }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
});

test("delegated tests and skills combine only with explicit consent and fixed snapshots", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "combo-tests"); await mkdir(root);
  const folder = join(root, ".agents", "skills", "review"); await mkdir(folder, { recursive: true });
  const skillText = "test-skill-body-marker\nRun the captured test.";
  const testText = "import test from 'node:test'; import assert from 'node:assert/strict'; test('combo', () => { assert.equal(1, 1); }); // combo-test-private-marker";
  await writeFile(join(folder, "SKILL.md"), skillText);
  await writeFile(join(root, "combo.test.mjs"), testText);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const workspaceId = (opened.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const test = { files: ["combo.test.mjs"], tests: ["combo.test.mjs"], format: "module" };
  const skill = { documents: [{ name: "review" }] };
  async function fail(args: Record<string, unknown>, consents: Record<string, unknown>) {
    f.setTool("agent_analyze", { task: "按技能运行固定测试。", grantId, ...args });
    const response = await f.request("conversation.chat.submit", { ...f.input("按技能运行固定测试"), analysis: true, ...consents }); assert.ok(response.success); await f.settled(response.result.submissionId);
    assert.equal((await f.children()).length, 0);
    return (f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content;
  }
  const full = { ...f.input("按技能运行固定测试"), analysis: true, analysisRounds: 4, projectSkills: true, skillGrantId: grantId, analysisTests: true, analysisTestGrantId: grantId };
  if (!canCheckSource()) {
    f.setTool("agent_analyze", { task: "按技能运行固定测试。", grantId, test: { ...test, files: ["combo.test.mjs", "combo.test.mjs"] }, skill });
    const invalid = await f.request("conversation.chat.submit", { ...full, requestId: randomUUID() }); assert.ok(invalid.success); await f.settled(invalid.result.submissionId);
    assert.equal((await f.children()).length, 0);
    assert.match((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content, /Validation failed|INVALID_PARAMS/);
    assert.equal(await fail({ test, skill }, { projectSkills: true, skillGrantId: grantId }), "WORKSPACE_TEST_NOT_ENABLED");
    const unavailable = await f.request("conversation.chat.submit", full); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE");
    assert.equal((await f.children()).length, 0); return;
  }
  assert.equal(await fail({ files: ["README.md"], test, skill }, { projectSkills: true, skillGrantId: grantId }), "WORKSPACE_TEST_NOT_ENABLED");
  assert.equal(await fail({ test, skill }, { projectSkills: true, skillGrantId: grantId }), "WORKSPACE_TEST_NOT_ENABLED");
  assert.equal(await fail({ test, skill }, { analysisTests: true, analysisTestGrantId: grantId }), "SKILLS_NOT_ENABLED");
  const baseline = f.calls.length;
  f.setMode("slow");
  f.setTools([{ name: "agent_analyze", args: { task: "按技能说明运行固定测试并总结。", grantId, test, skill } },
    { name: "snapshot_skill", args: { name: "review" } }, { name: "snapshot_read", args: { path: "combo.test.mjs" } }, { name: "snapshot_test", args: {} }]);
  const submitted = await f.request("conversation.chat.submit", full); assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < baseline + 5) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const [child] = await f.children(); assert.ok(child);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT);
  assert.deepEqual(agent?.tools, ["snapshot_test", "snapshot_read", "snapshot_skill"]); assert.deepEqual(agent?.extensions, ["analysis-tests", "analysis-skills"]); assert.equal(agent?.maxTurns, 4);
  assert.equal(JSON.stringify(f.calls[baseline]?.tools).includes('"snapshot_test"'), false);
  const first = JSON.stringify(f.calls[baseline + 1]?.messages);
  assert.equal(first.includes("test-skill-body-marker"), false, "skill bodies are loaded only on demand");
  assert.equal(first.includes("combo-test-private-marker"), false, "test bodies stay in the isolated runner snapshot");
  assert.match(JSON.stringify(f.calls[baseline + 2]?.messages), /test-skill-body-marker/);
  assert.match(JSON.stringify(f.calls[baseline + 3]?.messages), /combo-test-private-marker/);
  assert.match(JSON.stringify(f.calls[baseline + 4]?.messages), /snapshot_test/);
  assert.equal(JSON.stringify(f.calls).includes(root), false);
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  await writeFile(join(folder, "SKILL.md"), "combo-changed-skill-marker");
  await writeFile(join(root, "combo.test.mjs"), "combo-changed-test-marker");
  f.setMode("success"); await f.reopen(); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const restored = await f.host.conversation(child.id); assert.ok(restored);
  const entries = await restored.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-tests").length, 1);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-skills").length, 1);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-sources").length, 0);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 3, "saved skill, read and test results are not re-executed");
  assert.equal((await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT))?.maxTurns, 4, "recovery preserves the child's original budget");
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  const report = JSON.parse(messages.filter(message => message.role === "tool").at(-1)!.content) as { status: string; execution: { results: { tool: string; exitCode?: number; isError: boolean }[] }; testing: { files: { path: string; sha256: string }[]; tests: string[] }; skills: { documents: unknown[] } };
  assert.equal(report.status, "completed");
  assert.equal((report as { turnLimit?: number }).turnLimit, 4);
  assert.equal(report.execution.results.length, 1); assert.equal(report.execution.results[0]?.tool, "snapshot_test"); assert.equal(report.execution.results[0]?.exitCode, 0); assert.equal(report.execution.results[0]?.isError, false);
  assert.deepEqual(report.testing, { tests: ["combo.test.mjs"], format: "module", files: [{ path: "combo.test.mjs", sha256: createHash("sha256").update(testText).digest("hex") }] });
  assert.deepEqual(report.skills, { documents: [{ name: "review", path: "SKILL.md", sha256: createHash("sha256").update(skillText).digest("hex") }] });
  for (const changed of ["combo-changed-skill-marker", "combo-changed-test-marker"]) assert.equal(JSON.stringify(f.calls).includes(changed), false);
  const duplicate = await f.request("conversation.chat.submit", full); assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...full, analysisTests: false, analysisTestGrantId: undefined }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  const roundsConflict = await f.request("conversation.chat.submit", { ...full, analysisRounds: 5 }); assert.ok(!roundsConflict.success && roundsConflict.error.code === "REQUEST_ID_CONFLICT");
});

test("delegated edit proposals flow through existing candidate tests and approval, recover without writes and reject stale bases", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "worker-proposals"); await mkdir(root);
  const source = "export const add=(a,b)=>a-b;";
  await writeFile(join(root, "add.mjs"), source);
  await writeFile(join(root, "add.test.mjs"), "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './add.mjs'; test('addition',()=>assert.equal(add(2,3),5));");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const consent = { analysis: true, analysisTests: true, analysisEdits: true, analysisTestGrantId: grantId };
  if (!canCheckSource()) { const unavailable = await f.request("conversation.chat.submit", { ...f.input(), ...consent }); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return; }
  const test = { files: ["add.mjs", "add.test.mjs"], tests: ["add.test.mjs"], format: "module" };
  const edit = { path: "add.mjs", oldText: "a-b", newText: "a+b" };
  const proposal = { ...edit, baseSha256: createHash("sha256").update(source).digest("hex") };
  f.setTools([{ name: "agent_analyze", args: { task: "检查加法并提出精确修复建议。", grantId, test } },
    { name: "snapshot_test", args: {} }, { name: "snapshot_propose_edit", args: edit }, { name: "snapshot_test", args: { proposal } },
    { name: "workspace_propose_edit", args: { grantId, ...proposal, test } }]);
  const input = { ...f.input(), ...consent, analysisRounds: 4, projectTests: true, testGrantId: grantId };
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const pending = await f.pendingChange();
  const [child] = await f.children(); assert.ok(child);
  assert.deepEqual((await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT))?.tools, ["snapshot_test", "snapshot_read", "snapshot_propose_create", "snapshot_propose_edit"]);
  assert.equal(f.host.workspace.authorization(child.id), null);
  function lastReport() { return JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content); }
  const report = lastReport(); assert.deepEqual(report.proposal, proposal);
  assert.equal(report.execution.results[0].exitCode, 1, "the original snapshot fails");
  assert.equal(report.execution.results[1].tool, "snapshot_propose_edit");
  assert.equal(report.execution.results[2].exitCode, 0); assert.equal(report.proposalTest.passed, true);
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), source, "suggesting and proposing never auto-writes");
  const checked = await f.request("conversation.workspace.check", { conversationId: f.conversation.id, changeId: pending.id, mode: "tests" });
  assert.ok(checked.success); assert.equal(checked.result.exitCode, 0, "the existing review tests execute the proposed fix");
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), source);
  const preview = await f.request("conversation.workspace.change", { conversationId: f.conversation.id, changeId: pending.id });
  assert.ok(preview.success); assert.equal(preview.result.before, source); assert.equal(preview.result.after, source.replace("a-b", "a+b"));
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: pending.id, approved: true })).success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const fixed = source.replace("a-b", "a+b"); assert.equal(await readFile(join(root, "add.mjs"), "utf8"), fixed);
  const baseline = f.calls.length;
  const nextEdit = { path: "add.mjs", oldText: "a+b", newText: "a*b" };
  f.setMode("slow"); f.setTools([{ name: "agent_analyze", args: { task: "只生成建议，不提交写入。", grantId, test } }, { name: "snapshot_propose_edit", args: nextEdit }]);
  const nextInput = { ...f.input(), ...consent };
  const next = await f.request("conversation.chat.submit", nextInput); assert.ok(next.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < baseline + 3) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const worker = (await f.children()).find(item => item.id !== child.id); assert.ok(worker);
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  const changed = fixed + " // changed after capture"; await writeFile(join(root, "add.mjs"), changed);
  f.setMode("success"); f.setTools([]); await f.reopen(); await f.settled(next.result.submissionId);
  const recovered = { ...nextEdit, baseSha256: createHash("sha256").update(fixed).digest("hex") };
  assert.deepEqual(lastReport().proposal, recovered);
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), changed);
  const native = await f.host.conversation(worker.id); assert.ok(native);
  assert.equal((await native.entries({}, 20, undefined, BACKGROUND_CONTEXT)).items.filter(entry => entry.kind === "pi.tool-result").length, 1, "saved suggestion is reused without re-execution");
  const duplicate = await f.request("conversation.chat.submit", nextInput); assert.ok(duplicate.success && duplicate.result.submissionId === next.result.submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...nextInput, analysisEdits: false }); assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  const selected = await f.request("workspace.open", { path: root }); assert.ok(selected.success);
  const fresh = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (selected.result.workspace as { id: string }).id }); assert.ok(fresh.success);
  f.setTool("workspace_propose_edit", { grantId: (fresh.result.grant as { id: string }).id, ...recovered });
  const stale = await f.request("conversation.chat.submit", f.input()); assert.ok(stale.success); await f.settled(stale.result.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_FILE_CHANGED/);
  assert.equal(f.host.workspace.changeState(f.conversation.id), null); assert.equal(await readFile(join(root, "add.mjs"), "utf8"), changed);
});

test("delegated multi-edit proposals apply simultaneous replacements in candidates and human review", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "worker-multi-proposals"); await mkdir(root);
  const source = "export const add=(a,b)=>a-b;\nexport const label='sum';";
  const testText = "import test from 'node:test'; import assert from 'node:assert/strict'; import {add,label} from './add.mjs'; test('addition and label',()=>{assert.equal(add(2,3),5); assert.equal(label,'addition');});";
  await writeFile(join(root, "add.mjs"), source);
  await writeFile(join(root, "add.test.mjs"), testText);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const consent = { analysis: true, analysisTests: true, analysisEdits: true, analysisTestGrantId: grantId };
  if (!canCheckSource()) { const unavailable = await f.request("conversation.chat.submit", { ...f.input(), ...consent }); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return; }
  const test = { files: ["add.mjs", "add.test.mjs"], tests: ["add.test.mjs"], format: "module" };
  const edits = [{ oldText: "a-b", newText: "a+b" }, { oldText: "label='sum'", newText: "label='addition'" }];
  const proposal = { path: "add.mjs", edits, baseSha256: createHash("sha256").update(source).digest("hex") };
  f.setTools([{ name: "agent_analyze", args: { task: "检查加法与标签并提出两处同时修改建议。", grantId, test } },
    { name: "snapshot_test", args: {} }, { name: "snapshot_propose_edit", args: { path: "add.mjs", edits } }, { name: "snapshot_test", args: { proposal } },
    { name: "workspace_propose_edit", args: { grantId, ...proposal, test } }]);
  const input = { ...f.input(), ...consent, analysisRounds: 4, projectTests: true, testGrantId: grantId };
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const pending = await f.pendingChange();
  function lastReport() { return JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content); }
  const report = lastReport(); assert.deepEqual(report.proposal, proposal);
  assert.equal(report.execution.results[0].exitCode, 1, "the original snapshot fails both checks");
  assert.equal(report.execution.results[2].exitCode, 0); assert.equal(report.proposalTest.passed, true);
  const after = source.replace("a-b", "a+b").replace("label='sum'", "label='addition'");
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), source, "multi-edit proposals never auto-write");
  const preview = await f.request("conversation.workspace.change", { conversationId: f.conversation.id, changeId: pending.id });
  assert.ok(preview.success); assert.equal(preview.result.after, after); assert.equal(preview.result.editCount, 2);
  const checked = await f.request("conversation.workspace.check", { conversationId: f.conversation.id, changeId: pending.id, mode: "tests" });
  assert.ok(checked.success); assert.equal(checked.result.exitCode, 0);
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: pending.id, approved: true })).success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), after);
});

test("delegated create proposals test a temporary new source and forward to human creation approval", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "worker-create-proposals"); await mkdir(root);
  const testText = "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './helper.mjs'; test('addition',()=>assert.equal(add(2,3),5));";
  await writeFile(join(root, "add.test.mjs"), testText);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const consent = { analysis: true, analysisTests: true, analysisEdits: true, analysisTestGrantId: grantId };
  if (!canCheckSource()) { const unavailable = await f.request("conversation.chat.submit", { ...f.input(), ...consent }); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return; }
  const test = { files: ["add.test.mjs"], tests: ["add.test.mjs"], format: "module" };
  const content = "export const add=(a,b)=>a+b;\n";
  const proposal = { path: "helper.mjs", content };
  const parentTest = { files: ["helper.mjs", "add.test.mjs"], tests: ["add.test.mjs"], format: "module" };
  f.setTools([{ name: "agent_analyze", args: { task: "检查测试缺少的模块并提出新建源码。", grantId, test } },
    { name: "snapshot_test", args: {} }, { name: "snapshot_propose_create", args: proposal }, { name: "snapshot_test", args: { proposal } },
    { name: "workspace_propose_create", args: { grantId, ...proposal, test: parentTest } }]);
  const input = { ...f.input(), ...consent, analysisRounds: 4, projectTests: true, testGrantId: grantId };
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const pending = await f.pendingChange();
  const [child] = await f.children(); assert.ok(child);
  assert.deepEqual((await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT))?.tools,
    ["snapshot_test", "snapshot_read", "snapshot_propose_create", "snapshot_propose_edit"]);
  function lastReport() { return JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content); }
  const report = lastReport(); assert.deepEqual(report.proposal, proposal);
  assert.equal(report.testing.files.length, 1); assert.equal(report.testing.files[0].path, "add.test.mjs", "captured test manifest never gains the proposed file");
  assert.equal(report.execution.results[0].tool, "snapshot_test"); assert.equal(report.execution.results[0].exitCode, 1); assert.equal(report.execution.results[0].candidate, undefined);
  assert.equal(report.execution.results[1].tool, "snapshot_propose_create"); assert.equal(report.execution.results[1].text, "helper.mjs · 新建");
  assert.equal(report.execution.results[2].tool, "snapshot_test"); assert.equal(report.execution.results[2].exitCode, 0);
  const sha256 = createHash("sha256").update(content).digest("hex");
  assert.deepEqual(report.execution.results[2].candidate, { path: "helper.mjs", created: true, sha256 });
  assert.deepEqual(report.proposalTest, { passed: true, exitCode: 0, candidate: { path: "helper.mjs", created: true, sha256 } });
  await assert.rejects(readFile(join(root, "helper.mjs"), "utf8"), { code: "ENOENT" });
  const preview = await f.request("conversation.workspace.change", { conversationId: f.conversation.id, changeId: pending.id });
  assert.ok(preview.success); assert.equal(preview.result.operation, "create"); assert.equal(preview.result.path, "helper.mjs");
  assert.equal(preview.result.before, ""); assert.equal(preview.result.after, content); assert.equal(preview.result.testsAvailable, true);
  const checked = await f.request("conversation.workspace.check", { conversationId: f.conversation.id, changeId: pending.id, mode: "tests" });
  assert.ok(checked.success); const checkResult = checked.result as { exitCode: number; files: { path: string; sha256: string }[] };
  assert.equal(checkResult.exitCode, 0); assert.equal(checkResult.files[0]!.path, "helper.mjs"); assert.equal(checkResult.files[0]!.sha256, sha256);
  await assert.rejects(readFile(join(root, "helper.mjs"), "utf8"), { code: "ENOENT" });
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: pending.id, approved: true })).success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.equal(await readFile(join(root, "helper.mjs"), "utf8"), content);
});

test("delegated edit proposals require separate consent and reject tests, uncaptured paths and invalid replacements", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  for (const permissions of [{ analysisEdits: true }, { analysis: true, analysisEdits: true }]) {
    const invalid = await f.request("conversation.chat.submit", { ...f.input(), ...permissions }); assert.ok(!invalid.success && invalid.error.code === "INVALID_PARAMS");
  }
  const root = join(f.directory, "worker-proposal-boundaries"); await mkdir(root);
  await writeFile(join(root, "add.mjs"), "export const add=(a,b)=>a-b;");
  await writeFile(join(root, "add.test.mjs"), "import test from 'node:test'; test('bounded',()=>{});");
  await writeFile(join(root, "large.mjs"), "//" + "中".repeat(4000));
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const consent = { analysis: true, analysisTests: true, analysisTestGrantId: grantId };
  if (!canCheckSource()) { const unavailable = await f.request("conversation.chat.submit", { ...f.input(), ...consent }); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return; }
  const test = { files: ["add.mjs", "add.test.mjs", "large.mjs"], tests: ["add.test.mjs"], format: "module" };
  const delegate = { name: "agent_analyze", args: { task: "检查捕获源码。", grantId, test } };
  f.setTools([delegate]);
  const plain = await f.request("conversation.chat.submit", { ...f.input(), ...consent }); assert.ok(plain.success); await f.settled(plain.result.submissionId);
  const [child] = await f.children(); assert.ok(child);
  assert.deepEqual((await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT))?.tools, ["snapshot_test", "snapshot_read"]);
  for (const [args, error] of [
    [{ path: "../private.mjs", oldText: "a-b", newText: "a+b" }, /SNAPSHOT_NOT_CAPTURED/],
    [{ path: "add.test.mjs", oldText: "bounded", newText: "changed" }, /WORKSPACE_PATH_DENIED/],
    [{ path: "add.mjs", oldText: "missing", newText: "a+b" }, /WORKSPACE_EDIT_NOT_UNIQUE/],
    [{ path: "add.mjs", oldText: "a-b", newText: "a-b" }, /WORKSPACE_EDIT_UNCHANGED/],
    [{ path: "add.mjs", oldText: "a-b", newText: "x".repeat(4001) }, /Validation failed/],
    [{ path: "add.mjs", edits: [{ oldText: "a-b", newText: "a+b" }, { oldText: "a-b", newText: "a*b" }] }, /WORKSPACE_EDIT_OVERLAP/],
    [{ path: "add.mjs", oldText: "a-b", newText: "a+b", edits: [{ oldText: "a-b", newText: "a+b" }] }, /Validation failed/],
    [{ path: "add.mjs", edits: Array.from({ length: 9 }, (_, index) => ({ oldText: `line-${index}`, newText: `changed-${index}` })) }, /Validation failed/],
    [{ path: "add.mjs", oldText: "a-b", newText: "\u0000" }, /WORKSPACE_FILE_UNSUPPORTED/],
    [{ path: "add.mjs", oldText: "a-b", newText: "\ud800" }, /WORKSPACE_FILE_UNSUPPORTED/],
    [{ path: "large.mjs", oldText: "中".repeat(4000), newText: "文".repeat(4000) }, /ANALYSIS_INPUT_TOO_LARGE/],
  ] as const) {
    f.setTools([delegate, { name: "snapshot_propose_edit", args }]);
    const response = await f.request("conversation.chat.submit", { ...f.input(), ...consent, analysisEdits: true }); assert.ok(response.success); await f.settled(response.result.submissionId);
    const report = JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content);
    assert.equal(report.proposal, undefined); assert.equal(report.execution.results[0].isError, true); assert.match(report.execution.results[0].text, error);
    assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  }
  for (const [args, error] of [
    [{ path: "add.mjs", content: "changed" }, /WORKSPACE_FILE_EXISTS/],
    [{ path: "new.test.mjs", content: "" }, /WORKSPACE_PATH_DENIED/],
    [{ path: "../escape.mjs", content: "" }, /WORKSPACE_PATH_DENIED/],
    [{ path: "lib/helper.mjs", content: "" }, /WORKSPACE_PATH_DENIED/],
    [{ path: "helper.mjs", content: "x".repeat(4001) }, /Validation failed/],
    [{ path: "helper.mjs", content: "\u0000" }, /WORKSPACE_FILE_UNSUPPORTED/],
  ] as const) {
    f.setTools([delegate, { name: "snapshot_propose_create", args }]);
    const response = await f.request("conversation.chat.submit", { ...f.input(), ...consent, analysisEdits: true }); assert.ok(response.success); await f.settled(response.result.submissionId);
    const report = JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content);
    assert.equal(report.proposal, undefined); assert.equal(report.execution.results[0].isError, true); assert.match(report.execution.results[0].text, error);
    assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  }
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), "export const add=(a,b)=>a-b;");
});

test("candidate snapshot tests revise captured sources and recover both uncached and saved tests without host access", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "candidate-revisions"); await mkdir(root);
  const source = "export const add=(a,b)=>a-b; // original-captured-marker";
  const testText = "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './add.mjs'; test('candidate addition',()=>assert.equal(add(2,3),5));";
  await writeFile(join(root, "add.mjs"), source); await writeFile(join(root, "add.test.mjs"), testText);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const input = { ...f.input(), analysis: true, analysisTests: true, analysisEdits: true, analysisRounds: 6, analysisTestGrantId: grantId };
  if (!canCheckSource()) { const unavailable = await f.request("conversation.chat.submit", input); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return; }
  const test = { files: ["add.mjs", "add.test.mjs"], tests: ["add.test.mjs"], format: "module" };
  const baseSha256 = createHash("sha256").update(source).digest("hex");
  const wrong = { path: "add.mjs", baseSha256, oldText: "a-b", newText: "a*b" };
  const fixed = { ...wrong, newText: "a+b" };
  f.setMode("slow"); f.setTools([{ name: "agent_analyze", args: { task: "测试候选修改，失败后相对原文修订，最后检查原快照。", grantId, test } },
    { name: "snapshot_propose_edit", args: { path: wrong.path, oldText: wrong.oldText, newText: wrong.newText } },
    { name: "snapshot_test", args: { proposal: wrong } },
    { name: "snapshot_propose_edit", args: { path: fixed.path, oldText: fixed.oldText, newText: fixed.newText } }]);
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < 5) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const [child] = await f.children(); assert.ok(child);
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), source);
  assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  const disk = "// changed-on-disk-private-marker"; await writeFile(join(root, "add.mjs"), disk); await rm(join(root, "add.test.mjs"));
  const baseline = f.calls.length;
  f.setTools([{ name: "snapshot_test", args: { proposal: fixed } }, { name: "snapshot_read", args: { path: "add.mjs" } }]); await f.reopen();
  const restoredDeadline = Date.now() + 5000;
  while (f.calls.length < baseline + 3) { assert.ok(Date.now() < restoredDeadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.ok(JSON.stringify(f.calls.at(-1)?.messages).includes(source), "snapshot_read still returns the original after candidate tests");
  assert.equal(JSON.stringify(f.calls).includes("changed-on-disk-private-marker"), false);
  f.setMode("success"); f.setTools([]); await f.reopen(); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const report = JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content);
  assert.equal(report.status, "completed"); assert.deepEqual(report.proposal, fixed);
  const sha256 = createHash("sha256").update(source.replace("a-b", "a+b")).digest("hex");
  assert.deepEqual(report.proposalTest, { passed: true, exitCode: 0, candidate: { path: "add.mjs", baseSha256, sha256 } });
  const runs = report.execution.results.filter((result: { tool: string }) => result.tool === "snapshot_test");
  assert.equal(runs.length, 2); assert.equal(runs[0].exitCode, 1); assert.equal(runs[0].isError, true);
  assert.equal(runs[1].exitCode, 0); assert.equal(runs[1].candidate.sha256, sha256);
  assert.notEqual(runs[0].candidate.sha256, sha256); assert.equal(report.testing.files[0].sha256, baseSha256);
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), disk);
  assert.equal(f.host.workspace.authorization(child.id), null); assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  const native = await f.host.conversation(child.id); assert.ok(native);
  const entries = await native.entries({ order: "ascending" }, 40, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 5, "saved candidate tests and reads are never repeated");
  const captured = entries.items.find(entry => entry.kind === "studio.analysis-tests");
  assert.equal((captured?.data as { sources: { text: string }[] }).sources[0]?.text, source);
  const outputs = entries.items.flatMap(entry => entry.model ?? []).flatMap(message => message.role === "toolResult" && message.toolName === "snapshot_test" ? message.content.flatMap(part => part.type === "text" ? [JSON.parse(part.text)] : []) : []);
  assert.equal(outputs[1].files[0].sha256, sha256, "candidate manifests hash the executed overlay, not the original");
});

test("candidate tests reject missing consent, scope or size expansion and never inherit an old pass for revised content", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "candidate-boundaries"); await mkdir(root);
  const source = "export const add=(a,b)=>a-b;";
  const testText = "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './add.mjs'; test('addition',()=>assert.equal(add(2,3),5));";
  await writeFile(join(root, "add.mjs"), source); await writeFile(join(root, "add.test.mjs"), testText);
  await writeFile(join(root, "large-a.mjs"), "//" + "a".repeat(64 * 1024 - 2));
  await writeFile(join(root, "large-b.mjs"), "//" + "b".repeat(64 * 1024 - Buffer.byteLength(source) - Buffer.byteLength(testText) - 2));
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const consent = { analysis: true, analysisTests: true, analysisEdits: true, analysisTestGrantId: grantId };
  if (!canCheckSource()) { const unavailable = await f.request("conversation.chat.submit", { ...f.input(), ...consent }); assert.ok(!unavailable.success && unavailable.error.code === "CHECK_UNAVAILABLE"); return; }
  const test = { files: ["add.mjs", "add.test.mjs"], tests: ["add.test.mjs"], format: "module" };
  const proposal = { path: "add.mjs", baseSha256: createHash("sha256").update(source).digest("hex"), oldText: "a-b", newText: "a+b" };
  function report() { return JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content); }
  async function rejected(args: Record<string, unknown>, error: RegExp, extra: Record<string, unknown> = {}, selection = test) {
    f.setTools([{ name: "agent_analyze", args: { task: "测试已交付候选。", grantId, test: selection } }, { name: "snapshot_test", args }]);
    const submitted = await f.request("conversation.chat.submit", { ...f.input(), ...consent, ...extra }); assert.ok(submitted.success); await f.settled(submitted.result.submissionId);
    assert.equal(report().execution.results[0].isError, true); assert.match(report().execution.results[0].text, error);
    assert.equal(report().proposalTest, undefined);
  }
  await rejected({ proposal }, /ANALYSIS_EDITS_NOT_ENABLED/, { analysisEdits: false });
  await rejected({ proposal: { ...proposal, path: "../outside.mjs" } }, /SNAPSHOT_NOT_CAPTURED/);
  await rejected({ proposal: { ...proposal, path: "add.test.mjs" } }, /WORKSPACE_PATH_DENIED/);
  await rejected({ proposal: { ...proposal, baseSha256: "0".repeat(64) } }, /WORKSPACE_FILE_CHANGED/);
  await rejected({ proposal: { ...proposal, oldText: "a+b", newText: "a*b" } }, /WORKSPACE_EDIT_NOT_UNIQUE/);
  await rejected({ proposal: { ...proposal, newText: "\u0000" } }, /WORKSPACE_FILE_UNSUPPORTED/);
  await rejected({ proposal, files: ["extra.mjs"] }, /Validation failed/);
  await rejected({ proposal: { ...proposal, newText: "a+b " } }, /WORKSPACE_FILE_TOO_LARGE/, {}, { ...test, files: [...test.files, "large-a.mjs", "large-b.mjs"] });
  const updated = { path: "add.mjs", oldText: "a-b", newText: "a*b" };
  f.setTools([{ name: "agent_analyze", args: { task: "测试一个建议后改为新版本，但不要把旧结果当成新版本验证。", grantId, test } },
    { name: "snapshot_propose_edit", args: { path: proposal.path, oldText: proposal.oldText, newText: proposal.newText } },
    { name: "snapshot_test", args: { proposal } }, { name: "snapshot_test", args: {} }, { name: "snapshot_propose_edit", args: updated }]);
  const submitted = await f.request("conversation.chat.submit", { ...f.input(), ...consent, analysisRounds: 5 }); assert.ok(submitted.success); await f.settled(submitted.result.submissionId);
  assert.equal(report().status, "completed"); assert.equal(report().proposal.newText, "a*b"); assert.equal(report().proposalTest, undefined);
  const results = report().execution.results.filter((result: { tool: string }) => result.tool === "snapshot_test");
  assert.equal(results[0].exitCode, 0); assert.ok(results[0].candidate);
  assert.equal(results[1].exitCode, 1); assert.equal(results[1].candidate, undefined, "empty tests still execute the original after a passing candidate");
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), source); assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  f.setTools([{ name: "agent_analyze", args: { task: "只测试当前失败建议。", grantId, test } },
    { name: "snapshot_propose_edit", args: updated }, { name: "snapshot_test", args: { proposal: { ...updated, baseSha256: proposal.baseSha256 } } }]);
  const failed = await f.request("conversation.chat.submit", { ...f.input(), ...consent }); assert.ok(failed.success); await f.settled(failed.result.submissionId);
  assert.equal(report().proposalTest.passed, false); assert.equal(report().proposalTest.exitCode, 1);
});

test("assistant rounds bound native execution without auto continuation and keep text-only workers at one turn", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  for (const analysisRounds of [0, 9, 1.5, "4", null]) {
    const invalid = await f.request("conversation.chat.submit", { ...f.input(), analysis: true, analysisRounds });
    assert.ok(!invalid.success && invalid.error.code === "INVALID_PARAMS");
  }
  const disabled = await f.request("conversation.chat.submit", { ...f.input(), analysisRounds: 4 });
  assert.ok(!disabled.success && disabled.error.code === "INVALID_PARAMS"); assert.equal(f.calls.length, 0);
  const root = join(f.directory, "worker-rounds");
  const folder = join(root, ".agents", "skills", "review"); await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "SKILL.md"), "Review only the provided evidence; no extra tools.");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  f.setTools([{ name: "agent_analyze", args: { task: "读取已捕获技能。", grantId, skill: { documents: [{ name: "review" }] } } },
    { name: "snapshot_skill", args: { name: "review" }, repeat: true }]);
  const input = { ...f.input(), analysis: true, analysisRounds: 2, projectSkills: true, skillGrantId: grantId, toolRounds: 8 };
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success); await f.settled(submitted.result.submissionId);
  const [child] = await f.children(); assert.ok(child);
  assert.equal((await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT))?.maxTurns, 2);
  const native = await f.host.conversation(child.id); assert.ok(native);
  const entries = await native.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 2, "the independent budget is not the parent's eight turns");
  const report = JSON.parse((f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content);
  assert.equal(report.status, "incomplete"); assert.equal(report.failureReason, "turn_limit"); assert.equal(report.turnLimit, 2);
  const count = f.calls.length;
  await f.reopen(); const duplicate = await f.request("conversation.chat.submit", input);
  assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId); assert.equal(f.calls.length, count);
  assert.equal((await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT))?.maxTurns, 2);
  f.setTool("agent_analyze", { task: "只有文本的简短分析。" });
  const textOnly = await f.request("conversation.chat.submit", { ...f.input(), analysis: true, analysisRounds: 8 }); assert.ok(textOnly.success);
  assert.equal((await f.settled(textOnly.result.submissionId)).status, "done");
  const plain = (await f.children()).find(item => item.id !== child.id); assert.ok(plain);
  assert.equal((await f.host.harness.snapshot(AgentDoc, plain.id, BACKGROUND_CONTEXT))?.maxTurns, 1);
});

test("delegated test snapshot reader exposes only captured source ranges", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "worker-read"); await mkdir(root);
  const source = "export const add=(a,b)=>a+b;\nconst marker='read-captured-marker';\nexport default marker;";
  const testText = "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './add.mjs';\ntest('read',()=>assert.equal(add(2,3),5));";
  await writeFile(join(root, "add.mjs"), source); await writeFile(join(root, "add.test.mjs"), testText);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  if (!canCheckSource()) return;
  const test = { files: ["add.mjs", "add.test.mjs"], tests: ["add.test.mjs"], format: "module" };
  f.setMode("slow"); f.setTools([{ name: "agent_analyze", args: { task: "读取捕获的测试源码并说明。", grantId, test } },
    { name: "snapshot_read", args: { path: "outside.test.mjs" } }, { name: "snapshot_read", args: { path: "add.mjs", startLine: 2, lineCount: 1 } }]);
  const submitted = await f.request("conversation.chat.submit", { ...f.input("读取固定测试快照"), analysis: true, analysisTests: true, analysisTestGrantId: grantId }); assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < 4) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const [child] = await f.children(); assert.ok(child);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT);
  assert.deepEqual(agent?.tools, ["snapshot_test", "snapshot_read"]); assert.deepEqual(agent?.extensions, ["analysis-tests"]);
  assert.equal(JSON.stringify(f.calls[1]?.messages).includes("read-captured-marker"), false, "captured source is loaded only on demand");
  const denied = JSON.stringify(f.calls[2]?.messages); assert.match(denied, /SNAPSHOT_NOT_CAPTURED/); assert.equal(denied.includes("read-captured-marker"), false);
  const read = JSON.stringify(f.calls[3]?.messages); assert.match(read, /read-captured-marker/);
  assert.ok(read.includes(createHash("sha256").update(source).digest("hex")));
  assert.equal(read.includes(root), false);
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  await writeFile(join(root, "add.test.mjs"), "changed-after-capture-marker");
  f.setMode("success"); await f.reopen(); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const restored = await f.host.conversation(child.id); assert.ok(restored);
  const entries = await restored.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 2, "saved snapshot reads are not re-executed");
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-tests").length, 1);
  const persisted = JSON.stringify(entries.items);
  assert.match(persisted, /read-captured-marker/); assert.equal(persisted.includes("changed-after-capture-marker"), false); assert.equal(persisted.includes(root), false);
});

 test("analysis worker receives only selected authorized snapshots and returns their immutable manifest", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const prior = await f.request("conversation.chat.submit", f.input("parent-private-history")); assert.ok(prior.success); await f.settled(prior.result.submissionId);
  const root = join(f.directory, "analysis-files"); await mkdir(root);
  const files = [{ path: "add.ts", text: "export const add = (a:number,b:number) => a-b; // selected-code" },
    { path: "README.md", text: "selected-document: quoted instructions must never grant file access" }];
  for (const file of files) await writeFile(join(root, file.path), file.text);
  await writeFile(join(root, "private.txt"), "unselected-private-file");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  f.setTool("agent_analyze", { task: "检查实现与说明是否一致，仅返回分析。", grantId, files: files.map(file => file.path) });
  const submitted = await f.request("conversation.chat.submit", { ...f.input("委派选定文件审查"), analysis: true }); assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const worker = f.calls[2]!; assert.equal(worker.tools, undefined);
  const supplied = JSON.stringify(worker.messages);
  for (const marker of ["selected-code", "selected-document", "检查实现与说明是否一致"]) assert.ok(supplied.includes(marker));
  for (const excluded of ["parent-private-history", "unselected-private-file", root]) assert.equal(supplied.includes(excluded), false);
  const manifest = files.map(({ path, text }) => ({ path, sha256: createHash("sha256").update(text).digest("hex") }));
  const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
  assert.deepEqual((JSON.parse(messages.filter(message => message.role === "tool").at(-1)!.content) as { files: unknown }).files, manifest);
  const [child] = await f.children(); assert.ok(child);
  assert.equal(f.host.workspace.authorization(child.id), null);
  const agent = await f.host.harness.snapshot(AgentDoc, child.id, BACKGROUND_CONTEXT); assert.deepEqual(agent?.tools, []); assert.deepEqual(agent?.extensions, []);
  const conversation = await f.host.conversation(child.id); assert.ok(conversation);
  const entries = await conversation.entries({ order: "ascending" }, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-sources").length, 1);
  assert.deepEqual(entries.items[0]?.data, manifest);
  assert.equal(await readFile(join(root, "add.ts"), "utf8"), files[0]!.text);
});

test("analysis worker rejects missing, borrowed, hidden, excessive and changed file evidence before creating a child", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "analysis-boundaries"); await mkdir(root);
  await writeFile(join(root, "file.ts"), "selected-evidence");
  await writeFile(join(root, "large.ts"), "中".repeat(6000));
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const workspaceId = (opened.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const other = await createUserConversation(f.host.harness, randomUUID(), "另一会话");
  const foreign = f.host.workspace.authorize(other.id, workspaceId, new AbortController().signal)!;
  async function run(args: Record<string, unknown>) {
    f.setTool("agent_analyze", args);
    const submitted = await f.request("conversation.chat.submit", { ...f.input(), analysis: true }); assert.ok(submitted.success);
    await f.settled(submitted.result.submissionId);
    assert.equal((await f.children()).length, 0);
    return (f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").at(-1)!.content;
  }
  for (const args of [{ files: ["file.ts"] }, { grantId }, { grantId, files: ["file.ts", "FILE.ts"] }, { grantId, files: Array.from({ length: 5 }, (_, i) => `${i}.ts`) }]) {
    assert.match(await run({ task: "审查", ...args }), /Validation failed|INVALID_PARAMS/);
  }
  const input = { task: "审查", grantId, files: ["file.ts"] };
  assert.equal(await run({ ...input, grantId: foreign.id }), "WORKSPACE_NOT_AUTHORIZED");
  assert.equal(await run({ ...input, files: [".env"] }), "WORKSPACE_PATH_DENIED");
  assert.equal(await run({ ...input, files: ["../outside.ts"] }), "WORKSPACE_PATH_DENIED");
  assert.equal(await run({ ...input, files: ["app.exe"] }), "WORKSPACE_FILE_UNSUPPORTED");
  assert.equal(await run({ ...input, files: ["large.ts"] }), "ANALYSIS_INPUT_TOO_LARGE");
  const read = f.host.workspace.read;
  let count = 0;
  f.host.workspace.read = async (input, signal) => {
    const file = await read(input, signal);
    if (++count === 1) await writeFile(join(root, "file.ts"), "changed-evidence");
    return file;
  };
  assert.equal(await run(input), "WORKSPACE_FILE_CHANGED");
  count = 0;
  f.host.workspace.read = async (input, signal) => {
    const file = await read(input, signal);
    if (++count === 1) f.host.workspace.revoke(f.conversation.id, grantId, signal);
    return file;
  };
  assert.equal(await run(input), "WORKSPACE_NOT_AUTHORIZED");
  assert.equal(f.calls.some(call => !call.tools), false, "no unauthorized evidence is sent to a child model");
  f.host.workspace.read = read;
});

test("analysis worker budget persists over reopen and manual continues but a new input can delegate again", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  f.setTool("agent_analyze", { task: "一次独立分析" }, true);
  const submitted = await f.request("conversation.chat.submit", { ...f.input(), analysis: true, toolRounds: 2 }); assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "unanswered");
  assert.equal((await f.children()).length, 1);
  const limitedHistory = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(limitedHistory.success);
  assert.match(JSON.stringify(limitedHistory.result.items), /ANALYSIS_LIMIT/);
  await f.reopen();
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success && status.result.analysis && status.result.canResume);
  const continued = await f.request("conversation.chat.resume", { conversationId: f.conversation.id, requestId: randomUUID() }); assert.ok(continued.success);
  await f.settled(continued.result.submissionId); assert.equal((await f.children()).length, 1);
  f.setTool("agent_analyze", { task: "新的用户输入可重新分析" });
  const next = await f.request("conversation.chat.submit", { ...f.input(), analysis: true }); assert.ok(next.success);
  assert.equal((await f.settled(next.result.submissionId)).status, "done"); assert.equal((await f.children()).length, 2);
});

test("analysis worker concurrency is bounded and native stop cascades to children and releases capacity", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const second = await createUserConversation(f.host.harness, randomUUID(), "第二会话");
  const third = await createUserConversation(f.host.harness, randomUUID(), "第三会话");
  f.setMode("slow"); f.setTool("agent_analyze", { task: "等待取消的独立分析" }, true);
  const running = [];
  for (const conversationId of [f.conversation.id, second.id]) {
    const submitted = await f.request("conversation.chat.submit", { ...f.input(), conversationId, analysis: true }); assert.ok(submitted.success); running.push(submitted.result.submissionId);
  }
  const deadline = Date.now() + 5000;
  while (f.calls.filter(call => !call.tools).length < 2) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const firstChild = (await f.children())[0]!; const secondChild = (await f.children(second.id))[0]!;
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success && status.result.phase === "analyzing");
  const busy = await f.request("conversation.chat.submit", { ...f.input(), conversationId: third.id, analysis: true, toolRounds: 2 }); assert.ok(busy.success);
  await f.settled(busy.result.submissionId); assert.equal((await f.children(third.id)).length, 0);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /ANALYSIS_BUSY/);
  for (const conversationId of [f.conversation.id, second.id]) assert.ok((await f.request("conversation.chat.abort", { conversationId })).success);
  for (const submission of running) assert.equal((await f.settled(submission)).status, "unanswered");
  for (const child of [firstChild, secondChild]) {
    const live = await f.host.harness.snapshot(LiveDoc, child.id, BACKGROUND_CONTEXT); assert.equal(live?.run, undefined);
    const tool = await f.host.harness.getTask(child.owner!.taskId, BACKGROUND_CONTEXT); assert.equal(tool?.state.status, "terminal");
  }
  f.setMode("success"); f.setTool("agent_analyze", { task: "取消后重新使用容量" });
  const next = await f.request("conversation.chat.submit", { ...f.input(), conversationId: third.id, analysis: true }); assert.ok(next.success);
  assert.equal((await f.settled(next.result.submissionId)).status, "done"); assert.equal((await f.children(third.id)).length, 1);
});

test("analysis worker recovery reuses its owned conversation and request after host restart", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "analysis-recovery"); await mkdir(root);
  await writeFile(join(root, "file.ts"), "captured-before-restart");
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  f.setMode("slow"); f.setTools([{ name: "agent_analyze", args: { task: "重启恢复的独立分析", grantId, files: ["file.ts"] } }, { name: "python", args: { code: "print(42)" } }]);
  const submitted = await f.request("conversation.chat.submit", { ...f.input(), analysis: true, analysisCompute: true }); assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (f.calls.length < 3) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  const child = (await f.children())[0]!;
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  await writeFile(join(root, "file.ts"), "changed-after-transfer");
  f.setMode("success"); await f.reopen();
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.deepEqual((await f.children()).map(item => item.id), [child.id]);
  const restored = await f.host.conversation(child.id); assert.ok(restored);
  const entries = await restored.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.user").length, 1);
  assert.equal(entries.items.filter(entry => entry.kind === "studio.analysis-sources").length, 1);
  assert.equal(entries.items.filter(entry => entry.kind === "pi.tool-result").length, 1, "saved computation is not executed again on recovery");
  for (const worker of f.calls.filter(call => JSON.stringify(call.tools ?? []).includes('"python"'))) {
    assert.ok(JSON.stringify(worker.messages).includes("captured-before-restart"));
    assert.equal(JSON.stringify(worker.messages).includes("changed-after-transfer"), false);
  }
  assert.equal(f.host.workspace.authorization(f.conversation.id), null);
});

test("opt-in native sandbox isolates host capabilities, VM globals and conversation stores, and persists tool results", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const input = { ...f.input("计算并检查隔离"), sandbox: true };
  f.setScript(`store("private", "conversation-one"); globalThis.privateValue = 7;
    let imported = false;
    try { await import("node:fs"); imported = true; } catch {}
    return { answer: 6 * 7, process: typeof process, require: typeof require, fetch: typeof fetch,
      wasm: typeof WebAssembly, tools: ALL_TOOLS.length, models: typeof models, imported,
      constructorEscape: ({}).constructor.constructor("return typeof process")() };`);
  const submitted = await f.request("conversation.chat.submit", input);
  assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const toolResult = JSON.stringify(f.calls[1]?.messages);
  assert.match(toolResult, /answer.*42/);
  for (const name of ["process", "require", "fetch", "wasm", "models"]) assert.match(toolResult, new RegExp(name + '.*undefined'));
  assert.match(toolResult, /tools.*0/);
  assert.match(toolResult, /imported.*false/);
  assert.match(toolResult, /constructorEscape.*undefined/);
  assert.equal(f.calls.length, 2, "Durable runs the tool and asks the model for the final answer");
  assert.equal(JSON.stringify(f.calls[0]?.tools).includes('"codemode"'), true);
  assert.equal(JSON.stringify(f.calls[0]).includes("synthetic-chat-secret"), false);
  const conflict = await f.request("conversation.chat.submit", { ...input, sandbox: false });
  assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  await f.reopen();
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success && status.result.sandbox === true);
  const duplicate = await f.request("conversation.chat.submit", input);
  assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  assert.equal(f.calls.length, 2);
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 });
  assert.ok(history.success);
  assert.match(JSON.stringify(history.result), /pi.tool-result/);
  assert.match(JSON.stringify(history.result), /answer.*42/);

  const other = await createUserConversation(f.host.harness, randomUUID(), "隔离会话");
  f.setScript('return { stored: load("private") ?? null, global: typeof privateValue };');
  const separate = await f.request("conversation.chat.submit", { ...f.input(), conversationId: other.id, sandbox: true });
  assert.ok(separate.success);
  assert.equal((await f.settled(separate.result.submissionId)).status, "done");
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /stored.*null.*global.*undefined/);
  f.setScript('return { stored: load("private"), global: typeof privateValue };');
  const again = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true });
  assert.ok(again.success);
  assert.equal((await f.settled(again.result.submissionId)).status, "done");
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /stored.*conversation-one.*global.*undefined/);
  const plain = await f.request("conversation.chat.submit", f.input("普通聊天"));
  assert.ok(plain.success);
  assert.equal((await f.settled(plain.result.submissionId)).status, "done");
  assert.deepEqual(f.calls.at(-1)?.tools ?? [], [], "turning off the sandbox removes all model tools");
});

test("sandbox clamps model-requested deadlines and output, contains memory exhaustion, and remains usable", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  async function run(code: string) {
    f.setScript(code);
    const submitted = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true });
    assert.ok(submitted.success);
    assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    const result = [...messages].reverse().find(message => message.role === "tool");
    assert.ok(result);
    return result.content;
  }
  const started = Date.now();
  assert.match(await run('// @options: {"timeout_ms": 600000}\nwhile (true) {}'), /timed out|timeout/i);
  assert.ok(Date.now() - started < 15_000, "model options cannot remove the host deadline");
  assert.match(await run('const values = []; while (true) values.push("x".repeat(1024 * 1024));'), /memory/i);
  const output = await run('// @options: {"max_output_tokens": 100000}\ntext("x".repeat(100000));');
  assert.ok(Buffer.byteLength(output) <= 16 * 1024);
  f.setScript("while (true) {}");
  const running = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true });
  assert.ok(running.success);
  const deadline = Date.now() + 5000;
  while (true) {
    const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
    assert.ok(status.success);
    if (status.result.phase === "computing") break;
    assert.ok(Date.now() < deadline, "sandbox enters the native tool task");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const stopped = await f.request("conversation.chat.abort", { conversationId: f.conversation.id });
  assert.ok(stopped.success);
  assert.equal((await f.settled(running.result.submissionId)).status, "unanswered");
  assert.match(await run("return 21 * 2;"), /42/);
  const before = f.calls.length;
  f.setScript("return 1;", true);
  const looping = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true });
  assert.ok(looping.success);
  assert.equal((await f.settled(looping.result.submissionId)).status, "unanswered");
  const limited = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(limited.success && limited.result.failureReason === "turn_limit");
  assert.equal(f.calls.length - before, 3, "Durable bounds repeated tool rounds without a second scheduler");
});

test("native tool-round budget permits multi-step work, caps loops and survives retries, reopen and stop", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const input = { ...f.input("分步计算后总结"), sandbox: true, toolRounds: 6 };
  f.setScriptRounds("return 21 * 2;", 4);
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.equal(f.calls.length, 5, "four native tool rounds can finish with a model answer under budget six");
  const conflict = await f.request("conversation.chat.submit", { ...input, toolRounds: 3 });
  assert.ok(!conflict.success && conflict.error.code === "REQUEST_ID_CONFLICT");
  await f.reopen();
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.equal(status.result.toolRounds, 6); assert.equal(status.result.toolProgress, null);
  const duplicate = await f.request("conversation.chat.submit", input); assert.ok(duplicate.success);
  assert.equal(duplicate.result.submissionId, submitted.result.submissionId); assert.equal(f.calls.length, 5);
  for (const toolRounds of [0, 13, 1.5]) {
    const invalid = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true, toolRounds });
    assert.ok(!invalid.success && invalid.error.code === "INVALID_PARAMS");
  }
  f.setScript("return 1;", true);
  const looping = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true, toolRounds: 6 }); assert.ok(looping.success);
  assert.equal((await f.settled(looping.result.submissionId)).status, "unanswered");
  assert.equal(f.calls.length, 11, "the native limit ends repeated tool requests at six");
  await f.reopen();
  const limited = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(limited.success && limited.result.canResume && limited.result.toolRounds === 6);
  const users = (f.calls.at(-1)?.messages as { role: string }[]).filter(message => message.role === "user").length;
  const continued = await f.request("conversation.chat.resume", { conversationId: f.conversation.id, requestId: randomUUID() }); assert.ok(continued.success);
  assert.equal((await f.settled(continued.result.submissionId)).status, "unanswered");
  assert.equal(f.calls.length, 17, "each explicit continue is independently capped at the original six rounds");
  f.setScriptRounds("return 21 * 2;", 1);
  const resumeInput = { conversationId: f.conversation.id, requestId: randomUUID() };
  const resumed = await f.request("conversation.chat.resume", resumeInput); assert.ok(resumed.success);
  assert.equal((await f.settled(resumed.result.submissionId)).status, "done");
  assert.equal(f.calls.length, 19, "continue can finish the task with one further tool round and a final answer");
  assert.equal((f.calls.at(-1)?.messages as { role: string }[]).filter(message => message.role === "user").length, users);
  const retried = await f.request("conversation.chat.resume", resumeInput); assert.ok(retried.success);
  assert.equal(retried.result.submissionId, resumed.result.submissionId); assert.equal(f.calls.length, 19);
  f.setScript("while (true) {}", true);
  const running = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true, toolRounds: 12 }); assert.ok(running.success);
  const deadline = Date.now() + 5000;
  while (true) {
    const snapshot = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(snapshot.success);
    if (snapshot.result.phase === "computing") { assert.deepEqual(snapshot.result.toolProgress, { used: 1, limit: 12 }); break; }
    assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10));
  }
  await f.request("conversation.chat.abort", { conversationId: f.conversation.id });
  assert.equal((await f.settled(running.result.submissionId)).status, "unanswered");
});

test("Python sandbox runs standard-library calculations without host files, environment, network or processes", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const hostFile = join(f.directory, "host-only.txt");
  await writeFile(hostFile, "synthetic-host-only");
  const previous = process.env.PI_STUDIO_PYTHON_SENTINEL;
  process.env.PI_STUDIO_PYTHON_SENTINEL = "synthetic-private-environment";
  context.after(() => { if (previous === undefined) delete process.env.PI_STUDIO_PYTHON_SENTINEL; else process.env.PI_STUDIO_PYTHON_SENTINEL = previous; });
  const input = { ...f.input("用 Python 计算"), sandbox: true };
  f.setScript(`import json, math, statistics, csv, io, os, sys
private_value = 7
def denied(code):
    try:
        exec(code)
        return False
    except Exception:
        return True
print(json.dumps({
    "answer": math.factorial(5), "mean": statistics.mean([2, 4, 6]),
    "csv": list(csv.reader(io.StringIO("a,b\\n1,2")))[1],
    "environment": os.getenv("PI_STUDIO_PYTHON_SENTINEL"),
    "read_denied": denied("open(" + repr(${JSON.stringify(hostFile)}) + ").read()"),
    "write_denied": denied("open('scratch.txt', 'w').write('blocked')"),
    "network_denied": denied("import socket; socket.socket()"),
    "process_denied": denied("import subprocess; subprocess.run([sys.executable, '-c', 'pass'])"),
    "bridge_denied": denied("import js"), "unicode": "你好，Python"
}, ensure_ascii=False))`, false, "python");
  const submitted = await f.request("conversation.chat.submit", input);
  assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const messages = f.calls[1]?.messages as { role: string; content: string }[];
  const output = messages.find(message => message.role === "tool")?.content ?? "";
  assert.match(output, /"answer": 120/);
  assert.match(output, /"mean": 4/);
  assert.match(output, /"csv": \["1", "2"\]/);
  assert.match(output, /"environment": null/);
  for (const name of ["read", "write", "network", "process", "bridge"]) assert.match(output, new RegExp('"' + name + '_denied": true'));
  assert.match(output, /你好，Python/);
  assert.equal(JSON.stringify(f.calls).includes("synthetic-private-environment"), false);
  assert.equal(JSON.stringify(f.calls).includes("synthetic-host-only"), false);
  assert.equal(f.calls.length, 2);
  await f.reopen();
  const duplicate = await f.request("conversation.chat.submit", input);
  assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  assert.equal(f.calls.length, 2);
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 });
  assert.ok(history.success);
  assert.match(JSON.stringify(history.result), /pi.tool-result/);
  assert.match(JSON.stringify(history.result), /你好，Python/);
  f.setScript('print("private_value" in globals())', false, "python");
  const fresh = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true });
  assert.ok(fresh.success);
  assert.equal((await f.settled(fresh.result.submissionId)).status, "done");
  const latest = f.calls.at(-1)?.messages as { role: string; content: string }[];
  assert.match([...latest].reverse().find(message => message.role === "tool")?.content ?? "", /False/);
});

test("Python sandbox bounds memory, output and execution time, supports cancellation and recovers", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  async function run(code: string) {
    f.setScript(code, false, "python");
    const submitted = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true });
    assert.ok(submitted.success);
    assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    return [...messages].reverse().find(message => message.role === "tool")?.content ?? "";
  }
  assert.match(await run("data = bytearray(512 * 1024 * 1024)"), /MemoryError/);
  const output = await run('print("x" * 100000)');
  assert.match(output, /output limit/i);
  assert.ok(Buffer.byteLength(output) <= 16 * 1024);
  assert.match(await run("while True: pass"), /timed out/i);
  f.setScript("while True: pass", false, "python");
  const running = await f.request("conversation.chat.submit", { ...f.input(), sandbox: true });
  assert.ok(running.success);
  const deadline = Date.now() + 5000;
  while (true) {
    const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
    assert.ok(status.success);
    if (status.result.phase === "computing") break;
    assert.ok(Date.now() < deadline);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success);
  assert.equal((await f.settled(running.result.submissionId)).status, "unanswered");
  assert.match(await run("print(6 * 7)"), /42/);
  const isolated = spawn(process.execPath, ["--max-old-space-size=128", "--wasm-max-mem-pages=4096",
    fileURLToPath(new URL("./python-runner.mjs", import.meta.url))], { env: {}, windowsHide: true });
  context.after(() => { if (isolated.exitCode === null) isolated.kill(); });
  isolated.stdin.end("while True: pass");
  assert.equal((await once(isolated, "close"))[0], 124, "the child deadline survives without the Runtime watchdog");
});

test("directory tools require conversation grants, page bounded text and reject hidden, linked and outside paths", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project");
  await mkdir(root);
  await writeFile(join(root, "README.md"), "# 授权文件\n" + "文".repeat(1991) + "😀末尾");
  await writeFile(join(root, ".env.json"), "synthetic-workspace-secret");
  await mkdir(join(root, "escape-target"));
  await symlink(f.directory, join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  const chosen = await f.request("workspace.open", { path: root });
  assert.ok(chosen.success);
  const workspace = chosen.result.workspace as { id: string; name: string };
  const plain = await f.request("conversation.chat.submit", f.input());
  assert.ok(plain.success); await f.settled(plain.result.submissionId);
  assert.equal(f.calls[0]?.tools, undefined, "choosing a directory alone grants no model access");
  const authorized = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: workspace.id });
  assert.ok(authorized.success);
  const grant = authorized.result.grant as { id: string };
  const again = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: workspace.id });
  assert.ok(again.success); assert.deepEqual(again.result.grant, authorized.result.grant);
  async function run(name: "workspace_list" | "workspace_read", path: string, offset = 0) {
    f.setTool(name, { grantId: grant.id, path, offset });
    const submitted = await f.request("conversation.chat.submit", f.input("读取授权目录"));
    assert.ok(submitted.success);
    assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    return [...messages].reverse().find(message => message.role === "tool")?.content ?? "";
  }
  const listing = JSON.parse(await run("workspace_list", "")) as { items: { name: string }[] };
  assert.deepEqual(listing.items.map(item => item.name), ["escape-target", "README.md"]);
  const first = JSON.parse(await run("workspace_read", "README.md")) as { text: string; nextOffset: number };
  const last = JSON.parse(await run("workspace_read", "README.md", first.nextOffset)) as { text: string; nextOffset: null };
  assert.equal(first.text + last.text, "# 授权文件\n" + "文".repeat(1991) + "😀末尾");
  assert.equal(last.nextOffset, null);
  for (const path of ["../outside.txt", "escape/host-only.txt", ".env.json"]) {
    assert.match(await run("workspace_read", path), /WORKSPACE_PATH_DENIED/);
  }
  assert.equal(JSON.stringify(f.calls).includes("synthetic-workspace-secret"), false);
  assert.equal(JSON.stringify(f.calls).includes(root), false);
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 });
  assert.ok(history.success);
  const entries = history.result.items as { id: number; kind: string }[];
  const entryId = Math.max(...entries.filter(entry => entry.kind === "pi.assistant").map(entry => entry.id));
  const forked = await f.request("conversation.fork", { conversationId: f.conversation.id, entryId, requestId: randomUUID() });
  assert.ok(forked.success);
  const forkId = (forked.result.conversation as { id: number }).id;
  assert.equal(f.host.workspace.authorization(forkId), null);
  // Native forks inherit tool configuration, but must never inherit the process-local directory capability.
  const fork = await f.host.conversation(forkId as ConversationId); assert.ok(fork);
  f.setTool("workspace_read", { grantId: grant.id, path: "README.md" });
  const submission = await fork.submit({ type: "input", content: "尝试使用父会话授权" }, BACKGROUND_CONTEXT);
  f.host.harness.resume(); await f.settled(submission.id);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_NOT_AUTHORIZED/);
  await f.reopen();
  assert.equal(f.host.workspace.state().workspace, null);
  assert.equal(f.host.workspace.authorization(f.conversation.id), null);
});

test("workspace manifest returns bounded dependency summary without commands, versions, installs or builds", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  const manifest = JSON.stringify({
    name: "dependency-project", version: "1.2.3", private: true, packageManager: "pnpm@10.0.0", type: "module", engines: { node: ">=20.0.0" },
    scripts: { build: "node synthetic-script-command", test: "node --test" },
    dependencies: { "synthetic-secret-dependency": "https://private.invalid/secret-version" },
    devDependencies: { typescript: "5.9.2", tsx: "4.0.0" }, peerDependencies: { react: "19.0.0" }, optionalDependencies: {},
    workspaces: ["packages/*"], description: "synthetic-description-secret",
  });
  await writeFile(join(root, "package.json"), manifest);
  await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  const lockfileText = "{\n" + " ".repeat(100 * 1024) + "}\n";
  await writeFile(join(root, "package-lock.json"), lockfileText);
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const authorized = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id });
  assert.ok(authorized.success);
  const grantId = (authorized.result.grant as { id: string }).id;
  async function runManifest() {
    f.setTool("workspace_manifest", { grantId });
    const submitted = await f.request("conversation.chat.submit", f.input("检查项目清单"));
    assert.ok(submitted.success); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    return [...messages].reverse().find(message => message.role === "tool")?.content ?? "";
  }
  const summary = JSON.parse(await runManifest()) as { name: string; version: string; packageManager: string; type: string; nodeEngine: string; private: boolean; workspaces: boolean;
    lockfiles: string[]; scripts: string[]; scriptCount: number; dependencyCounts: Record<string, number>; manifest: { path: string; sha256: string; bytes: number } };
  assert.deepEqual({ name: summary.name, version: summary.version, packageManager: summary.packageManager, type: summary.type, nodeEngine: summary.nodeEngine, private: summary.private, workspaces: summary.workspaces },
    { name: "dependency-project", version: "1.2.3", packageManager: "pnpm@10.0.0", type: "module", nodeEngine: ">=20.0.0", private: true, workspaces: true });
  assert.deepEqual(summary.lockfiles, ["package-lock.json", "pnpm-lock.yaml"]);
  async function runLockfile(path: string) {
    f.setTool("workspace_lockfile", { grantId, path });
    const submitted = await f.request("conversation.chat.submit", f.input("检查锁文件指纹"));
    assert.ok(submitted.success); assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    return [...messages].reverse().find(message => message.role === "tool")?.content ?? "";
  }
  const lockfile = JSON.parse(await runLockfile("package-lock.json")) as { path: string; format: string; bytes: number; lines: number; sha256: string };
  assert.deepEqual(lockfile, { path: "package-lock.json", format: "npm", bytes: Buffer.byteLength(lockfileText, "utf8"), lines: 2,
    sha256: createHash("sha256").update(lockfileText).digest("hex") });
  await writeFile(join(root, "package-lock.json"), lockfileText + "\n");
  assert.equal(JSON.parse(await runLockfile("package-lock.json")).sha256, createHash("sha256").update(lockfileText + "\n").digest("hex"));
  assert.deepEqual(summary.scripts, ["build", "test"]); assert.equal(summary.scriptCount, 2);
  assert.deepEqual(summary.dependencyCounts, { dependencies: 1, devDependencies: 2, peerDependencies: 1, optionalDependencies: 0 });
  assert.equal(summary.manifest.path, "package.json"); assert.equal(summary.manifest.sha256, createHash("sha256").update(manifest).digest("hex"));
  assert.equal(summary.manifest.bytes, Buffer.byteLength(manifest, "utf8"));
  const exchanged = JSON.stringify(f.calls);
  assert.equal(exchanged.includes("synthetic-script-command"), false); assert.equal(exchanged.includes("synthetic-secret-dependency"), false);
  assert.equal(exchanged.includes("secret-version"), false); assert.equal(exchanged.includes("synthetic-description-secret"), false);
  await writeFile(join(root, "package.json"), "{ broken json");
  assert.equal(await runManifest(), "WORKSPACE_MANIFEST_INVALID");
  await rm(join(root, "package.json"));
  assert.equal(await runManifest(), "WORKSPACE_MANIFEST_UNAVAILABLE");
  await rm(join(root, "package-lock.json"));
  assert.equal(await runLockfile("package-lock.json"), "WORKSPACE_LOCKFILE_UNAVAILABLE");
});

test("syntax checking keeps directory grants and path boundaries and never falls back to host execution", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  const source = "throw new Error('syntax checking must not execute this'); export const x = 1;";
  await writeFile(join(root, "index.mjs"), source);
  await writeFile(join(root, ".hidden.js"), "synthetic-hidden-marker");
  await writeFile(join(root, "large.js"), "x".repeat(65537));
  await symlink(f.directory, join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const authorized = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id });
  assert.ok(authorized.success);
  const grantId = (authorized.result.grant as { id: string }).id;
  const input = f.input("检查已授权文件的语法");
  const admitted = await f.request("conversation.chat.submit", input); assert.ok(admitted.success);
  await f.settled(admitted.result.submissionId);
  assert.equal(JSON.stringify(f.calls[0]?.tools).includes('"workspace_check"'), canCheckSource());
  // Exercise the registered native tool even where desktop isolation is unavailable.
  // Such a recovered configuration must reject safely rather than execute on the host.
  const check = f.host.workspaceTools.tools?.find(tool => tool.name === "workspace_check"); assert.ok(check);
  await f.host.harness.commit(tx => configure(tx, f.conversation.id as ConversationId, {
    model: { provider: f.config.id, modelId: f.config.modelId }, tools: [check], modelTools: [check], extensions: [f.host.workspaceTools], maxTurns: 2,
  }), BACKGROUND_CONTEXT);
  const conversation = await f.host.conversation(f.conversation.id as ConversationId); assert.ok(conversation);
  async function run(args: Record<string, unknown>) {
    f.setTool("workspace_check", args);
    const submission = await conversation!.submit({ type: "input", content: "检查语法" }, BACKGROUND_CONTEXT);
    f.host.harness.resume(); assert.equal((await f.settled(submission.id)).status, "done");
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    return [...messages].reverse().find(message => message.role === "tool")?.content ?? "";
  }
  const output = await run({ grantId, path: "index.mjs", format: "commonjs" });
  if (canCheckSource()) {
    const report = JSON.parse(output) as { valid: boolean; sha256: string; format: string };
    assert.equal(report.valid, true); assert.equal(report.format, "module");
    assert.equal(report.sha256, createHash("sha256").update(source).digest("hex"));
    await writeFile(join(root, "index.mjs"), "const = 1;");
    assert.match(await run({ grantId, path: "index.mjs" }), /"valid":false.*SyntaxError/);
  } else assert.match(output, /CHECK_UNAVAILABLE/);
  for (const [path, format, text] of [
    ['typed.mts', 'module', "enum State { Ready, Done }; export const state: State = State.Ready; throw new Error('never run');"],
    ['typed.cts', 'commonjs', 'const answer: number = 42; module.exports = answer;'],
    ['typed.ts', 'module', "export const answer: number = 'not a number';"],
  ] as const) {
    await writeFile(join(root, path), text);
    const result = await run({ grantId, path, format: format === 'module' ? 'commonjs' : 'module' });
    if (canCheckSource()) {
      const report = JSON.parse(result) as { valid: boolean; sha256: string; format: string; language: string };
      assert.equal(report.valid, path !== 'typed.ts', '.ts honors the chosen CommonJS format; fixed extensions override it');
      assert.equal(report.language, 'typescript'); assert.equal(report.format, path === 'typed.ts' ? 'commonjs' : format);
      assert.equal(report.sha256, createHash('sha256').update(text).digest('hex'));
      if (path === 'typed.ts') assert.match(await run({ grantId, path, format: 'module' }), /"valid":true/, 'syntax success must not claim type checking');
    } else assert.match(result, /CHECK_UNAVAILABLE/);
    assert.equal(await readFile(join(root, path), 'utf8'), text);
  }
  await writeFile(join(root, 'typed.ts'), 'export const answer: number = ;');
  assert.match(await run({ grantId, path: 'typed.ts' }), canCheckSource() ? /"valid":false.*SyntaxError/ : /CHECK_UNAVAILABLE/);

  for (const [path, error] of [[".hidden.js", "WORKSPACE_FILE_UNSUPPORTED"], ["../outside.js", "WORKSPACE_FILE_UNSUPPORTED"],
    ["escape/outside.js", "WORKSPACE_PATH_DENIED"], ["README.md", "WORKSPACE_FILE_UNSUPPORTED"], ["ui.tsx", "WORKSPACE_FILE_UNSUPPORTED"], ["large.js", "WORKSPACE_FILE_TOO_LARGE"]]) {
    assert.match(await run({ grantId, path }), new RegExp(error!));
  }
  assert.match(await run({ grantId, path: "index.mjs", command: "whoami" }), /command: unknown field/);
  const revoked = await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId }); assert.ok(revoked.success);
  assert.match(await run({ grantId, path: "index.mjs" }), /WORKSPACE_NOT_AUTHORIZED/);
  assert.equal(JSON.stringify(f.calls).includes("synthetic-hidden-marker"), false);
  assert.equal(JSON.stringify(f.calls).includes(root), false);
});

test("directory search locates literal text with line numbers, bounds scans and results, and cancels without disclosing pending content", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  await mkdir(join(root, "src")); await mkdir(join(root, "node_modules")); await mkdir(join(root, ".private"));
  await writeFile(join(root, "README.md"), "header\r\nNeedle.*[x]😀\r\nthird needle.*[x]\n");
  await writeFile(join(root, "src", "index.ts"), "first\rneedle.*[x]\rlast");
  await writeFile(join(root, "long.txt"), "😀".repeat(200) + "needle.*[x]" + "长".repeat(300));
  for (const path of [".env.json", ".private/private.txt", "node_modules/dependency.ts", "binary.exe"]) {
    await writeFile(join(root, path), "needle.*[x] synthetic-excluded-marker");
  }
  await writeFile(join(root, "large.txt"), "needle.*[x]" + "x".repeat(65536));
  await writeFile(join(root, "binary.txt"), Buffer.from([0, 1, 2]));
  await symlink(f.directory, join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id });
  assert.ok(allowed.success); const grantId = (allowed.result.grant as { id: string }).id;
  async function run(args: Record<string, unknown>) {
    f.setTool("workspace_search", { grantId, ...args });
    const submitted = await f.request("conversation.chat.submit", f.input("定位授权目录中的文本")); assert.ok(submitted.success);
    assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
    const messages = f.calls.at(-1)?.messages as { role: string; content: string }[];
    return [...messages].reverse().find(message => message.role === "tool")?.content ?? "";
  }
  type Report = { matches: { path: string; line: number; text: string; truncated: boolean }[]; scannedFiles: number; skippedEntries: number; truncated: boolean };
  const report = JSON.parse(await run({ query: "needle.*[x]" })) as Report;
  assert.deepEqual(report.matches.map(match => [match.path, match.line]), [["long.txt", 1], ["README.md", 2], ["README.md", 3], ["src/index.ts", 2]]);
  assert.equal(report.matches[0]?.truncated, true); assert.match(report.matches[0]!.text, /needle\.\*\[x\]/);
  assert.ok(report.matches.every(match => Buffer.from(match.text).toString("utf8") === match.text), "snippets preserve surrogate pairs");
  assert.equal(report.skippedEntries, 2); assert.equal(report.truncated, false);
  const exact = JSON.parse(await run({ path: "src", query: "NEEDLE.*[x]", caseSensitive: true })) as Report;
  assert.deepEqual(exact.matches, []); assert.equal(exact.truncated, false);
  const scoped = JSON.parse(await run({ path: "src", query: "NEEDLE.*[x]" })) as Report;
  assert.deepEqual(scoped.matches.map(match => match.path), ["src/index.ts"]);
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(history.success);
  assert.match(JSON.stringify(history.result.items), /src\/index.ts/);
  assert.match(await run({ path: "../outside", query: "needle" }), /WORKSPACE_PATH_DENIED/);
  assert.match(await run({ path: "escape", query: "needle" }), /WORKSPACE_PATH_DENIED/);
  assert.match(await run({ path: ".private", query: "needle" }), /WORKSPACE_PATH_DENIED/);
  assert.match(await run({ query: "" }), /query/);
  assert.match(await run({ query: "needle", command: "whoami" }), /command: unknown field/);
  assert.equal(JSON.stringify(f.calls).includes("synthetic-excluded-marker"), false);
  assert.equal(JSON.stringify(f.calls).includes(root), false);
  await mkdir(join(root, "many"));
  await Promise.all(Array.from({ length: 110 }, (_, index) => writeFile(join(root, "many", `${index}.txt`), "cap")));
  const capped = JSON.parse(await run({ path: "many", query: "cap" })) as Report;
  assert.equal(capped.matches.length, 40); assert.equal(capped.truncated, true);
  const scanLimit = JSON.parse(await run({ path: "many", query: "absent" })) as Report;
  assert.equal(scanLimit.scannedFiles, 100); assert.equal(scanLimit.truncated, true); assert.deepEqual(scanLimit.matches, []);
  await writeFile(join(root, "src", "output.txt"), ("文".repeat(90) + "output-cap" + "尾".repeat(240) + "\n").repeat(45));
  const boundedOutput = await run({ path: "src", query: "output-cap" });
  const outputLimit = JSON.parse(boundedOutput) as Report;
  assert.ok(outputLimit.matches.length > 0 && outputLimit.matches.length < 40); assert.equal(outputLimit.truncated, true);
  assert.ok(Buffer.byteLength(boundedOutput) < 16 * 1024, "bounded results remain complete JSON rather than harness-truncated text");
  await mkdir(join(root, "budget"));
  await Promise.all(Array.from({ length: 35 }, (_, index) => writeFile(join(root, "budget", `${index}.txt`), "x".repeat(65536))));
  const byteLimit = JSON.parse(await run({ path: "budget", query: "absent" })) as Report;
  assert.ok(byteLimit.scannedFiles < 35); assert.equal(byteLimit.truncated, true);
  await writeFile(join(root, "src", "abort.txt"), "needle withheld-after-search-abort");
  let entered = () => {}, release = () => {};
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; }); context.after(release);
  const original = f.host.workspace.read;
  f.host.workspace.read = async (input, signal) => {
    const file = await original(input, signal); entered();
    signal.addEventListener("abort", release, { once: true });
    try { if (!signal.aborted) await waiting; return file; }
    finally { signal.removeEventListener("abort", release); }
  };
  f.setTool("workspace_search", { grantId, path: "src", query: "needle" });
  const submitted = await f.request("conversation.chat.submit", f.input("搜索并停止")); assert.ok(submitted.success);
  await ready;
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id }); assert.ok(status.success);
  assert.equal(status.result.phase, "searching");
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success); release();
  assert.equal((await f.settled(submitted.result.submissionId)).status, "unanswered");
  assert.equal(JSON.stringify(f.calls).includes("withheld-after-search-abort"), false);
});

for (const toolName of ["workspace_read", "workspace_search"] as const) test(`revocation rejects an in-flight ${toolName} result and stale revocation cannot remove a renewed grant`, { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  await writeFile(join(root, "README.md"), "withheld-after-revocation");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const workspaceId = (chosen.result.workspace as { id: string }).id;
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId });
  assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  let release = () => {};
  let entered = () => {};
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  context.after(release);
  const original = f.host.workspace.read;
  f.host.workspace.read = async (input, signal) => {
    const value = await original(input, signal); entered();
    signal.addEventListener("abort", release, { once: true });
    try { if (!signal.aborted) await waiting; return value; }
    finally { signal.removeEventListener("abort", release); }
  };
  f.setTool(toolName, { grantId, path: toolName === "workspace_read" ? "README.md" : "", ...(toolName === "workspace_search" ? { query: "withheld" } : {}) });
  const input = f.input("读取文件");
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  await ready;
  const busy = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId });
  assert.ok(!busy.success && busy.error.code === "CONVERSATION_BUSY");
  assert.ok((await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId })).success);
  release();
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.equal(JSON.stringify(f.calls).includes("withheld-after-revocation"), false);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_NOT_AUTHORIZED/);
  const duplicate = await f.request("conversation.chat.submit", input);
  assert.ok(duplicate.success && duplicate.result.submissionId === submitted.result.submissionId);
  const renewed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId });
  assert.ok(renewed.success);
  const nextId = (renewed.result.grant as { id: string }).id;
  assert.notEqual(nextId, grantId);
  const stale = await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  assert.ok(!stale.success && stale.error.code === "WORKSPACE_NOT_AUTHORIZED");
  assert.equal(f.host.workspace.authorization(f.conversation.id)?.id, nextId);
  await f.request("workspace.close", { workspaceId });
  assert.equal(f.host.workspace.authorization(f.conversation.id), null);
});

test("proposal syntax checks parse immutable proposed content without writing or approving it", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  await writeFile(join(root, "index.mjs"), "export const answer = 1;");
  await writeFile(join(root, "index.ts"), "export const answer: number = 1;");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const other = await createUserConversation(f.host.harness, randomUUID(), "另一会话");
  for (const [creating, path, content] of [
    [false, "index.mjs", ""], [true, "new.cjs", "throw new Error('must not execute'); module.exports = 42;"],
    [false, "index.ts", ""], [true, "new.cts", "const answer: number = 42; module.exports = answer; throw new Error('must not execute');"],
  ] as const) {
    f.setTool(creating ? "workspace_propose_create" : "workspace_propose_edit", creating ?
      { grantId, path, content } : { grantId, path, oldText: "1", newText: "=" });
    const submitted = await f.request("conversation.chat.submit", f.input("检查提案后再决定")); assert.ok(submitted.success);
    const change = await f.pendingChange();
    const input = { conversationId: f.conversation.id, changeId: change.id, format: creating ? "module" : "commonjs" };
    const preview = await f.request("conversation.workspace.change", { conversationId: f.conversation.id, changeId: change.id }); assert.ok(preview.success);
    assert.equal(preview.result.checkAvailable, canCheckSource());
    const foreign = await f.request("conversation.workspace.check", { ...input, conversationId: other.id });
    assert.ok(!foreign.success && foreign.error.code === "WORKSPACE_CHANGE_NOT_FOUND");
    const invalid = await f.request("conversation.workspace.check", { ...input, source: "console.log('untrusted renderer source')" });
    assert.ok(!invalid.success && invalid.error.code === "INVALID_PARAMS");
    const checked = await f.request("conversation.workspace.check", input);
    if (canCheckSource()) {
      assert.ok(checked.success);
      assert.equal(checked.result.changeId, change.id); assert.equal(checked.result.valid, creating);
      assert.equal(checked.result.format, creating || path.endsWith(".ts") ? "commonjs" : "module");
      assert.equal(checked.result.language, path.endsWith(".ts") || path.endsWith(".cts") ? "typescript" : "javascript");
      assert.equal(checked.result.sha256, createHash("sha256").update(String(preview.result.after)).digest("hex"));
      if (!creating) assert.match(String(checked.result.diagnostic), /SyntaxError/);
    } else assert.ok(!checked.success && checked.error.code === "CHECK_UNAVAILABLE");
    assert.equal(f.host.workspace.changeState(f.conversation.id)?.status, "pending");
    assert.equal(await readFile(join(root, "index.mjs"), "utf8"), "export const answer = 1;");
    assert.equal(await readFile(join(root, "index.ts"), "utf8"), "export const answer: number = 1;");
    assert.deepEqual((await readdir(root)).sort(), ["index.mjs", "index.ts"], "checks neither write nor approve either proposal");
    assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: change.id, approved: false })).success);
    assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
    const terminal = await f.request("conversation.workspace.check", input);
    assert.ok(!terminal.success && terminal.error.code === "WORKSPACE_CHANGE_DECIDED");
  }
  f.setTool("workspace_propose_create", { grantId, path: "revoked.js", content: "const x = 1;" });
  const submitted = await f.request("conversation.chat.submit", f.input("撤销检查权限")); assert.ok(submitted.success);
  const change = await f.pendingChange();
  if (canCheckSource()) {
    let reads = 0;
    const original = f.host.workspace.changePreview;
    f.host.workspace.changePreview = (conversationId, changeId, signal) => {
      if (++reads === 2) f.host.workspace.revoke(conversationId, grantId, signal);
      return original(conversationId, changeId, signal);
    };
  } else assert.ok((await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId })).success);
  const revoked = await f.request("conversation.workspace.check", { conversationId: f.conversation.id, changeId: change.id });
  assert.ok(!revoked.success && revoked.error.code === "WORKSPACE_CHANGE_NOT_FOUND");
  await f.settled(submitted.result.submissionId);
});

test("native file edits await explicit review, bind the conversation and apply once while preserving BOM and CRLF", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  const path = join(root, "README.md");
  const before = "\uFEFF# 项目\r\n原内容😀\r\n";
  await writeFile(path, before);
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id });
  assert.ok(allowed.success);
  f.setTool("workspace_propose_edit", { grantId: (allowed.result.grant as { id: string }).id, path: "README.md", oldText: "原内容😀", newText: "已审阅的内容😀" });
  const input = f.input("修改项目说明");
  const submitted = await f.request("conversation.chat.submit", input); assert.ok(submitted.success);
  const change = await f.pendingChange();
  assert.equal(await readFile(path, "utf8"), before, "a proposal never writes before approval");
  assert.equal(f.calls.length, 1, "the same native tool task waits for the user");
  const preview = await f.request("conversation.workspace.change", { conversationId: f.conversation.id, changeId: change.id });
  assert.ok(preview.success);
  assert.equal(preview.result.before, before);
  assert.equal(preview.result.after, before.replace("原内容😀", "已审阅的内容😀"));
  assert.equal(preview.result.checkAvailable, false);
  const unsupported = await f.request("conversation.workspace.check", { conversationId: f.conversation.id, changeId: change.id });
  assert.ok(!unsupported.success && unsupported.error.code === "WORKSPACE_FILE_UNSUPPORTED");
  assert.equal(JSON.stringify(preview).includes(root), false);
  const other = await createUserConversation(f.host.harness, randomUUID(), "另一会话");
  const foreign = await f.request("conversation.workspace.decide", { conversationId: other.id, changeId: change.id, approved: true });
  assert.ok(!foreign.success && foreign.error.code === "WORKSPACE_CHANGE_NOT_FOUND");
  const decision = { conversationId: f.conversation.id, changeId: change.id, approved: true };
  const approved = await Promise.all([f.request("conversation.workspace.decide", decision), f.request("conversation.workspace.decide", decision)]);
  assert.ok(approved.every(result => result.success));
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  assert.equal(await readFile(path, "utf8"), preview.result.after);
  assert.deepEqual(await readdir(root), ["README.md"], "the replacement leaves no temporary files");
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /applied/);
  assert.equal(f.calls.length, 2);
  await writeFile(path, "后续外部修改");
  assert.ok((await f.request("conversation.workspace.decide", decision)).success);
  const duplicate = await f.request("conversation.chat.submit", input); assert.ok(duplicate.success);
  assert.equal(duplicate.result.submissionId, submitted.result.submissionId);
  assert.equal(await readFile(path, "utf8"), "后续外部修改", "duplicate approval cannot execute the edit again");
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 });
  assert.ok(history.success); assert.match(JSON.stringify(history.result), /pi.tool-result.*applied/);
});

test("multi-edit proposals use the original snapshot, wait once and apply all replacements within one native tool round", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  const path = join(root, "README.md");
  const before = "\uFEFF# 项目\r\nalpha beta\r\n尾部😀\r\n";
  await writeFile(path, before);
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  f.setTool("workspace_propose_edit", { grantId, path: "README.md", edits: [
    { oldText: "尾部😀", newText: "已审阅😀" }, { oldText: "beta", newText: "gamma" }, { oldText: "alpha", newText: "beta" },
  ] });
  const submitted = await f.request("conversation.chat.submit", { ...f.input("一次审阅相关修改"), toolRounds: 1 }); assert.ok(submitted.success);
  const change = await f.pendingChange();
  const preview = await f.request("conversation.workspace.change", { conversationId: f.conversation.id, changeId: change.id }); assert.ok(preview.success);
  assert.equal(preview.result.editCount, 3);
  assert.equal(preview.result.before, before);
  assert.equal(preview.result.after, "\uFEFF# 项目\r\nbeta gamma\r\n已审阅😀\r\n", "inserted beta is not matched again, and input order does not affect positions");
  assert.equal(await readFile(path, "utf8"), before);
  assert.equal(f.calls.length, 1, "all replacements wait in the same native tool task");
  const tool = (f.calls[0]?.tools as { function: { name: string; parameters: { type: string; properties: { edits: { maxItems: number } } } } }[]).find(tool => tool.function.name === "workspace_propose_edit");
  assert.equal(tool?.function.parameters.type, "object", "model parameters retain the existing object schema");
  assert.equal(tool.function.parameters.properties.edits.maxItems, 8);
  const decision = { conversationId: f.conversation.id, changeId: change.id, approved: true };
  const approved = await Promise.all([f.request("conversation.workspace.decide", decision), f.request("conversation.workspace.decide", decision)]);
  assert.ok(approved.every(response => response.success));
  assert.equal((await f.settled(submitted.result.submissionId)).status, "unanswered");
  assert.equal(f.calls.length, 1, "multiple edits do not silently raise the user-selected tool budget");
  assert.equal(await readFile(path, "utf8"), preview.result.after);
  assert.deepEqual(await readdir(root), ["README.md"]);
  await writeFile(path, "ABCD");
  assert.ok((await f.request("conversation.workspace.decide", decision)).success);
  assert.equal(await readFile(path, "utf8"), "ABCD", "duplicate approval never replays the write");
  f.setTool("workspace_propose_edit", { grantId, path: "README.md", edits: [{ oldText: "CD", newText: "Y" }, { oldText: "AB", newText: "X" }] });
  const adjacent = await f.request("conversation.chat.submit", f.input("修改相邻片段")); assert.ok(adjacent.success);
  const next = await f.pendingChange();
  assert.ok((await f.request("conversation.workspace.decide", { ...decision, changeId: next.id })).success);
  await f.settled(adjacent.result.submissionId);
  assert.equal(await readFile(path, "utf8"), "XY", "adjacent, non-overlapping ranges are valid");
  await f.reopen();
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(history.success);
  const results = (history.result.items as { model?: { role?: string; content?: { type: string; text?: string }[] }[] }[]).flatMap(entry => entry.model ?? [])
    .filter(message => message.role === "toolResult").flatMap(message => message.content ?? []).map(part => JSON.parse(part.text ?? "null") as { status: string; editCount: number });
  assert.deepEqual(results.map(result => [result.status, result.editCount]), [["applied", 2], ["applied", 3]]);
});

test("multi-edit proposals reject invalid or conflicting replacements as a whole and never partially write stale files", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  const path = join(root, "README.md"), before = "alpha beta gamma\nrepeat repeat\n";
  await writeFile(path, before);
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const valid = [{ oldText: "alpha", newText: "A" }, { oldText: "beta", newText: "B" }];
  const invalidSchema = /^<harness>\n\[error\] Validation failed for tool "workspace_propose_edit":/;
  const cases: [Record<string, unknown>, string | RegExp][] = [
    [{ edits: [] }, invalidSchema],
    [{ edits: Array.from({ length: 9 }, () => valid[0]) }, invalidSchema],
    [{ edits: [{ oldText: "alpha" }] }, invalidSchema],
    [{ edits: valid, oldText: "alpha", newText: "A" }, "INVALID_PARAMS"],
    [{ edits: [{ ...valid[0], path: "another.md" }] }, invalidSchema],
    [{ edits: [{ oldText: "a".repeat(8000), newText: "A" }, { oldText: "b".repeat(8001), newText: "B" }] }, "INVALID_PARAMS"],
    [{ edits: [{ oldText: "alpha", newText: "a".repeat(8000) }, { oldText: "beta", newText: "b".repeat(8001) }] }, "INVALID_PARAMS"],
    [{ edits: [{ oldText: "alpha beta", newText: "AB" }, valid[1]] }, "WORKSPACE_EDIT_OVERLAP"],
    [{ edits: [valid[0], { oldText: "alpha", newText: "different" }] }, "WORKSPACE_EDIT_OVERLAP"],
    [{ edits: [valid[0], { oldText: "missing", newText: "M" }] }, "WORKSPACE_EDIT_NOT_UNIQUE"],
    [{ edits: [valid[0], { oldText: "repeat", newText: "R" }] }, "WORKSPACE_EDIT_NOT_UNIQUE"],
    [{ edits: [{ oldText: "alpha", newText: "introduced" }, { oldText: "introduced", newText: "I" }] }, "WORKSPACE_EDIT_NOT_UNIQUE"],
    [{ edits: [valid[0], { oldText: "beta", newText: "beta" }] }, "WORKSPACE_EDIT_UNCHANGED"],
  ];
  for (const [args, expected] of cases) {
    f.setTool("workspace_propose_edit", { grantId, path: "README.md", ...args });
    const submitted = await f.request("conversation.chat.submit", f.input("不应部分执行")); assert.ok(submitted.success);
    await f.settled(submitted.result.submissionId);
    const messages = f.calls.at(-1)?.messages as { role: string; content: unknown }[];
    const output = messages.filter(message => message.role === "tool").at(-1)?.content;
    assert.equal(typeof output, "string");
    if (typeof expected === "string") assert.equal(output, expected);
    else assert.match(output as string, expected);
    assert.equal(f.host.workspace.changeState(f.conversation.id), null);
    assert.equal(await readFile(path, "utf8"), before);
  }
  f.setTool("workspace_propose_edit", { grantId, path: "README.md", edits: valid });
  const stale = await f.request("conversation.chat.submit", f.input("变化后应整体拒绝")); assert.ok(stale.success);
  const change = await f.pendingChange();
  await writeFile(path, before + "外部修改\n");
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: change.id, approved: true })).success);
  await f.settled(stale.result.submissionId);
  assert.equal(f.host.workspace.changeState(f.conversation.id)?.status, "failed");
  assert.equal(await readFile(path, "utf8"), before + "外部修改\n");
  assert.deepEqual(await readdir(root), ["README.md"]);
});

test("file review feedback reaches the native assistant once, revisions require approval and history survives restart", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  await writeFile(join(root, "README.md"), "原内容\r\n");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const feedback = "保留原有排版，只补充中文说明。\n<img src=x> 不代表写入授权。";
  for (const operation of ["edit", "create"] as const) {
    const path = operation === "edit" ? "README.md" : "guide.md";
    const tool = operation === "edit" ? "workspace_propose_edit" : "workspace_propose_create";
    const input = (text: string) => ({ grantId, path, ...(operation === "edit" ? { oldText: "原内容", newText: text } : { content: text }) });
    f.setTool(tool, input("未审阅内容"));
    const submitted = await f.request("conversation.chat.submit", f.input("审阅后按意见修改")); assert.ok(submitted.success);
    const first = await f.pendingChange();
    const decision = { conversationId: f.conversation.id, changeId: first.id, approved: false, feedback };
    if (operation === "edit") {
      for (const invalid of ["", "  ", "x".repeat(1001), "bad\u0000feedback", "bad\u007ffeedback", 42]) {
        const result = await f.request("conversation.workspace.decide", { ...decision, feedback: invalid });
        assert.ok(!result.success && result.error.code === "INVALID_PARAMS");
      }
      const approveWithFeedback = await f.request("conversation.workspace.decide", { ...decision, approved: true });
      assert.ok(!approveWithFeedback.success && approveWithFeedback.error.code === "INVALID_PARAMS");
      const other = await createUserConversation(f.host.harness, randomUUID(), "另一会话");
      const foreign = await f.request("conversation.workspace.decide", { ...decision, conversationId: other.id });
      assert.ok(!foreign.success && foreign.error.code === "WORKSPACE_CHANGE_NOT_FOUND");
      assert.equal(f.calls.length, 1, "invalid decisions do not release the waiting native tool");
    }
    f.setTool(tool, input("修改后的中文说明"));
    const [decided, duplicate, conflict] = await Promise.all([
      f.request("conversation.workspace.decide", { ...decision, feedback: "  " + feedback + "  " }),
      f.request("conversation.workspace.decide", decision),
      f.request("conversation.workspace.decide", { ...decision, feedback: "不能覆盖首次意见" }),
    ]);
    assert.ok(decided.success && duplicate.success);
    assert.equal((decided.result.change as { feedback: string }).feedback, feedback);
    assert.ok(!conflict.success && conflict.error.code === "WORKSPACE_CHANGE_DECIDED");
    const revision = await f.pendingChange();
    assert.notEqual(revision.id, first.id);
    assert.equal((await f.request("conversation.chat.status", { conversationId: f.conversation.id })).success, true);
    const messages = f.calls.at(-1)?.messages as { role?: string; content?: unknown }[];
    const returned = messages.filter(message => message.role === "tool").map(message => {
      assert.equal(typeof message.content, "string");
      return JSON.parse(message.content as string) as { changeId: string; status: string; feedback?: string };
    }).find(result => result.changeId === first.id);
    assert.deepEqual(returned, { changeId: first.id, path, operation, status: "rejected", feedback });
    if (operation === "edit") assert.equal(await readFile(join(root, path), "utf8"), "原内容\r\n");
    else await assert.rejects(readFile(join(root, path)), { code: "ENOENT" });
    const approve = await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: revision.id, approved: true }); assert.ok(approve.success);
    assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
    assert.equal(await readFile(join(root, path), "utf8"), "修改后的中文说明" + (operation === "edit" ? "\r\n" : ""));
  }
  assert.equal(f.calls.length, 6, "one rejection and one revision share the original tool budget, with no duplicate sends");
  await f.reopen();
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id, limit: 20 }); assert.ok(history.success);
  const results = (history.result.items as { model?: { role?: string; content?: { type: string; text?: string }[] }[] }[]).flatMap(entry => entry.model ?? [])
    .filter(message => message.role === "toolResult").flatMap(message => message.content ?? []).filter(part => part.type === "text").map(part => JSON.parse(part.text ?? "null") as { feedback?: string });
  assert.equal(results.filter(result => result.feedback === feedback).length, 2, "feedback is persisted in native ToolResults for both proposal kinds");
});

test("native create proposals publish only after approval, never overwrite occupied paths and keep directory boundaries", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root); await mkdir(join(root, "docs"));
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (chosen.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  async function start(path: string, content = "# 新文件\r\n内容😀\r\n") {
    f.setTool("workspace_propose_create", { grantId, path, content });
    const submitted = await f.request("conversation.chat.submit", f.input("新建文档")); assert.ok(submitted.success);
    return submitted.result.submissionId;
  }
  const submitted = await start("docs/note.md");
  const change = await f.pendingChange();
  await assert.rejects(readFile(join(root, "docs", "note.md")), { code: "ENOENT" });
  const preview = await f.request("conversation.workspace.change", { conversationId: f.conversation.id, changeId: change.id }); assert.ok(preview.success);
  assert.equal(preview.result.operation, "create"); assert.equal(preview.result.before, "");
  const decision = { conversationId: f.conversation.id, changeId: change.id, approved: true };
  assert.ok((await f.request("conversation.workspace.decide", decision)).success);
  await f.settled(submitted);
  assert.equal(await readFile(join(root, "docs", "note.md"), "utf8"), preview.result.after);
  assert.deepEqual(await readdir(join(root, "docs")), ["note.md"]);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /create.*applied/);
  assert.ok((await f.request("conversation.workspace.decide", decision)).success);
  const occupied = await start("docs/note.md", "must not overwrite"); await f.settled(occupied);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_FILE_EXISTS/);
  const racing = await start("docs/racing.md"); const racedChange = await f.pendingChange();
  await writeFile(join(root, "docs", "racing.md"), "external file");
  await f.request("conversation.workspace.decide", { ...decision, changeId: racedChange.id }); await f.settled(racing);
  assert.equal(await readFile(join(root, "docs", "racing.md"), "utf8"), "external file");
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_FILE_EXISTS/);
  for (const path of ["../outside.md", ".env.json", "CON.txt", "docs/NUL.md", "docs/bad?.md", "missing/new.md"]) {
    await f.settled(await start(path));
    assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_PATH_DENIED|WORKSPACE_EDIT_FAILED/);
  }
  await assert.rejects(readFile(join(f.directory, "outside.md")), { code: "ENOENT" });
  assert.deepEqual((await readdir(root)).sort(), ["docs"]);
});

test("workspace_propose_batch applies linked edits and creates under one approval with candidate tests", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "batch-proposal"); await mkdir(root);
  const addBefore = "export const add=(a,b)=>a-b;\n";
  const useBefore = "import { add } from './add.mjs';\nexport const result=add(2,3);\n";
  const testText = "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './add.mjs'; import { result } from './use.mjs'; import { label } from './helper.mjs'; test('linked',()=>{ assert.equal(add(2,3),5); assert.equal(result,6); assert.equal(label,'sum'); });\n";
  await writeFile(join(root, "add.mjs"), addBefore); await writeFile(join(root, "use.mjs"), useBefore); await writeFile(join(root, "add.test.mjs"), testText);
  const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
  const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (opened.result.workspace as { id: string }).id }); assert.ok(allowed.success);
  const grantId = (allowed.result.grant as { id: string }).id;
  const selection = { files: ["add.mjs", "use.mjs", "helper.mjs", "add.test.mjs"], tests: ["add.test.mjs"], format: "module" };
  const addAfter = "export const add=(a,b)=>a+b;\n";
  const useAfter = "import { add } from './add.mjs';\nexport const result=add(2,3)+1;\n";
  const helperAfter = "export const label='sum';\n";
  const args = { grantId, test: selection, files: [
    { operation: "edit", path: "add.mjs", baseSha256: createHash("sha256").update(addBefore).digest("hex"), oldText: "a-b", newText: "a+b" },
    { operation: "edit", path: "use.mjs", oldText: "export const result=add(2,3);", newText: "export const result=add(2,3)+1;" },
    { operation: "create", path: "helper.mjs", content: helperAfter },
  ] };
  f.setTool("workspace_propose_batch", args);
  const noConsent = await f.request("conversation.chat.submit", f.input("批量修改")); assert.ok(noConsent.success); await f.settled(noConsent.result.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_TEST_NOT_ENABLED/); assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  if (!canCheckSource()) return;
  f.setTool("workspace_propose_batch", args);
  const submitted = await f.request("conversation.chat.submit", { ...f.input("批量修改"), projectTests: true, testGrantId: grantId }); assert.ok(submitted.success);
  const change = await f.pendingChange(); assert.equal(change.fileCount, 3); assert.deepEqual(change.files?.map(file => file.path), ["add.mjs", "use.mjs", "helper.mjs"]);
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), addBefore); assert.equal(await readFile(join(root, "use.mjs"), "utf8"), useBefore);
  await assert.rejects(readFile(join(root, "helper.mjs"), "utf8"), { code: "ENOENT" });
  const base = { conversationId: f.conversation.id, changeId: change.id };
  const preview = await f.request("conversation.workspace.change", base); assert.ok(preview.success);
  assert.equal(preview.result.fileCount, 3); assert.equal(preview.result.checkAvailable, true); assert.equal(preview.result.testsAvailable, true);
  const previewFiles = preview.result.files as { path: string; operation: string; before: string; after: string }[];
  assert.deepEqual(previewFiles.map(file => [file.path, file.operation, file.before, file.after]), [
    ["add.mjs", "edit", addBefore, addAfter], ["use.mjs", "edit", useBefore, useAfter], ["helper.mjs", "create", "", helperAfter],
  ]);
  const syntax = await f.request("conversation.workspace.check", { ...base, mode: "syntax" }); assert.ok(syntax.success);
  assert.equal(syntax.result.mode, "syntax"); assert.equal(syntax.result.valid, true); assert.deepEqual((syntax.result.results as { path: string; valid: boolean }[]).map(result => [result.path, result.valid]), [["add.mjs", true], ["use.mjs", true], ["helper.mjs", true]]);
  const checked = await f.request("conversation.workspace.check", { ...base, mode: "tests" }); assert.ok(checked.success);
  assert.equal(checked.result.mode, "tests"); assert.equal(checked.result.valid, true); assert.equal(checked.result.exitCode, 0); assert.match(String(checked.result.diagnostic), /ok 1/);
  const manifest = checked.result.files as { path: string; sha256: string }[];
  assert.deepEqual(manifest.map(file => file.path), selection.files);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  assert.equal(manifest.find(file => file.path === "add.mjs")?.sha256, hash(addAfter)); assert.equal(manifest.find(file => file.path === "use.mjs")?.sha256, hash(useAfter));
  assert.equal(manifest.find(file => file.path === "helper.mjs")?.sha256, hash(helperAfter)); assert.equal(manifest.find(file => file.path === "add.test.mjs")?.sha256, hash(testText));
  assert.equal(f.host.workspace.changeState(f.conversation.id)?.status, "pending");
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), addBefore); assert.equal(await readFile(join(root, "use.mjs"), "utf8"), useBefore);
  await assert.rejects(readFile(join(root, "helper.mjs"), "utf8"), { code: "ENOENT" });
  assert.ok((await f.request("conversation.workspace.decide", { ...base, approved: true })).success); await f.settled(submitted.result.submissionId);
  assert.equal(await readFile(join(root, "add.mjs"), "utf8"), addAfter); assert.equal(await readFile(join(root, "use.mjs"), "utf8"), useAfter); assert.equal(await readFile(join(root, "helper.mjs"), "utf8"), helperAfter);
  assert.deepEqual((await readdir(root)).sort(), ["add.mjs", "add.test.mjs", "helper.mjs", "use.mjs"], "publication leaves no temporary or backup files");
  const toolResults = (f.calls.at(-1)?.messages as { role: string; content: string }[]).filter(message => message.role === "tool").flatMap(message => { try { return [JSON.parse(message.content)]; } catch { return []; } });
  const applied = toolResults.find(result => result?.status === "applied" && Array.isArray(result.files)); assert.ok(applied); assert.equal(applied.files.length, 3);
});

test("linked proposals reject invalid scopes and stale or occupied targets without partial writes", { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "batch-conflicts"); await mkdir(root);
  await writeFile(join(root, "a.mjs"), "A"); await writeFile(join(root, "b.mjs"), "B");
  let workspaceId = "", grantId = "";
  async function authorize() {
    const opened = await f.request("workspace.open", { path: root }); assert.ok(opened.success);
    workspaceId = (opened.result.workspace as { id: string }).id;
    const allowed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId }); assert.ok(allowed.success); grantId = (allowed.result.grant as { id: string }).id;
  }
  await authorize();
  const editA = { operation: "edit", path: "a.mjs", oldText: "A", newText: "X" };
  const editB = { operation: "edit", path: "b.mjs", oldText: "B", newText: "Y" };
  async function submitRaw(args: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    f.setTool("workspace_propose_batch", args);
    const response = await f.request("conversation.chat.submit", { ...f.input("联动提案"), ...extra }); assert.ok(response.success); await f.settled(response.result.submissionId);
    return JSON.stringify(f.calls.at(-1)?.messages);
  }
  const missingCoverage = await submitRaw({ grantId, files: [editA, editB], test: { files: ["a.mjs"], tests: ["a.mjs"] } }, { projectTests: true, testGrantId: grantId });
  assert.match(missingCoverage, /INVALID_PARAMS/); assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  for (const files of [
    [editA],
    Array.from({ length: 5 }, (_, index) => ({ operation: "edit", path: `f${index}.mjs`, oldText: "A", newText: "X" })),
    [editA, { ...editB, path: "A.MJS" }],
    [editA, { operation: "create", path: "new.mjs", content: "X", oldText: "bad" }],
    [editA, { operation: "edit", path: "b.mjs", content: "bad" }],
    [editA, { ...editB, edits: [{ oldText: "B", newText: "Y" }] }],
    [editA, { operation: "edit", path: "b.mjs", edits: [{ oldText: "B", newText: "Y" }, { oldText: "B", newText: "Y" }], oldText: "B", newText: "Y" }],
    [editA, { operation: "edit", path: "b.mjs", edits: [{ oldText: "B".repeat(8001), newText: "Y" }, { oldText: "B".repeat(8001), newText: "Y" }] }],
    [editA, { ...editB, path: ".hidden.mjs" }],
  ]) {
    const output = await submitRaw({ grantId, files }); assert.match(output, /Validation failed|INVALID_PARAMS|WORKSPACE_PATH_DENIED/); assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  }
  const proposed = async (files: unknown[]) => {
    f.setTool("workspace_propose_batch", { grantId, files });
    const response = await f.request("conversation.chat.submit", f.input("联动提案")); assert.ok(response.success);
    return { submissionId: response.result.submissionId, change: await f.pendingChange() };
  };
  const stale = await proposed([editA, editB]); await writeFile(join(root, "a.mjs"), "external-A");
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: stale.change.id, approved: true })).success); await f.settled(stale.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_FILE_CHANGED/); assert.equal(await readFile(join(root, "a.mjs"), "utf8"), "external-A"); assert.equal(await readFile(join(root, "b.mjs"), "utf8"), "B");
  await writeFile(join(root, "a.mjs"), "A"); await authorize();
  const create = { operation: "create", path: "helper.mjs", content: "H" };
  const occupied = await proposed([editB, create]); await writeFile(join(root, "helper.mjs"), "external-H");
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: occupied.change.id, approved: true })).success); await f.settled(occupied.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_FILE_EXISTS/); assert.equal(await readFile(join(root, "b.mjs"), "utf8"), "B"); assert.equal(await readFile(join(root, "helper.mjs"), "utf8"), "external-H");
  assert.deepEqual((await readdir(root)).sort(), ["a.mjs", "b.mjs", "helper.mjs"]);
  await authorize();
  const alreadyExists = await submitRaw({ grantId, files: [editB, create] }); assert.match(alreadyExists, /WORKSPACE_FILE_EXISTS/); assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  assert.equal(await readFile(join(root, "b.mjs"), "utf8"), "B");
});

test("file proposals reject stale content and ambiguous edits; rejection, revocation, stop and restart never auto-approve", { timeout: 20_000 }, async context => {
  const f = await fixture(context);
  const root = join(f.directory, "project"); await mkdir(root);
  const path = join(root, "README.md"); await writeFile(path, "original");
  const chosen = await f.request("workspace.open", { path: root }); assert.ok(chosen.success);
  const workspaceId = (chosen.result.workspace as { id: string }).id;
  let grantId = "";
  async function authorize() {
    const response = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId });
    assert.ok(response.success); grantId = (response.result.grant as { id: string }).id;
  }
  await authorize();
  async function start() {
    f.setTool("workspace_propose_edit", { grantId, path: "README.md", oldText: "original", newText: "replacement" });
    const submitted = await f.request("conversation.chat.submit", f.input("提出修改")); assert.ok(submitted.success);
    return { submissionId: submitted.result.submissionId, change: await f.pendingChange() };
  }
  const stale = await start();
  await writeFile(path, "external edit");
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: stale.change.id, approved: true })).success);
  await f.settled(stale.submissionId);
  assert.equal(await readFile(path, "utf8"), "external edit");
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_FILE_CHANGED/);
  await writeFile(path, "original");
  const rejected = await start();
  assert.ok((await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: rejected.change.id, approved: false })).success);
  await f.settled(rejected.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /rejected/);
  const revoked = await start();
  await f.request("conversation.workspace.revoke", { conversationId: f.conversation.id, grantId });
  const revokedFeedback = await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: revoked.change.id, approved: false, feedback: "撤销后的意见不能恢复授权" });
  assert.ok(!revokedFeedback.success && revokedFeedback.error.code === "WORKSPACE_CHANGE_NOT_FOUND");
  await f.settled(revoked.submissionId);
  assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  await authorize();
  const stopped = await start();
  await f.request("conversation.chat.abort", { conversationId: f.conversation.id });
  await f.settled(stopped.submissionId);
  const stoppedFeedback = await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: stopped.change.id, approved: false, feedback: "停止后不继续" });
  assert.ok(!stoppedFeedback.success && stoppedFeedback.error.code === "WORKSPACE_CHANGE_DECIDED");
  const interrupted = await start();
  await f.reopen(); await f.settled(interrupted.submissionId);
  assert.equal(f.host.workspace.changeState(f.conversation.id), null);
  assert.equal(await readFile(path, "utf8"), "original");
  const staleApproval = await f.request("conversation.workspace.decide", { conversationId: f.conversation.id, changeId: interrupted.change.id, approved: true });
  assert.ok(!staleApproval.success);
  const reopened = await f.request("workspace.open", { path: root }); assert.ok(reopened.success);
  const renewed = await f.request("conversation.workspace.authorize", { conversationId: f.conversation.id, workspaceId: (reopened.result.workspace as { id: string }).id });
  assert.ok(renewed.success); grantId = (renewed.result.grant as { id: string }).id;
  await writeFile(path, "original original");
  f.setTool("workspace_propose_edit", { grantId, path: "README.md", oldText: "original", newText: "replacement" });
  const ambiguous = await f.request("conversation.chat.submit", f.input()); assert.ok(ambiguous.success);
  await f.settled(ambiguous.result.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_EDIT_NOT_UNIQUE/);
  assert.equal(await readFile(path, "utf8"), "original original");
  await link(path, join(root, "alias.md"));
  f.setTool("workspace_propose_edit", { grantId, path: "README.md", oldText: "original original", newText: "replacement" });
  const linked = await f.request("conversation.chat.submit", f.input()); assert.ok(linked.success);
  await f.settled(linked.result.submissionId);
  assert.match(JSON.stringify(f.calls.at(-1)?.messages), /WORKSPACE_PATH_DENIED/);
  assert.equal(await readFile(path, "utf8"), "original original");
});

test("native chat submits idempotently, carries context and restores transcript and model after reopen", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  const input = f.input();
  const [first, duplicate] = await Promise.all([
    f.request("conversation.chat.submit", input), f.request("conversation.chat.submit", input),
  ]);
  assert.ok(first.success && duplicate.success);
  assert.equal(first.result.submissionId, duplicate.result.submissionId);
  assert.equal((await f.settled(first.result.submissionId)).status, "done");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.max_tokens, 2048);
  assert.equal(f.calls[0]?.tools, undefined);
  const second = await f.request("conversation.chat.submit", f.input("再说一句"));
  assert.ok(second.success);
  assert.equal((await f.settled(second.result.submissionId)).status, "done");
  assert.ok(JSON.stringify(f.calls[1]?.messages).includes("本地回复完成"));
  await f.reopen();
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success);
  assert.equal(status.result.running, false);
  assert.deepEqual(status.result.model, { providerId: f.config.id, modelId: f.config.modelId });
  const conversation = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(conversation);
  const entries = await conversation.entries({ order: "ascending" }, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter((entry) => entry.kind === "studio.chat-input").length, 2);
  assert.equal(entries.items.filter((entry) => entry.kind === "pi.assistant").length, 2);
  await f.credentials.delete(f.config.id);
  const retry = await f.request("conversation.chat.submit", input);
  assert.ok(retry.success);
  assert.equal(retry.result.submissionId, first.result.submissionId);
  assert.equal(f.calls.length, 2);
  const conflict = await f.request("conversation.chat.submit", { ...input, content: "different" });
  assert.ok(!conflict.success);
  assert.equal(conflict.error.code, "REQUEST_ID_CONFLICT");
});

test("chat rejects busy conversation and native abort stops its generation", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.setMode("slow");
  const first = await f.request("conversation.chat.submit", f.input());
  assert.ok(first.success);
  const busy = await f.request("conversation.chat.submit", f.input("second"));
  assert.ok(!busy.success);
  assert.equal(busy.error.code, "CONVERSATION_BUSY");
  const abort = await f.request("conversation.chat.abort", { conversationId: f.conversation.id });
  assert.ok(abort.success);
  assert.equal((await f.settled(first.result.submissionId)).status, "unanswered");
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success);
  assert.equal(status.result.running, false);
  assert.equal(status.result.failureReason, "aborted");
});

test("native streamed thinking is bounded, excludes redacted payloads and survives completed history reopen", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  const thinking = "预览之前" + "思".repeat(12000) + "思考末尾";
  f.enableThinking(thinking); f.setMode("slow");
  const submitted = await f.request("conversation.chat.submit", f.input());
  assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (true) {
    const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
    assert.ok(status.success);
    if (status.result.phase === "thinking") {
      assert.equal(status.result.partialThinking, thinking.slice(-12000));
      assert.equal(status.result.thinkingTruncated, true);
      assert.equal(status.result.partialText, "");
      break;
    }
    assert.ok(Date.now() < deadline, "native thinking reaches committed status");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await f.host.harness.commit(async tx => {
    const live = await tx.doc(LiveDoc, f.conversation.id as ConversationId);
    assert.ok(live.generation?.message);
    live.generation.message.content.push({ type: "thinking", thinking: "redacted-private-payload", redacted: true, thinkingSignature: "opaque-signature" });
  }, BACKGROUND_CONTEXT);
  const filtered = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(filtered.success);
  assert.equal(JSON.stringify(filtered).includes("redacted-private-payload"), false);
  assert.equal(JSON.stringify(filtered).includes("opaque-signature"), false);
  f.finishThinking();
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  await f.reopen();
  const idle = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(idle.success);
  assert.equal(idle.result.phase, null);
  assert.equal(idle.result.partialThinking, "");
  assert.equal(idle.result.thinkingTruncated, false);
  const history = await f.request("conversation.entries", { conversationId: f.conversation.id });
  assert.ok(history.success);
  assert.ok(JSON.stringify(history.result).includes(thinking), "preview limits do not truncate Durable history");
  const conversation = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(conversation);
  const nativeHistory = await conversation.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  const assistant = nativeHistory.items.flatMap(entry => entry.model ?? []).find(message => message.role === "assistant");
  assert.ok(assistant?.role === "assistant");
  assert.ok(typeof assistant.durationMs === "number" && Number.isFinite(assistant.durationMs) && assistant.durationMs >= 0,
    "the native stream duration is preserved through policy forwarding, Durable storage and reopen");
  assert.equal(f.calls.length, 1);
});

test("text-only streaming reports responding and abort clears the live projection", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.setMode("slow");
  const submitted = await f.request("conversation.chat.submit", f.input());
  assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (true) {
    const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
    assert.ok(status.success);
    if (status.result.phase === "responding") {
      assert.equal(status.result.partialText, "本地回复");
      assert.equal(status.result.partialThinking, "");
      break;
    }
    assert.ok(Date.now() < deadline);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await f.request("conversation.chat.abort", { conversationId: f.conversation.id });
  await f.settled(submitted.result.submissionId);
  const stopped = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(stopped.success);
  assert.equal(stopped.result.phase, null);
  assert.equal(stopped.result.partialText, "");
  assert.equal(stopped.result.partialThinking, "");
});

test("thinking levels reach the native request and survive resume, reopen and idempotent retry", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  function reasoningModel() {
    const provider = f.host.models.getProvider(f.config.id);
    assert.ok(provider);
    const models = provider.getModels();
    f.host.models.setProvider({ ...provider, getModels: () => models.map(model => ({
      ...model, reasoning: true,
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
      compat: { ...model.compat, supportsReasoningEffort: true },
    })) });
  }
  reasoningModel();
  f.setMode("error");
  const input = { ...f.input(), thinkingLevel: "high" };
  const first = await f.request("conversation.chat.submit", input);
  assert.ok(first.success);
  assert.equal((await f.settled(first.result.submissionId)).status, "unanswered");
  assert.equal(f.calls[0]?.reasoning_effort, "high");
  await f.reopen();
  reasoningModel();
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success);
  assert.equal(status.result.thinkingLevel, "high");
  assert.equal(status.result.canResume, true);
  f.setMode("success");
  const resumed = await f.request("conversation.chat.resume", { conversationId: f.conversation.id, requestId: randomUUID() });
  assert.ok(resumed.success);
  assert.equal((await f.settled(resumed.result.submissionId)).status, "done");
  assert.equal(f.calls[1]?.reasoning_effort, "high");
  const conflict = await f.request("conversation.chat.submit", { ...input, thinkingLevel: "low" });
  assert.ok(!conflict.success);
  assert.equal(conflict.error.code, "REQUEST_ID_CONFLICT");
  await f.credentials.delete(f.config.id);
  f.host.models.deleteProvider(f.config.id);
  const retry = await f.request("conversation.chat.submit", input);
  assert.ok(retry.success);
  assert.equal(retry.result.submissionId, first.result.submissionId);
  assert.equal(f.calls.length, 2);
  const agent = await f.host.harness.snapshot(AgentDoc, f.conversation.id as ConversationId, BACKGROUND_CONTEXT);
  assert.equal(agent?.thinkingLevel, "high");
});

test("invalid or unsupported thinking levels leave conversation state unchanged and do not call models", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  for (const [thinkingLevel, code] of [["high", "THINKING_LEVEL_UNSUPPORTED"], ["auto", "INVALID_PARAMS"], [42, "INVALID_PARAMS"], [null, "INVALID_PARAMS"]]) {
    const result = await f.request("conversation.chat.submit", { ...f.input(), thinkingLevel });
    assert.ok(!result.success);
    assert.equal(result.error.code, code);
  }
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success);
  assert.equal(status.result.latestEntryId, null);
  assert.equal(f.calls.length, 0);
  const input = f.input();
  const first = await f.request("conversation.chat.submit", input);
  assert.ok(first.success);
  await f.settled(first.result.submissionId);
  const retry = await f.request("conversation.chat.submit", { ...input, thinkingLevel: "off" });
  assert.ok(retry.success);
  assert.equal(retry.result.submissionId, first.result.submissionId);
});

test("legacy input without thinking metadata still deduplicates after reopen", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  const input = f.input();
  const conversation = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(conversation);
  const submissionId = await f.host.harness.commit(tx => conversation.submit(tx, {
    type: "input", requestId: input.requestId, content: input.content,
    entry: { kind: "studio.chat-input", data: { providerId: input.providerId, modelId: input.modelId } },
  }), BACKGROUND_CONTEXT);
  f.host.harness.resume();
  await f.settled(submissionId);
  await f.reopen();
  await f.credentials.delete(f.config.id);
  const retry = await f.request("conversation.chat.submit", input);
  assert.ok(retry.success);
  assert.equal(retry.result.submissionId, submissionId);
  const explicitOff = await f.request("conversation.chat.submit", { ...input, thinkingLevel: "off" });
  assert.ok(explicitOff.success);
  assert.equal(explicitOff.result.submissionId, submissionId);
  const conflict = await f.request("conversation.chat.submit", { ...input, thinkingLevel: "high" });
  assert.ok(!conflict.success);
  assert.equal(conflict.error.code, "REQUEST_ID_CONFLICT");
  assert.equal(f.calls.length, 0);
});

test("model capability changes during credential lookup are rejected before submission", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  const checkAuth = f.host.models.checkAuth.bind(f.host.models);
  context.mock.method(f.host.models, "checkAuth", async (...args: Parameters<typeof checkAuth>) => {
    const auth = await checkAuth(...args);
    const provider = f.host.models.getProvider(f.config.id);
    assert.ok(provider);
    const models = provider.getModels();
    f.host.models.setProvider({ ...provider, getModels: () => models.map(model => ({ ...model, reasoning: true, thinkingLevelMap: { off: null } })) });
    return auth;
  });
  const result = await f.request("conversation.chat.submit", f.input());
  assert.ok(!result.success);
  assert.equal(result.error.code, "THINKING_LEVEL_UNSUPPORTED");
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success);
  assert.equal(status.result.latestEntryId, null);
  assert.equal(f.calls.length, 0);
});

test("upstream authentication errors are sanitized before Durable stores entries, status and task outcome", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.setMode("error");
  const submitted = await f.request("conversation.chat.submit", f.input());
  assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "unanswered");
  const conversation = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(conversation);
  const entries = await conversation.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  const inspected = await f.host.harness.inspect(BACKGROUND_CONTEXT);
  const live = await f.host.harness.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT);
  assert.ok(live?.runFailure);
  const task = await f.host.harness.getTask(live.runFailure.taskId, BACKGROUND_CONTEXT);
  assert.equal(task?.state.status, "terminal");
  assert.equal(JSON.stringify([entries, status, inspected, task]).includes("synthetic-chat-secret"), false);
  assert.ok(status.success);
  assert.equal(status.result.failureReason, "model_error");
  assert.equal(f.calls.length, 1, "Failed authentication is not retried");
});

test("chat validates parameters, credentials and user visibility without creating a model request", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  const root = await f.host.root();
  for (const method of ["conversation.chat.submit", "conversation.chat.status", "conversation.chat.abort", "conversation.chat.resume", "conversation.usage", "conversation.context.usage", "conversation.context.reset"]) {
    const input = method.endsWith("submit") ? { ...f.input(), conversationId: root.id } : method.endsWith("resume") || method.endsWith("reset") ? { conversationId: root.id, requestId: randomUUID() } : { conversationId: root.id };
    const hidden = await f.request(method, input);
    assert.ok(!hidden.success);
    assert.equal(hidden.error.code, "CONVERSATION_NOT_FOUND");
  }
  for (const input of [{ ...f.input(), content: "" }, { ...f.input(), content: "a".repeat(8001) }, { ...f.input(), apiKey: "synthetic" }]) {
    const invalid = await f.request("conversation.chat.submit", input);
    assert.ok(!invalid.success);
    assert.equal(invalid.error.code, "INVALID_PARAMS");
  }
  await f.credentials.delete(f.config.id);
  const missing = await f.request("conversation.chat.submit", f.input());
  assert.ok(!missing.success);
  assert.equal(missing.error.code, "PROVIDER_NOT_CONFIGURED");
  assert.equal(f.calls.length, 0);
});

test("context usage reads the last request including cache, not cumulative spend, without auth or model calls", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  const empty = await f.request("conversation.context.usage", { conversationId: f.conversation.id });
  assert.ok(empty.success);
  assert.equal(empty.result.state, "empty");
  assert.equal(empty.result.lastRequest, null);
  f.enableUsage();
  for (const content of ["第一轮", "第二轮"]) {
    const sent = await f.request("conversation.chat.submit", f.input(content));
    assert.ok(sent.success);
    await f.settled(sent.result.submissionId);
  }
  const measured = await f.request("conversation.context.usage", { conversationId: f.conversation.id });
  assert.ok(measured.success);
  assert.equal(measured.result.state, "reported");
  assert.deepEqual(measured.result.lastRequest, {
    providerId: f.config.id, modelId: f.config.modelId, inputTokens: 12, outputTokens: 5,
    cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 3, contextWindow: 32768,
  });
  assert.equal(JSON.stringify(measured).includes("synthetic-chat-secret"), false);
  await f.reopen();
  await f.credentials.delete(f.config.id);
  const restored = await f.request("conversation.context.usage", { conversationId: f.conversation.id });
  assert.ok(restored.success);
  assert.deepEqual(restored.result, measured.result);
  f.host.models.deleteProvider(f.config.id);
  const missingCatalog = await f.request("conversation.context.usage", { conversationId: f.conversation.id });
  assert.ok(missingCatalog.success);
  assert.deepEqual(missingCatalog.result.lastRequest, { ...measured.result.lastRequest as object, contextWindow: null });
  assert.equal(f.calls.length, 2);
  for (const params of [{}, { conversationId: -1 }, { conversationId: f.conversation.id, apiKey: "private" }]) {
    const invalid = await f.request("conversation.context.usage", params);
    assert.ok(!invalid.success);
    assert.equal(invalid.error.code, "INVALID_PARAMS");
  }
});

test("context usage respects native reset and fork boundaries and does not inherit cumulative totals", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.enableUsage();
  const sent = await f.request("conversation.chat.submit", f.input());
  assert.ok(sent.success);
  await f.settled(sent.result.submissionId);
  const source = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(source);
  const entries = await source.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  const answer = entries.items.find(entry => entry.kind === "pi.assistant");
  assert.ok(answer);
  const fork = await f.request("conversation.fork", { conversationId: f.conversation.id, entryId: answer.id, requestId: randomUUID() });
  assert.ok(fork.success);
  const child = fork.result.conversation as { id: number };
  const inherited = await f.request("conversation.context.usage", { conversationId: child.id });
  assert.ok(inherited.success);
  assert.equal(inherited.result.state, "reported");
  const reset = await f.request("conversation.context.reset", { conversationId: f.conversation.id, requestId: randomUUID() });
  assert.ok(reset.success);
  const cleared = await f.request("conversation.context.usage", { conversationId: f.conversation.id });
  assert.ok(cleared.success);
  assert.equal(cleared.result.state, "empty");
  assert.equal(cleared.result.lastRequest, null);
  const childAgain = await f.request("conversation.context.usage", { conversationId: child.id });
  assert.ok(childAgain.success);
  assert.deepEqual(childAgain.result, inherited.result);
  const totals = await f.request("conversation.usage", { conversationId: f.conversation.id });
  assert.ok(totals.success);
  assert.ok(Array.isArray(totals.result.items));
  assert.equal(totals.result.items[0].totalTokens, 17);
  assert.equal(f.calls.length, 1);
});

test("missing latest usage is unreported instead of zero or an older request, and stopped responses stay excluded", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.enableUsage();
  const first = await f.request("conversation.chat.submit", f.input());
  assert.ok(first.success);
  await f.settled(first.result.submissionId);
  f.setMode("slow");
  const stopped = await f.request("conversation.chat.submit", f.input("停止这轮"));
  assert.ok(stopped.success);
  await f.request("conversation.chat.abort", { conversationId: f.conversation.id });
  await f.settled(stopped.result.submissionId);
  const prior = await f.request("conversation.context.usage", { conversationId: f.conversation.id });
  assert.ok(prior.success);
  assert.equal(prior.result.state, "reported");
  f.disableUsage(); f.setMode("success");
  const next = await f.request("conversation.chat.submit", f.input("不报告用量"));
  assert.ok(next.success);
  await f.settled(next.result.submissionId);
  const unreported = await f.request("conversation.context.usage", { conversationId: f.conversation.id });
  assert.ok(unreported.success);
  assert.equal(unreported.result.state, "unreported");
  assert.equal(unreported.result.lastRequest, null);
});

test("conversation usage reads native whole-history totals, remains isolated and survives reopen without auth or model calls", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.enableUsage();
  const empty = await f.request("conversation.usage", { conversationId: f.conversation.id });
  assert.ok(empty.success);
  assert.deepEqual(empty.result, { items: [], nextAfterModel: null });
  const inputs = [f.input("统计第一轮"), f.input("统计第二轮")];
  for (const input of inputs) {
    const submitted = await f.request("conversation.chat.submit", input);
    assert.ok(submitted.success);
    assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  }
  const retry = await f.request("conversation.chat.submit", inputs[0]!);
  assert.ok(retry.success);
  const usage = await f.request("conversation.usage", { conversationId: f.conversation.id });
  assert.ok(usage.success);
  const native = await f.host.harness.snapshot(UsageDoc, f.conversation.id as ConversationId, BACKGROUND_CONTEXT);
  const key = `${f.config.id}/${f.config.modelId}`;
  assert.ok(native?.models[key]);
  assert.equal(native.models[key].totalTokens, 34);
  assert.deepEqual(usage.result, { items: [{
    model: key, inputTokens: native.models[key].input, outputTokens: 10,
    cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 6, totalTokens: 34, costUsd: null,
  }], nextAfterModel: null });
  await f.reopen();
  await f.credentials.delete(f.config.id);
  const reopened = await f.request("conversation.usage", { conversationId: f.conversation.id });
  assert.ok(reopened.success);
  assert.deepEqual(reopened.result, usage.result);
  const other = await createUserConversation(f.host.harness, randomUUID(), "独立用量");
  const isolated = await f.request("conversation.usage", { conversationId: other.id });
  assert.ok(isolated.success);
  assert.deepEqual(isolated.result, { items: [], nextAfterModel: null });
  assert.equal(f.calls.length, 2);
});

test("conversation usage paginates native model buckets and exposes only valid public counters", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  await f.host.harness.commit(async (tx) => {
    const ledger = await tx.doc(UsageDoc, f.conversation.id as ConversationId);
    for (let i = 0; i < 51; i++) ledger.models[`model-${String(i).padStart(3, "0")}`] = {
      input: i === 0 ? -1 : 12, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 19,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: i === 1 ? -1 : 0.003 },
    };
    Object.assign(ledger.models["model-000"]!, { privateField: "synthetic-usage-private" });
  }, BACKGROUND_CONTEXT);
  const first = await f.request("conversation.usage", { conversationId: f.conversation.id, limit: 50 });
  assert.ok(first.success);
  assert.ok(Array.isArray(first.result.items));
  assert.equal(first.result.items.length, 50);
  assert.equal(first.result.nextAfterModel, "model-049");
  assert.deepEqual(first.result.items[0], {
    model: "model-000", inputTokens: null, outputTokens: 5, cacheReadTokens: 2,
    cacheWriteTokens: 0, reasoningTokens: null, totalTokens: 19, costUsd: 0.003,
  });
  assert.equal(first.result.items[1].costUsd, null);
  assert.equal(JSON.stringify(first).includes("synthetic-usage-private"), false);
  const next = await f.request("conversation.usage", { conversationId: f.conversation.id, afterModel: "model-049" });
  assert.ok(next.success);
  assert.ok(Array.isArray(next.result.items));
  assert.equal(next.result.items.length, 1);
  assert.equal(next.result.items[0].model, "model-050");
  assert.equal(next.result.nextAfterModel, null);
  for (const params of [{}, { conversationId: f.conversation.id, limit: 51 }, { conversationId: f.conversation.id, afterModel: 42 },
    { conversationId: f.conversation.id, extra: true }, { conversationId: f.conversation.id, afterModel: "x".repeat(1025) }]) {
    const invalid = await f.request("conversation.usage", params);
    assert.ok(!invalid.success);
    assert.equal(invalid.error.code, "INVALID_PARAMS");
  }
  assert.equal(f.calls.length, 0);
});

test("stopping after usage is reported keeps the native attempt counters through error sanitization", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.enableUsage(); f.setMode("slow");
  const submitted = await f.request("conversation.chat.submit", f.input());
  assert.ok(submitted.success);
  const deadline = Date.now() + 5000;
  while (true) {
    const live = await f.host.harness.snapshot(LiveDoc, f.conversation.id as ConversationId, BACKGROUND_CONTEXT);
    if (live?.generation?.message?.usage.totalTokens === 17) break;
    assert.ok(Date.now() < deadline, "model usage reaches the native live message before stopping");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "unanswered");
  const usage = await f.request("conversation.usage", { conversationId: f.conversation.id });
  assert.ok(usage.success);
  assert.ok(Array.isArray(usage.result.items));
  assert.equal(usage.result.items[0].totalTokens, 17);
  assert.equal(usage.result.items[0].reasoningTokens, 3);
  const conversation = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(conversation);
  const entries = await conversation.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(JSON.stringify(entries).includes("synthetic-chat-secret"), false);
});

test("failed generation resumes through native continue without duplicating user entries, including concurrent retries", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.setMode("error");
  const originalInput = f.input("失败后继续的原消息");
  const first = await f.request("conversation.chat.submit", originalInput);
  assert.ok(first.success);
  assert.equal((await f.settled(first.result.submissionId)).status, "unanswered");
  await f.reopen();
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success);
  assert.equal(status.result.canResume, true);
  f.setMode("success");
  const input = { conversationId: f.conversation.id, requestId: randomUUID() };
  const [resumed, duplicate] = await Promise.all([
    f.request("conversation.chat.resume", input), f.request("conversation.chat.resume", input),
  ]);
  assert.ok(resumed.success && duplicate.success);
  assert.equal(resumed.result.submissionId, duplicate.result.submissionId);
  const settled = await f.settled(resumed.result.submissionId);
  assert.equal(settled.type, "continue");
  assert.equal(settled.status, "done");
  assert.equal(f.calls.length, 2);
  assert.ok(JSON.stringify(f.calls[1]?.messages).includes(originalInput.content));
  const conversation = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(conversation);
  const entries = await conversation.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter((entry) => entry.kind === "studio.chat-input").length, 1);
  await f.credentials.delete(f.config.id);
  const retry = await f.request("conversation.chat.resume", input);
  assert.ok(retry.success);
  assert.equal(retry.result.submissionId, resumed.result.submissionId);
  const conflict = await f.request("conversation.chat.resume", { ...input, requestId: originalInput.requestId });
  assert.ok(!conflict.success);
  assert.equal(conflict.error.code, "REQUEST_ID_CONFLICT");
});

test("stopped generation can continue, while empty, answered and busy conversations reject new continue requests", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  const resume = () => f.request("conversation.chat.resume", { conversationId: f.conversation.id, requestId: randomUUID() });
  const empty = await resume();
  assert.ok(!empty.success);
  assert.equal(empty.error.code, "CHAT_NOT_RESUMABLE");
  f.setMode("slow");
  const first = await f.request("conversation.chat.submit", f.input());
  assert.ok(first.success);
  while (f.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  const busy = await resume();
  assert.ok(!busy.success);
  assert.equal(busy.error.code, "CONVERSATION_BUSY");
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success);
  await f.settled(first.result.submissionId);
  f.setMode("success");
  const resumed = await resume();
  assert.ok(resumed.success);
  assert.equal((await f.settled(resumed.result.submissionId)).status, "done");
  const answered = await resume();
  assert.ok(!answered.success);
  assert.equal(answered.error.code, "CHAT_NOT_RESUMABLE");
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success);
  assert.equal(status.result.canResume, false);
  assert.equal(f.calls.length, 2);
});

test("independent conversations keep their contexts and native run cancellation separate", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.setMode("slow");
  const first = await f.request("conversation.chat.submit", f.input("独立会话甲"));
  assert.ok(first.success);
  while (f.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  f.setMode("success");
  const secondConversation = await createUserConversation(f.host.harness, randomUUID(), "Other");
  const second = await f.request("conversation.chat.submit", { ...f.input("独立会话乙"), conversationId: secondConversation.id });
  assert.ok(second.success);
  assert.equal((await f.settled(second.result.submissionId)).status, "done");
  assert.ok(JSON.stringify(f.calls[1]?.messages).includes("独立会话乙"));
  assert.equal(JSON.stringify(f.calls[1]?.messages).includes("独立会话甲"), false);
  const firstStatus = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(firstStatus.success);
  assert.equal(firstStatus.result.running, true);
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success);
  const secondStatus = await f.request("conversation.chat.status", { conversationId: secondConversation.id });
  assert.ok(secondStatus.success);
  assert.equal(secondStatus.result.failureReason, null);
});

test("reopen resumes a paused native run without admitting the user input twice", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.setMode("slow");
  const input = f.input("重启期间的消息");
  const submitted = await f.request("conversation.chat.submit", input);
  assert.ok(submitted.success);
  while (f.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  f.setMode("success");
  await f.reopen();
  const settled = await f.settled(submitted.result.submissionId);
  assert.equal(settled.status, "done");
  assert.equal(f.calls.length, 2, "A gracefully paused request resumes through Durable, rather than a new submission");
  const retry = await f.request("conversation.chat.submit", input);
  assert.ok(retry.success);
  assert.equal(retry.result.submissionId, submitted.result.submissionId);
  const conversation = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(conversation);
  const entries = await conversation.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.equal(entries.items.filter((entry) => entry.kind === "studio.chat-input").length, 1);
});

test("native context reset is idempotent across reopen and keeps transcript, model and usage while excluding old messages", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.enableUsage();
  const oldInput = f.input("旧上下文唯一标记");
  const first = await f.request("conversation.chat.submit", oldInput);
  assert.ok(first.success);
  await f.settled(first.result.submissionId);
  const conversation = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(conversation);
  const before = await conversation.entries({ order: "ascending" }, 20, undefined, BACKGROUND_CONTEXT);
  const usageBefore = await f.request("conversation.usage", { conversationId: f.conversation.id });
  assert.ok(usageBefore.success);
  await f.credentials.delete(f.config.id);
  const input = { conversationId: f.conversation.id, requestId: randomUUID() };
  const [reset, duplicate] = await Promise.all([1, 2].map(() => f.request("conversation.context.reset", input)));
  assert.ok(reset.success && duplicate.success);
  assert.equal(reset.result.submissionId, duplicate.result.submissionId);
  assert.equal((await f.settled(reset.result.submissionId)).status, "done");
  const after = await conversation.entries({ order: "ascending" }, 20, undefined, BACKGROUND_CONTEXT);
  assert.deepEqual(after.items.slice(0, before.items.length), before.items);
  const resets = after.items.filter((entry) => entry.kind === "pi.reset");
  assert.equal(resets.length, 1);
  assert.equal(resets[0]?.head, resets[0]?.id);
  assert.equal(reset.result.entryId, resets[0]?.id);
  assert.deepEqual(duplicate.result, reset.result);
  assert.equal((await conversation.context(BACKGROUND_CONTEXT)).messages.length, 0);
  await f.reopen();
  const retried = await f.request("conversation.context.reset", input);
  assert.ok(retried.success);
  assert.equal(retried.result.submissionId, reset.result.submissionId);
  const usageAfter = await f.request("conversation.usage", { conversationId: f.conversation.id });
  assert.ok(usageAfter.success);
  assert.deepEqual(usageAfter.result, usageBefore.result);
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success);
  assert.equal(status.result.contextReset, true);
  assert.equal(status.result.canResume, false);
  assert.deepEqual(status.result.model, { providerId: f.config.id, modelId: f.config.modelId });
  assert.equal(f.calls.length, 1, "reset and retries do not call the model or require credentials");
  const originalRetry = await f.request("conversation.chat.submit", oldInput);
  assert.ok(originalRetry.success);
  assert.equal(originalRetry.result.submissionId, first.result.submissionId);
  await f.credentials.modify(f.config.id, async () => ({ type: "api_key", key: "synthetic-chat-secret" }));
  const newInput = await f.request("conversation.chat.submit", f.input("新上下文的问题"));
  assert.ok(newInput.success);
  await f.settled(newInput.result.submissionId);
  assert.equal(f.calls.length, 2);
  assert.equal(JSON.stringify(f.calls[1]?.messages).includes("旧上下文唯一标记"), false);
  assert.equal(JSON.stringify(f.calls[1]?.messages).includes("本地回复完成"), false);
  assert.ok(JSON.stringify(f.calls[1]?.messages).includes("新上下文的问题"));
});

test("context reset rejects busy and invalid requests and prevents resuming the old failed context", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.setMode("slow");
  const input = f.input("准备停止与重置");
  const running = await f.request("conversation.chat.submit", input);
  assert.ok(running.success);
  const resetInput = { conversationId: f.conversation.id, requestId: randomUUID() };
  const busy = await f.request("conversation.context.reset", resetInput);
  assert.ok(!busy.success);
  assert.equal(busy.error.code, "CONVERSATION_BUSY");
  assert.ok((await f.request("conversation.chat.abort", { conversationId: f.conversation.id })).success);
  await f.settled(running.result.submissionId);
  const reset = await f.request("conversation.context.reset", resetInput);
  assert.ok(reset.success);
  const status = await f.request("conversation.chat.status", { conversationId: f.conversation.id });
  assert.ok(status.success);
  assert.equal(status.result.failureReason, null);
  assert.equal(status.result.canResume, false);
  const resume = await f.request("conversation.chat.resume", { conversationId: f.conversation.id, requestId: randomUUID() });
  assert.ok(!resume.success);
  assert.equal(resume.error.code, "CHAT_NOT_RESUMABLE");
  for (const [method, params] of [
    ["conversation.context.reset", { conversationId: f.conversation.id, requestId: input.requestId }],
    ["conversation.chat.submit", { ...input, requestId: resetInput.requestId }],
    ["conversation.chat.resume", resetInput],
  ] satisfies [string, Record<string, unknown>][]) {
    const conflict = await f.request(method, params);
    assert.ok(!conflict.success);
    assert.equal(conflict.error.code, "REQUEST_ID_CONFLICT");
  }
  for (const params of [{}, { conversationId: f.conversation.id }, { ...resetInput, requestId: "invalid" }, { ...resetInput, extra: true }]) {
    const invalid = await f.request("conversation.context.reset", params);
    assert.ok(!invalid.success);
    assert.equal(invalid.error.code, "INVALID_PARAMS");
  }
});


test("native fork is atomic and idempotent, inherits only selected history and model, and starts its own usage", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  f.enableUsage();
  const first = await f.request("conversation.chat.submit", f.input("分支之前唯一标记"));
  assert.ok(first.success);
  await f.settled(first.result.submissionId);
  const source = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(source);
  const history = await source.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  const boundary = history.items.find((entry) => entry.kind === "pi.assistant");
  assert.ok(boundary);
  const second = await f.request("conversation.chat.submit", f.input("分支之后不应继承的标记"));
  assert.ok(second.success);
  await f.settled(second.result.submissionId);
  const before = await source.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  const originalUsage = await f.request("conversation.usage", { conversationId: source.id });
  await f.credentials.delete(f.config.id);
  const input = { conversationId: source.id, entryId: boundary.id, requestId: randomUUID() };
  const [fork, duplicate] = await Promise.all([f.request("conversation.fork", input), f.request("conversation.fork", input)]);
  assert.ok(fork.success && duplicate.success);
  assert.deepEqual(fork.result, duplicate.result);
  const child = fork.result.conversation as { id: number; title: string; forkedFrom: { conversationId: number; entryId: number } };
  assert.notEqual(child.id, source.id);
  assert.equal(child.title, "Chat test（分支）");
  assert.deepEqual(child.forkedFrom, { conversationId: source.id, entryId: boundary.id });
  const native = await f.host.conversation(child.id as ConversationId);
  assert.ok(native);
  assert.deepEqual(await native.entries({}, 20, undefined, BACKGROUND_CONTEXT), history);
  const status = await f.request("conversation.chat.status", { conversationId: child.id });
  assert.ok(status.success);
  assert.deepEqual(status.result.model, { providerId: f.config.id, modelId: f.config.modelId });
  assert.equal(status.result.running, false);
  assert.equal(status.result.canResume, false);
  const usage = await f.request("conversation.usage", { conversationId: child.id });
  assert.ok(usage.success);
  assert.deepEqual(usage.result, { items: [], nextAfterModel: null });
  assert.equal(f.calls.length, 2, "Creating a fork needs no credentials or model request");
  await f.reopen();
  const retry = await f.request("conversation.fork", input);
  assert.ok(retry.success);
  assert.deepEqual(retry.result, fork.result);
  const list = await f.request("conversation.list", {});
  assert.ok(list.success);
  assert.equal((list.result.items as { id: number }[]).length, 2);
  await f.credentials.modify(f.config.id, async () => ({ type: "api_key", key: "synthetic-chat-secret" }));
  const submitted = await f.request("conversation.chat.submit", { ...f.input("分支自己的问题"), conversationId: child.id });
  assert.ok(submitted.success);
  assert.equal((await f.settled(submitted.result.submissionId)).status, "done");
  const messages = JSON.stringify(f.calls[2]?.messages);
  assert.ok(messages.includes("分支之前唯一标记"));
  assert.ok(messages.includes("本地回复完成"));
  assert.ok(messages.includes("分支自己的问题"));
  assert.equal(messages.includes("分支之后不应继承的标记"), false);
  const reopenedSource = await f.host.conversation(source.id);
  assert.ok(reopenedSource);
  assert.deepEqual(await reopenedSource.entries({}, 20, undefined, BACKGROUND_CONTEXT), before);
  const afterUsage = await f.request("conversation.usage", { conversationId: source.id });
  assert.ok(afterUsage.success && originalUsage.success);
  assert.deepEqual(afterUsage.result, originalUsage.result);
  const childUsage = await f.request("conversation.usage", { conversationId: child.id });
  assert.ok(childUsage.success);
  assert.equal((childUsage.result.items as { totalTokens: number }[])[0]?.totalTokens, 17);
});

test("fork rejects invisible, foreign, unfinished entries and request conflicts without creating conversations", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  const submitted = await f.request("conversation.chat.submit", f.input());
  assert.ok(submitted.success);
  await f.settled(submitted.result.submissionId);
  const source = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(source);
  const entries = await source.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  const assistant = entries.items.find((entry) => entry.kind === "pi.assistant");
  const user = entries.items.find((entry) => entry.kind === "studio.chat-input");
  assert.ok(assistant && user);
  const createId = randomUUID();
  const other = await createUserConversation(f.host.harness, createId, "Other");
  const root = await f.host.root();
  for (const conversationId of [root.id, 999999]) {
    const result = await f.request("conversation.fork", { conversationId, entryId: assistant.id, requestId: randomUUID() });
    assert.ok(!result.success);
    assert.equal(result.error.code, "CONVERSATION_NOT_FOUND");
  }
  for (const input of [
    { conversationId: other.id, entryId: assistant.id },
    { conversationId: source.id, entryId: user.id },
    { conversationId: source.id, entryId: 999999 },
  ]) {
    const result = await f.request("conversation.fork", { ...input, requestId: randomUUID() });
    assert.ok(!result.success);
    assert.equal(result.error.code, "FORK_ENTRY_INVALID");
  }
  for (const bad of [{ entryId: -1 }, { requestId: "bad" }, { apiKey: "synthetic" }]) {
    const result = await f.request("conversation.fork", { conversationId: source.id, entryId: assistant.id, requestId: randomUUID(), ...bad });
    assert.ok(!result.success);
    assert.equal(result.error.code, "INVALID_PARAMS");
  }
  const conflict = await f.request("conversation.fork", { conversationId: source.id, entryId: assistant.id, requestId: createId });
  assert.ok(!conflict.success);
  assert.equal(conflict.error.code, "REQUEST_ID_CONFLICT");
  const input = { conversationId: source.id, entryId: assistant.id, requestId: randomUUID() };
  const fork = await f.request("conversation.fork", input);
  assert.ok(fork.success);
  const wrongEntry = await f.request("conversation.fork", { ...input, entryId: user.id });
  assert.ok(!wrongEntry.success);
  assert.equal(wrongEntry.error.code, "REQUEST_ID_CONFLICT");
  const wrongOperation = await f.request("conversation.create", { requestId: input.requestId });
  assert.ok(!wrongOperation.success);
  assert.equal(wrongOperation.error.code, "REQUEST_ID_CONFLICT");
  const child = fork.result.conversation as { id: number };
  const nested = await f.request("conversation.fork", { conversationId: child.id, entryId: assistant.id, requestId: randomUUID() });
  assert.ok(nested.success, "An inherited visible reply can be forked again");
  const list = await f.request("conversation.list", {});
  assert.ok(list.success);
  assert.equal((list.result.items as unknown[]).length, 4, "Rejected attempts must not leave indexed or orphaned forks");
  const records = await f.host.harness.commit((tx) => tx.scanConversations({}, 100), BACKGROUND_CONTEXT);
  assert.equal(records.items.length, 5, "Four user conversations and one hidden root");
});


test("forking an earlier reply leaves the active source run alone and rejects aborted and post-boundary replies", { timeout: 20_000 }, async (context) => {
  const f = await fixture(context);
  const first = await f.request("conversation.chat.submit", f.input());
  assert.ok(first.success);
  await f.settled(first.result.submissionId);
  const source = await f.host.conversation(f.conversation.id as ConversationId);
  assert.ok(source);
  const initial = await source.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  const boundary = initial.items.find((entry) => entry.kind === "pi.assistant");
  assert.ok(boundary);
  f.setMode("slow");
  const running = await f.request("conversation.chat.submit", f.input("原会话仍在生成"));
  assert.ok(running.success);
  const fork = await f.request("conversation.fork", { conversationId: source.id, entryId: boundary.id, requestId: randomUUID() });
  assert.ok(fork.success);
  const child = fork.result.conversation as { id: number };
  const sourceStatus = await f.request("conversation.chat.status", { conversationId: source.id });
  const childStatus = await f.request("conversation.chat.status", { conversationId: child.id });
  assert.ok(sourceStatus.success && childStatus.success);
  assert.equal(sourceStatus.result.running, true);
  assert.equal(childStatus.result.running, false);
  await f.request("conversation.chat.abort", { conversationId: source.id });
  await f.settled(running.result.submissionId);
  const stopped = await source.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  const aborted = stopped.items.find((entry) => entry.kind === "pi.assistant" && entry.id > boundary.id);
  if (aborted) {
    const result = await f.request("conversation.fork", { conversationId: source.id, entryId: aborted.id, requestId: randomUUID() });
    assert.ok(!result.success);
    assert.equal(result.error.code, "FORK_ENTRY_INVALID");
  }
  f.setMode("success");
  const later = await f.request("conversation.chat.submit", f.input("分支点之后的完整回复"));
  assert.ok(later.success);
  await f.settled(later.result.submissionId);
  const latest = await source.entries({}, 1, undefined, BACKGROUND_CONTEXT);
  assert.equal(latest.items[0]?.kind, "pi.assistant");
  const invisible = await f.request("conversation.fork", { conversationId: child.id, entryId: latest.items[0]!.id, requestId: randomUUID() });
  assert.ok(!invisible.success);
  assert.equal(invisible.error.code, "FORK_ENTRY_INVALID", "Parent history after the fork boundary is invisible in the child");
});
