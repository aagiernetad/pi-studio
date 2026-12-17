
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import ChatMessage from "./ChatMessage";
import StudioIcon from "./StudioIcon";
import ThinkingBlock from "./ThinkingBlock";
import ResponseMetrics from "./ResponseMetrics";

type TranscriptEntry = {
  id: number;
  kind: string;
  data: unknown;
  model: unknown;
};

type TranscriptCursor = Record<string, unknown>;

type TranscriptPage = {
  items: TranscriptEntry[];
  nextCursor: TranscriptCursor | null;
};

type Props = {
  conversationId: number;
  revision?: number;
  onForked?: (conversation: { id: number; title: string; createdAt: number }) => void;
  forkDisabled?: boolean;
};

const PAGE_SIZE = 10;

function inputFiles(entry: TranscriptEntry): { text: string; files: { path: string; sha256: string }[] } | null {
  if (entry.kind !== "studio.chat-input" || !entry.data || typeof entry.data !== "object" || !("fileSnapshots" in entry.data)) return null;
  const files = entry.data.fileSnapshots;
  if (!Array.isArray(files) || !files.length || files.length > 4 || !files.every(file => file && typeof file.path === "string" && typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256))) return null;
  const content = Array.isArray(entry.model) && entry.model[0]?.role === "user" ? entry.model[0].content : null;
  return Array.isArray(content) && content[0]?.type === "text" && typeof content[0].text === "string" ? { text: content[0].text, files } : null;
}

function formatContent(value: unknown): string {
  if (value === null || value === undefined) {
    return "无内容";
  }

  if (typeof value === "string") {
    return value;
  }

  return JSON.stringify(value, null, 2) ?? "无内容";
}

function modelText(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const text: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record: Record<string, unknown> = item;
    if (record.role !== "user" && record.role !== "assistant" && record.role !== "toolResult") continue;
    if (record.stopReason === "error") { text.push("模型请求失败，请检查凭据、模型权限或网络。"); continue; }
    if (record.role === "toolResult" && ["update_plan", "agent_analyze", "skill_list", "skill_read", "workspace_list", "workspace_read", "workspace_search", "workspace_manifest", "workspace_lockfile", "workspace_propose_edit", "workspace_propose_create", "workspace_propose_batch", "workspace_check", "workspace_test", "workspace_run_script", "workspace_run_script_profile"].includes(String(record.toolName)) && Array.isArray(record.content)) {
      const raw = record.content.filter(part => part?.type === "text").map(part => part.text).join("\n");
      if (record.toolName === "update_plan" && ["PLAN_STALE", "PLAN_UNAVAILABLE", "PLAN_FAILED", "INVALID_PARAMS"].includes(raw)) {
        text.push(raw === "PLAN_STALE" ? "计划已变化，旧更新未覆盖当前步骤。" : "计划未更新，请检查任务步骤或稍后重试。"); continue;
      }
      if (record.toolName === "workspace_propose_edit" && raw === "WORKSPACE_FILE_CHANGED") {
        text.push("文件已变化，修改提案未写入，请重新读取后再试。"); continue;
      }
      if (record.toolName === "workspace_manifest") {
        const errors: Record<string, string> = { WORKSPACE_MANIFEST_UNAVAILABLE: "无法读取当前授权目录中的 package.json，请确认文件存在且未变化。", WORKSPACE_MANIFEST_INVALID: "package.json 不是有效的 JSON 对象。", WORKSPACE_NOT_AUTHORIZED: "目录授权已失效，请重新授权后发送。" };
        if (errors[raw]) { text.push(errors[raw]); continue; }
      }
      if (record.toolName === "workspace_lockfile") {
        const errors: Record<string, string> = { WORKSPACE_LOCKFILE_UNAVAILABLE: "无法读取所选锁文件，请确认文件位于授权目录根目录且未变化。", WORKSPACE_FILE_TOO_LARGE: "锁文件超过 2 MiB，暂不能生成指纹。", WORKSPACE_NOT_AUTHORIZED: "目录授权已失效，请重新授权后发送。" };
        if (errors[raw]) { text.push(errors[raw]); continue; }
      }
      if (record.toolName === "workspace_run_script" || record.toolName === "workspace_run_script_profile") {
        const errors: Record<string, string> = { WORKSPACE_COMMAND_REJECTED: "用户已拒绝本次脚本执行，未运行任何代码。",
          WORKSPACE_COMMAND_NOT_ENABLED: "本条消息未启用项目脚本，请勾选并授权后重新发送。", WORKSPACE_COMMAND_BUSY: "已有其他脚本或文件修改等待处理，请先完成当前审批。",
          WORKSPACE_COMMAND_DECIDED: "本次脚本审批已处理，不能再次更改决定。", WORKSPACE_COMMAND_EXPIRED: "脚本审批已失效，请重新发起。",
          WORKSPACE_PROFILE_NOT_FOUND: "固定脚本配置已删除或不属于当前目录，未执行。" };
        if (errors[raw]) { text.push(errors[raw]); continue; }
      }
      if (record.toolName === "agent_analyze") {
        const errors: Record<string, string> = { ANALYSIS_LIMIT: "本条消息已使用分析助手，可由主助手继续处理。", ANALYSIS_BUSY: "分析助手正在处理其他任务，请稍后再试。", ANALYSIS_FAILED: "分析助手调用未完成。", ANALYSIS_UNAVAILABLE: "分析助手当前不可用。",
          ANALYSIS_INPUT_TOO_LARGE: "分析任务与文件内容超过 16 KiB，请缩小范围或提供相关片段。", WORKSPACE_NOT_AUTHORIZED: "文件分析需要重新授权目录并重新发送消息。",
          WORKSPACE_PATH_DENIED: "分析文件路径不可用，请选择授权目录中的非隐藏文件。", WORKSPACE_FILE_CHANGED: "文件在交付分析前已变化，请重新读取后再试。",
          WORKSPACE_FILE_UNSUPPORTED: "分析只支持受限的 UTF-8 文本文件。", WORKSPACE_FILE_TOO_LARGE: "分析文件过大，请提供相关片段。", WORKSPACE_CHANGED: "工作目录已变化，请重新授权并发送消息。", INVALID_PARAMS: "分析任务或文件选择无效。",
          WORKSPACE_TEST_NOT_ENABLED: "本条消息未授权助手测试，请勾选后重新发送。", WORKSPACE_COMMAND_NOT_ENABLED: "本条消息未授权助手脚本，请勾选后重新发送。", CHECK_UNAVAILABLE: "助手测试或脚本需要可用的 Windows 隔离环境。",
          SKILLS_NOT_ENABLED: "本条消息未启用项目技能，请勾选后重新发送。", SKILL_TOO_LARGE: "技能文档超过 16 KiB，请缩小范围后重新委派。", SKILL_READ_FAILED: "技能文档读取失败，请检查所选文档后重新委派。" };
        if (errors[raw]) { text.push(errors[raw]); continue; }
      }
      if (record.toolName === "skill_list" || record.toolName === "skill_read") {
        const errors: Record<string, string> = { SKILLS_NOT_ENABLED: "本条消息未启用项目技能，请启用后重新发送。", WORKSPACE_NOT_AUTHORIZED: "项目技能目录授权已失效，请重新授权并发送。", WORKSPACE_CHANGED: "工作目录已变化，请重新授权项目技能。",
          SKILL_TOO_LARGE: "技能说明超过 16 KiB，请缩小内容后重新载入。", WORKSPACE_FILE_TOO_LARGE: "技能说明超过 16 KiB，请缩小内容后重新载入。", WORKSPACE_FILE_CHANGED: "技能读取期间发生变化，请重新载入。",
          WORKSPACE_PATH_DENIED: "技能路径不可访问，不支持链接或范围外路径。", WORKSPACE_FILE_UNSUPPORTED: "技能说明须为 UTF-8 文本。", SKILL_READ_FAILED: "技能读取未完成，请检查所选文档是否存在。", INVALID_PARAMS: "技能名称或文档路径无效，仅支持 SKILL.md 和 references 下的非隐藏文本说明。" };
        if (errors[raw]) { text.push(errors[raw]); continue; }
      }
      try {
        const result: unknown = JSON.parse(raw);
        if (result && typeof result === "object") {
          const value = result as Record<string, unknown>;
          if (record.toolName === "skill_list" && Array.isArray(value.items)) {
            text.push((value.items.flatMap(item => item && typeof item.name === "string" ? [item.name] : []).join("\n") || "未发现可用的项目技能。") + (value.truncated ? "\n（技能目录扫描不完整，可指定已知名称载入）" : "")); continue;
          }
          if (record.toolName === "skill_read" && typeof value.path === "string" && typeof value.text === "string" && typeof value.sha256 === "string") {
            text.push(value.path + " · " + value.sha256 + "\n\n" + value.text); continue;
          }
          if ((record.toolName === "workspace_run_script" || record.toolName === "workspace_run_script_profile") && typeof value.exitCode === "number") {
            const entry = typeof value.entry === "string" ? value.entry : "";
            const profile = value.profile && typeof value.profile === "object" && typeof (value.profile as Record<string, unknown>).name === "string" ? (value.profile as Record<string, unknown>).name as string : null;
            const scriptArgs = Array.isArray(value.args) ? value.args.filter((arg): arg is string => typeof arg === "string") : [];
            text.push((profile ? `固定脚本配置「${profile}」已退出（退出码 ${value.exitCode}）。` : `隔离脚本已退出（退出码 ${value.exitCode}）。`) +
              (entry ? "\n入口：" + entry + (scriptArgs.length ? "\n参数：" + JSON.stringify(scriptArgs) : "") : "") +
              (typeof value.diagnostic === "string" && value.diagnostic ? "\n" + value.diagnostic : "") + (value.truncated ? "\n（输出已截断）" : "") +
              (Array.isArray(value.files) ? "\n文件快照：\n" + value.files.flatMap(file => file && typeof file.path === "string" && typeof file.sha256 === "string" ? [file.path + " · " + file.sha256] : []).join("\n") : "")); continue;
          }
          if (record.toolName === "workspace_test" && typeof value.exitCode === "number") {
            text.push(`隔离测试进程已退出（退出码 ${value.exitCode}）。` +
              (typeof value.diagnostic === "string" && value.diagnostic ? "\n" + value.diagnostic : "") + (value.truncated ? "\n（输出已截断）" : "") +
              (Array.isArray(value.files) ? "\n文件快照：\n" + value.files.flatMap(file => file && typeof file.path === "string" && typeof file.sha256 === "string" ? [file.path + " · " + file.sha256] : []).join("\n") : "")); continue;
          }
          if (record.toolName === "update_plan" && Array.isArray(value.steps)) { text.push("任务计划已更新。"); continue; }
          if (record.toolName === "agent_analyze" && typeof value.answer === "string") {
            const usage = value.usage && typeof value.usage === "object" ? value.usage as Record<string, unknown> : null;
            const execution = value.execution && typeof value.execution === "object" ? value.execution as Record<string, unknown> : null;
            const computation = execution ?? (value.computation && typeof value.computation === "object" ? value.computation as Record<string, unknown> : null);
            const testing = value.testing && typeof value.testing === "object" ? value.testing as Record<string, unknown> : null;
            const scripting = value.scripting && typeof value.scripting === "object" ? value.scripting as Record<string, unknown> : null;
            const skills = value.skills && typeof value.skills === "object" ? value.skills as Record<string, unknown> : null;
            const proposal = value.proposal && typeof value.proposal === "object" ? value.proposal as Record<string, unknown> : null;
            const proposalTest = value.proposalTest && typeof value.proposalTest === "object" ? value.proposalTest as Record<string, unknown> : null;
            const testedVersion = proposalTest?.candidate && typeof proposalTest.candidate === "object" ? proposalTest.candidate as Record<string, unknown> : null;
            const tested = proposal && testedVersion?.path === proposal.path && typeof testedVersion?.sha256 === "string" &&
              (typeof proposal.content === "string" ? testedVersion?.created === true : testedVersion?.baseSha256 === proposal.baseSha256) &&
              typeof proposalTest?.passed === "boolean" && typeof proposalTest.exitCode === "number" && Number.isInteger(proposalTest.exitCode) && proposalTest.exitCode >= 0;
            const proposalCreate = proposal && typeof proposal.path === "string" && typeof proposal.content === "string" && typeof proposal.oldText !== "string" && !Array.isArray(proposal.edits) ? proposal.content : null;
            const proposalEdits = proposal && Array.isArray(proposal.edits)
              ? proposal.edits.flatMap(item => item && typeof item === "object" && typeof (item as Record<string, unknown>).oldText === "string" && typeof (item as Record<string, unknown>).newText === "string"
                ? [{ oldText: (item as Record<string, unknown>).oldText as string, newText: (item as Record<string, unknown>).newText as string }] : [])
              : proposal && typeof proposal.oldText === "string" && typeof proposal.newText === "string"
                ? [{ oldText: proposal.oldText, newText: proposal.newText }] : null;
            const turnLimit = typeof value.turnLimit === "number" && Number.isInteger(value.turnLimit) && value.turnLimit >= 1 && value.turnLimit <= 8 ? value.turnLimit : 3;
            const results = computation && Array.isArray(computation.results) ? computation.results.flatMap(result => {
              if (!result || typeof result.tool !== "string" || typeof result.text !== "string") return [];
              const candidate = result.candidate && typeof result.candidate.path === "string" && typeof result.candidate.sha256 === "string" ? result.candidate : null;
              const label = result.tool === "snapshot_test" ? candidate ? "候选测试" : "快照测试" : result.tool === "snapshot_run_script" ? "快照脚本" : result.tool === "snapshot_propose_edit" ? "生成修改建议" : result.tool === "snapshot_propose_create" ? "生成新建建议" : result.tool;
              const detail = result.tool === "snapshot_run_script" && result.text === "WORKSPACE_COMMAND_NOT_ENABLED" ? "本条消息未授权助手脚本，请勾选后重新发送。" :
                result.tool === "snapshot_run_script" && result.text === "WORKSPACE_COMMAND_REJECTED" ? "用户已拒绝本次助手脚本执行，未运行任何代码。" : result.text;
              return [`${label} · ${result.isError ? "执行失败" : "已返回"}${typeof result.exitCode === "number" ? `（退出码 ${result.exitCode}）` : ""}` +
                (candidate ? `\n候选版本：${candidate.path} · ${candidate.sha256}` : "") + `\n${detail}${result.truncated ? execution ? "\n（执行输出已截断）" : "\n（计算输出已截断）" : ""}`];
            }) : [];
            text.push((value.status === "completed" ? value.answer || "分析助手未返回文本。" : "分析助手未完成。") + (value.truncated ? "\n（分析结果已截断）" : "") +
              (computation ? (execution ? "\n助手执行记录：\n" : "\n助手计算记录：\n") + (results.join("\n\n") || (execution ? "未返回执行结果。" : "未返回计算结果。")) + (computation.truncated ? execution ? "\n（仅展示部分执行记录）" : "\n（仅展示部分计算记录）" : "") : "") +
              ((value.failureReason ?? computation?.failureReason) === "turn_limit" ? `\n助手已达到 ${turnLimit} 轮模型请求上限，未自动继续。` : "") +
              (proposal && proposalCreate !== null ?
                `\n助手新建建议：\n${proposal.path as string}\n内容：\n${proposalCreate}` +
                  (tested ? `\n当前建议候选测试：${proposalTest!.passed && proposalTest!.exitCode === 0 ? "通过" : "未通过"}（退出码 ${proposalTest!.exitCode}）\n候选版本：${testedVersion!.sha256}` : "\n当前建议候选测试：未记录") :
                proposal && typeof proposal.path === "string" && typeof proposal.baseSha256 === "string" && proposalEdits && proposalEdits.length && (Array.isArray(proposal.edits) || typeof proposal.oldText === "string") ?
                `\n助手修改建议：\n${proposal.path} · ${proposal.baseSha256}` +
                (Array.isArray(proposal.edits)
                  ? `\n共 ${proposalEdits.length} 处替换：\n` + proposalEdits.map((edit, index) => `第 ${index + 1} 处替换前：\n${edit.oldText}\n第 ${index + 1} 处替换后：\n${edit.newText}`).join("\n")
                  : `\n替换前：\n${proposalEdits[0]!.oldText}\n替换后：\n${proposalEdits[0]!.newText}`) +
                  (tested ? `\n当前建议候选测试：${proposalTest!.passed && proposalTest!.exitCode === 0 ? "通过" : "未通过"}（退出码 ${proposalTest!.exitCode}）\n候选版本：${testedVersion!.sha256}` : "\n当前建议候选测试：未记录") : "") +
              (typeof usage?.inputTokens === "number" && typeof usage.outputTokens === "number" ? `\n输入 ${usage.inputTokens} · 输出 ${usage.outputTokens} token` : "") +
              (typeof usage?.costUsd === "number" && usage.costUsd > 0 ? ` · 参考费用 $${usage.costUsd.toFixed(6)}` : "") +
              (Array.isArray(value.files) ? "\n文件快照：\n" + value.files.flatMap(file => file && typeof file.path === "string" && typeof file.sha256 === "string" ? [file.path + " · " + file.sha256] : []).join("\n") : "") +
              (testing && Array.isArray(testing.files) ? "\n测试快照（捕获版本）：\n" + testing.files.flatMap(file => file && typeof file.path === "string" && typeof file.sha256 === "string" ? [file.path + " · " + file.sha256] : []).join("\n") : "") +
              (scripting && typeof scripting.entry === "string" && Array.isArray(scripting.files) ? "\n脚本快照（捕获版本）：\n入口：" + scripting.entry +
                (Array.isArray(scripting.args) && scripting.args.length ? "\n参数：" + JSON.stringify(scripting.args.flatMap(arg => typeof arg === "string" ? [arg] : [])) : "") +
                "\n" + scripting.files.flatMap(file => file && typeof file.path === "string" && typeof file.sha256 === "string" ? [file.path + " · " + file.sha256] : []).join("\n") : "") +
              (skills && Array.isArray(skills.documents) ? "\n技能快照（捕获版本）：\n" + skills.documents.flatMap(file => file && typeof file.name === "string" && typeof file.path === "string" && typeof file.sha256 === "string" ? [`.agents/skills/${file.name}/${file.path} · ${file.sha256}`] : []).join("\n") : "")); continue;
          }
          if (record.toolName === "workspace_manifest" && value.manifest && typeof value.manifest === "object") {
            const scripts = Array.isArray(value.scripts) ? value.scripts.filter((item): item is string => typeof item === "string") : [];
            const counts = value.dependencyCounts && typeof value.dependencyCounts === "object" ? value.dependencyCounts as Record<string, unknown> : {};
            const manifest = value.manifest as Record<string, unknown>;
            text.push(`项目清单：${typeof value.name === "string" ? value.name : "未命名"}${typeof value.version === "string" ? "@" + value.version : ""}` +
              (typeof value.packageManager === "string" ? `\n包管理器：${value.packageManager}` : "") +
              (typeof value.type === "string" ? `\n模块格式：${value.type}` : "") + (typeof value.nodeEngine === "string" ? `\nNode 要求：${value.nodeEngine}` : "") +
              (Array.isArray(value.lockfiles) && value.lockfiles.length ? `\n锁文件：${value.lockfiles.filter((item): item is string => typeof item === "string").join("、")}` : "") +
              `\n脚本：${scripts.length ? scripts.join("、") : "无"}（共 ${typeof value.scriptCount === "number" ? value.scriptCount : scripts.length} 个）` +
              `\n依赖：dependencies ${counts.dependencies ?? 0} · devDependencies ${counts.devDependencies ?? 0} · peerDependencies ${counts.peerDependencies ?? 0} · optionalDependencies ${counts.optionalDependencies ?? 0}` +
              (typeof manifest.sha256 === "string" ? `\npackage.json · ${manifest.sha256}` : "")); continue;
          }
          if (record.toolName === "workspace_lockfile" && typeof value.path === "string" && typeof value.sha256 === "string") {
            text.push(`锁文件指纹：${value.path}${typeof value.format === "string" ? `（${value.format}）` : ""}` +
              (typeof value.bytes === "number" ? `\n大小：${value.bytes} B` : "") + (typeof value.lines === "number" ? ` · ${value.lines} 行` : "") +
              `\nSHA-256：${value.sha256}`); continue;
          }
          if (record.toolName === "workspace_search" && Array.isArray(value.matches)) {
            const matches = value.matches.flatMap(match => match && typeof match.path === "string" && Number.isInteger(match.line) && match.line > 0 && typeof match.text === "string"
              ? [match.path + ":" + match.line + ": " + match.text + (match.truncated ? " …" : "")] : []);
            text.push((matches.join("\n") || "本次扫描未找到匹配文本。") + (value.truncated ? "\n（搜索范围或结果已达上限，请缩小范围）" : "") +
              (typeof value.skippedEntries === "number" && value.skippedEntries > 0 ? "\n（部分文件或目录未能读取）" : "")); continue;
          }
          if (record.toolName === "workspace_check" && typeof value.path === "string" && typeof value.valid === "boolean") {
            text.push(value.path + (value.language === "typescript" ? value.valid ? "：TypeScript 解析通过，未检查类型。" : "：TypeScript 解析未通过。" : value.valid ? "：语法检查通过。" : "：发现语法错误。") +
              (typeof value.diagnostic === "string" && value.diagnostic ? "\n" + value.diagnostic : "") + (value.truncated ? "\n（诊断内容已截断）" : "")); continue;
          }
          if (record.toolName === "workspace_propose_batch" && Array.isArray(value.files) && (value.status === "applied" || value.status === "rejected")) {
            const paths = value.files.flatMap(item => item && typeof item.path === "string" ? [item.path] : []);
            text.push(`联动提案（${paths.length} 个文件）` + (value.status === "applied" ? "：已批准并写入。" :
              typeof value.feedback === "string" && value.feedback ? "：已退回修改，文件未修改。\n修改意见：\n" + value.feedback : "：已拒绝，文件未修改。") + (paths.length ? "\n" + paths.join("\n") : "")); continue;
          }
          if ((record.toolName === "workspace_propose_edit" || record.toolName === "workspace_propose_create") && typeof value.path === "string" && (value.status === "applied" || value.status === "rejected")) {
            text.push(value.path + (value.status === "applied" ? value.operation === "create" ? "：已批准并新建。" :
              typeof value.editCount === "number" && value.editCount > 1 ? `：已批准并写入（${value.editCount} 处修改）。` : "：已批准并写入。" :
              typeof value.feedback === "string" && value.feedback ? "：已退回修改，文件未修改。\n修改意见：\n" + value.feedback : "：已拒绝，文件未修改。")); continue;
          }
          if (typeof value.text === "string") { text.push(value.text + (value.nextOffset !== null ? "\n（部分内容）" : "")); continue; }
          if (Array.isArray(value.items)) { text.push(value.items.map(item => typeof item?.name === "string" ? item.name + (item.kind === "directory" ? "/" : "") : "").join("\n") +
            (value.nextOffset !== null || value.truncated ? "\n（部分目录）" : "")); continue; }
        }
      } catch { /* Native errors remain plain text. */ }
    }
    if (typeof record.content === "string") text.push(record.content);
    else if (Array.isArray(record.content)) for (const part of record.content) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") text.push(part.text);
    }
  }
  return text.length ? text.join("\n") : null;
}

function modelThinking(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const thinking: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || item.role !== "assistant" || item.stopReason === "error" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part?.type === "thinking" && !part.redacted && typeof part.thinking === "string") thinking.push(part.thinking);
    }
  }
  return thinking.join("\n");
}

function toolCalls(value: unknown): { code: string; language: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(message => message?.role === "assistant" && Array.isArray(message.content)
    ? message.content.flatMap((part: unknown) => {
      if (!part || typeof part !== "object" || !("type" in part) || part.type !== "toolCall" ||
        !("name" in part) || !["codemode", "python", "update_plan", "agent_analyze", "skill_list", "skill_read", "workspace_list", "workspace_read", "workspace_search", "workspace_manifest", "workspace_lockfile", "workspace_propose_edit", "workspace_propose_create", "workspace_propose_batch", "workspace_check", "workspace_test", "workspace_run_script", "workspace_run_script_profile"].includes(String(part.name)) || !("arguments" in part)) return [];
      const args = part.arguments;
      if (part.name === "skill_list") return [{ code: ".agents/skills", language: "发现项目技能" }];
      if (part.name === "skill_read") {
        if (!args || typeof args !== "object" || !("name" in args) || typeof args.name !== "string") return [];
        const reference = "path" in args && typeof args.path === "string" && args.path !== "SKILL.md" ? args.path : null;
        return [{ code: args.name + (reference ? "/" + reference : ""), language: reference ? "载入技能参考" : "载入项目技能" }];
      }
      if (part.name === "workspace_run_script_profile") return [{ code: "使用本条消息选定的固定脚本配置", language: "固定脚本" }];
      if (part.name === "workspace_run_script") {
        if (!args || typeof args !== "object" || !("entry" in args) || typeof args.entry !== "string") return [];
        const scriptArgs = "args" in args && Array.isArray(args.args) ? args.args.filter((arg: unknown): arg is string => typeof arg === "string") : [];
        return [{ code: args.entry + (scriptArgs.length ? "\n" + JSON.stringify(scriptArgs) : ""), language: "隔离脚本" }];
      }
      if (part.name === "workspace_test") {
        return args && typeof args === "object" && "tests" in args && Array.isArray(args.tests) ? [{ code: args.tests.filter(path => typeof path === "string").join("\n"), language: "隔离项目测试" }] : [];
      }
      if (part.name === "update_plan") {
        if (!args || typeof args !== "object" || !("steps" in args) || !Array.isArray(args.steps)) return [];
        const labels: Record<string, string> = { pending: "待处理", active: "进行中", completed: "已完成" };
        const lines = args.steps.flatMap((step: unknown) => step && typeof step === "object" && "text" in step && typeof step.text === "string" && "status" in step && typeof step.status === "string" && labels[step.status]
          ? [`${labels[step.status]} · ${step.text}`] : []);
        return [{ code: lines.join("\n"), language: "更新计划" }];
      }
      if (part.name === "agent_analyze") {
        const files = args && typeof args === "object" && "files" in args && Array.isArray(args.files) ? args.files : null;
        const testing = args && typeof args === "object" && "test" in args && args.test && typeof args.test === "object" ? args.test : null;
        const script = args && typeof args === "object" && "script" in args && args.script && typeof args.script === "object" ? args.script : null;
        const scriptFiles = script && "files" in script && Array.isArray(script.files) ? script.files : [];
        const skill = args && typeof args === "object" && "skill" in args && args.skill && typeof args.skill === "object" ? args.skill : null;
        const documents = skill && "documents" in skill && Array.isArray(skill.documents) ? skill.documents : [];
        const references = documents.flatMap((document: unknown) => document && typeof document === "object" && "name" in document && typeof document.name === "string"
          ? [".agents/skills/" + document.name + "/" + ("path" in document && typeof document.path === "string" ? document.path : "SKILL.md")] : []);
        const scopes = [...(files && files.length ? ["文件"] : []), ...(testing ? ["测试"] : []), ...(script ? ["脚本"] : []), ...(references.length ? ["技能"] : [])];
        const language = scopes.length === 0 || (scopes.length === 1 && scopes[0] === "文件") ? "委派分析"
          : "委派" + (scopes.length === 1 ? scopes[0] : scopes.length === 2 ? scopes[0] + "与" + scopes[1] : scopes.slice(0, -1).join("、") + "与" + scopes[scopes.length - 1]);
        const scriptArgs = script && "args" in script && Array.isArray(script.args) ? script.args.filter((arg: unknown) => typeof arg === "string") : [];
        return args && typeof args === "object" && "task" in args && typeof args.task === "string" ? [{ code: args.task +
          (files && files.length ? "\n\n文件快照：\n" + files.filter((path: unknown) => typeof path === "string").join("\n") : "") +
          (testing && "files" in testing && Array.isArray(testing.files) ? "\n\n测试快照：\n" + testing.files.filter((path: unknown) => typeof path === "string").join("\n") : "") +
          (script && "entry" in script && typeof script.entry === "string" ? "\n\n脚本快照：\n入口：" + script.entry + (scriptArgs.length ? "\n参数：" + JSON.stringify(scriptArgs) : "") +
            (scriptFiles.length ? "\n" + scriptFiles.filter((path: unknown) => typeof path === "string").join("\n") : "") : "") +
          (references.length ? "\n\n技能快照：\n" + references.join("\n") : ""), language }] : [];
      }
      if (part.name === "workspace_manifest") return [{ code: "package.json", language: "项目清单" }];
      if (part.name === "workspace_lockfile") {
        return args && typeof args === "object" && "path" in args && typeof args.path === "string" ? [{ code: args.path, language: "锁文件指纹" }] : [];
      }
      if (part.name === "workspace_search") {
        return args && typeof args === "object" && "query" in args && typeof args.query === "string" && (!("path" in args) || typeof args.path === "string")
          ? [{ code: (("path" in args && args.path) || "/") + "\n" + args.query, language: "搜索文本" }] : [];
      }
      if (part.name === "workspace_propose_batch") {
        const files = args && typeof args === "object" && "files" in args && Array.isArray(args.files) ? args.files : [];
        return [{ code: files.flatMap((file: unknown) => file && typeof file === "object" && "path" in file && typeof file.path === "string" ? [file.path] : []).join("\n"), language: "联动提案" }];
      }
      if (part.name === "workspace_list" || part.name === "workspace_read" || part.name === "workspace_propose_edit" || part.name === "workspace_propose_create" || part.name === "workspace_check") {
        return args && typeof args === "object" && "path" in args && typeof args.path === "string"
          ? [{ code: args.path || "/", language: part.name === "workspace_check" ? "语法检查" : part.name === "workspace_propose_create" ? "新建提案" : part.name === "workspace_propose_edit" ? "修改提案" : part.name === "workspace_read" ? "读取文件" : "浏览目录" }] : [];
      }
      return args && typeof args === "object" && "code" in args && typeof args.code === "string"
        ? [{ code: args.code, language: part.name === "python" ? "Python" : "JavaScript" }] : [];
    }) : []);
}

export default function ConversationTranscript({
  conversationId,
  revision = 0,
  onForked,
  forkDisabled = false,
}: Props) {
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [nextCursor, setNextCursor] =
    useState<TranscriptCursor | null>(null);

  const [outlineQuery, setOutlineQuery] = useState("");
  const outline = useRef<HTMLDetailsElement>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const generation = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const olderAnchor = useRef<{ height: number; top: number } | null>(null);
  const showLatest = useRef(true);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    function align() {
      if (!element || element.clientHeight === 0) return;
      if (olderAnchor.current) {
        element.scrollTop = olderAnchor.current.top + element.scrollHeight - olderAnchor.current.height;
        olderAnchor.current = null;
      } else if (showLatest.current) {
        element.scrollTop = element.scrollHeight;
        showLatest.current = false;
      }
    }
    align();
    // 会话页隐藏时不计算滚动位置，重新可见后再定位。
    const observer = new ResizeObserver(align);
    observer.observe(element);
    return () => observer.disconnect();
  }, [entries, loading]);
  const mounted = useRef(true);
  const pendingFork = useRef<{ requestId: string; entryId: number } | null>(null);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState("");
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function fork(entryId: number) {
    if (forking || forkDisabled || !onForked) return;
    pendingFork.current ??= { requestId: crypto.randomUUID(), entryId };
    setForking(true);
    setForkError("");
    try {
      const result = await invoke<{ conversation: { id: number; title: string; createdAt: number } }>("conversation_fork", {
        input: { conversationId, ...pendingFork.current },
      });
      if (!mounted.current) return;
      pendingFork.current = null;
      onForked(result.conversation);
    } catch {
      if (mounted.current) setForkError("创建分支结果未确认，请重试同一请求。");
    } finally {
      if (mounted.current) setForking(false);
    }
  }

  // 会话变化或手动刷新时，重新加载第一页。
  useEffect(() => {
    let cancelled = false;
    generation.current += 1;
    olderAnchor.current = null;
    showLatest.current = true;

    setLoading(true);
    setLoadingMore(false);
    setEntries([]);
    setNextCursor(null);
    setError("");

    void invoke<TranscriptPage>("conversation_entries", {
      conversationId,
      limit: PAGE_SIZE,
    })
      .then((page) => {
        if (cancelled) return;

        setEntries(page.items);
        setNextCursor(page.nextCursor);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(`读取历史失败：${String(cause)}`);
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [conversationId, refreshKey, revision]);

  async function loadMore() {
    if (
      nextCursor === null ||
      loading ||
      loadingMore
    ) {
      return;
    }

    setLoadingMore(true);
    const currentGeneration = generation.current;
    setError("");

    try {
      const page = await invoke<TranscriptPage>(
        "conversation_entries",
        {
          conversationId,
          limit: PAGE_SIZE,
          cursor: nextCursor,
        },
      );

      if (currentGeneration !== generation.current) return;
      if (list.current) olderAnchor.current = { height: list.current.scrollHeight, top: list.current.scrollTop };
      setEntries((previous) => {
        const known = new Set(previous.map((entry) => entry.id));
        return [...previous, ...page.items.filter((entry) => !known.has(entry.id))];
      });

      setNextCursor(page.nextCursor);
    } catch (cause) {
      if (currentGeneration !== generation.current) return;
      setError(`加载更早记录失败：${String(cause)}`);
    } finally {
      if (currentGeneration === generation.current) setLoadingMore(false);
    }
  }

  const questions = [...entries].sort((a, b) => a.id - b.id)
    .filter(entry => entry.kind === "studio.chat-input" || entry.kind === "pi.user")
    .map((entry, index) => ({ id: entry.id, number: index + 1, text: inputFiles(entry)?.text ?? modelText(entry.model) ?? formatContent(entry.data) }));
  function jumpTo(id: number) {
    const element = list.current?.querySelector<HTMLElement>('[data-entry-id="' + id + '"]');
    if (!element || !list.current) return;
    list.current.scrollTo({ top: list.current.scrollTop + element.getBoundingClientRect().top - list.current.getBoundingClientRect().top, behavior: "instant" });
    element.focus({ preventScroll: true });
    if (outline.current) outline.current.open = false;
  }
  useEffect(() => {
    function jump(event: KeyboardEvent) {
      if (!event.altKey || event.ctrlKey || event.metaKey || !["ArrowUp", "ArrowDown"].includes(event.key) || !list.current?.clientHeight) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], dialog[open]')) return;
      const top = list.current.getBoundingClientRect().top;
      const targets = questions.map(question => ({ id: question.id,
        top: list.current?.querySelector('[data-entry-id="' + question.id + '"]')?.getBoundingClientRect().top ?? top }));
      const earlier = targets.filter(item => item.top < top - 4);
      const target = event.key === "ArrowUp" ? earlier[earlier.length - 1] : targets.find(item => item.top > top + 4);
      if (target) { event.preventDefault(); jumpTo(target.id); }
    }
    window.addEventListener("keydown", jump);
    return () => window.removeEventListener("keydown", jump);
  });

  return (
    <div className="transcript-panel">
      <div className="transcript-heading">
        <strong className="sr-only">对话消息</strong>
        <details className="conversation-outline" ref={outline} onKeyDown={event => { if (event.key === "Escape") event.currentTarget.open = false; }}>
          <summary><StudioIcon name="outline" /><span>大纲</span></summary>
          <div className="outline-content" aria-label="已加载对话大纲">
            <input type="search" aria-label="搜索对话大纲" placeholder="搜索问题..." value={outlineQuery} onChange={event => setOutlineQuery(event.target.value)} />
            <div className="outline-results">
              {questions.filter(question => question.text.toLowerCase().includes(outlineQuery.toLowerCase().trim())).map(question =>
                <button type="button" key={question.id} title={question.text} data-question-id={question.id} onClick={() => jumpTo(question.id)}>
                  <span aria-hidden="true">{question.number}</span><span>{question.text}</span>
                </button>)}
              {!questions.length && <p className="muted">暂无已加载的问题。</p>}
            </div>
            {nextCursor !== null && <button type="button" disabled={loading || loadingMore} onClick={() => void loadMore()}>{loadingMore ? "加载中..." : "加载更早问题"}</button>}
          </div>
        </details>

        <button
          type="button"
          disabled={loading || loadingMore}
          onClick={() =>
            setRefreshKey((value) => value + 1)
          }
        >
          刷新历史
        </button>
        <button type="button" onClick={() => { const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches; list.current?.scrollTo({ top: list.current.scrollHeight, behavior: !reduced && document.documentElement.dataset.motion !== "off" && document.documentElement.dataset.scroll === "smooth" ? "smooth" : "instant" }); }}>回到最新</button>
      </div>



      {forkError && <div className="error" role="alert">{forkError}
        <button type="button" disabled={forking || forkDisabled} onClick={() => { if (pendingFork.current) void fork(pendingFork.current.entryId); }}>重试创建分支</button>
      </div>}

      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}

      {nextCursor !== null && !loading && (
        <button
          type="button"
          className="conversation-more"
          disabled={loadingMore}
          onClick={() => void loadMore()}
        >
          {loadingMore
            ? "加载中..."
            : "加载更早记录"}
        </button>
      )}

      {loading ? (
        <p className="muted">正在读取历史记录...</p>
      ) : entries.length === 0 ? (
        <div className="conversation-placeholder">
          <span className="conversation-greeting">有什么我可以帮你的？</span>
        </div>
      ) : (
        <div className="transcript-list" ref={list} role="region" aria-label="对话消息" tabIndex={0}>
          {[...entries].filter(entry => entry.kind !== "studio.context-compact-request").sort((a, b) => a.id - b.id).map((entry) => (
            <article
              className={`transcript-entry ${entry.kind === "studio.chat-input" || entry.kind === "pi.user" ? "message-user" : entry.kind === "pi.assistant" ? "message-assistant" : "message-boundary"}`}
              key={entry.id}
              data-entry-id={entry.id}
              tabIndex={-1}
            >
              <div className="transcript-entry-header">
                <strong>{entry.kind === "studio.chat-input" || entry.kind === "pi.user" ? "你" : entry.kind === "pi.assistant" ? "助手" : entry.kind === "pi.compaction" ? "上下文摘要" : entry.kind === "pi.reset" ? "新上下文" : entry.kind === "pi.tool-result" && Array.isArray(entry.model) && entry.model.some(message => message?.toolName === "update_plan") ? "计划记录" : entry.kind === "pi.tool-result" && Array.isArray(entry.model) && entry.model.some(message => message?.toolName === "agent_analyze") ? "分析结果" : entry.kind === "pi.tool-result" && Array.isArray(entry.model) && entry.model.some(message => message?.toolName === "skill_list" || message?.toolName === "skill_read") ? "技能结果" : entry.kind === "pi.tool-result" ?
                  Array.isArray(entry.model) && entry.model.some(message => typeof message?.toolName === "string" && message.toolName.startsWith("workspace_")) ? "文件结果" : "计算结果" : entry.kind}</strong>

              </div>

              {entry.kind === "pi.assistant" && <ThinkingBlock text={modelThinking(entry.model)} />}
              {toolCalls(entry.model).map((script, index) => <details className="chat-notes" key={index}>
                <summary>{script.language}</summary><pre className="transcript-content">{script.code}</pre>
              </details>)}
              {entry.kind === "pi.reset" ? <p className="muted">此前消息保留在历史中，后续模型请求从这里开始。</p> : modelText(entry.model) !== null && ["studio.chat-input", "pi.user", "pi.assistant"].includes(entry.kind) ?
                <ChatMessage text={inputFiles(entry)?.text ?? modelText(entry.model) ?? ""} markdown={entry.kind === "pi.assistant"} /> :
                 entry.kind === "pi.assistant" && (modelThinking(entry.model) || toolCalls(entry.model).length) ? null : <pre className="transcript-content">{modelText(entry.model) ?? formatContent(entry.data)}</pre>}

              {inputFiles(entry) && <details className="chat-notes chat-file-manifest"><summary>引用文件 · {inputFiles(entry)!.files.length}</summary>
                {inputFiles(entry)!.files.map(file => <div key={file.path}><span>{file.path}</span><code>{file.sha256}</code></div>)}
              </details>}

              {entry.kind === "pi.assistant" && <ResponseMetrics messages={entry.model} />}

              {onForked && entry.kind === "pi.assistant" && Array.isArray(entry.model) && entry.model.some((message: unknown) => {
                if (!message || typeof message !== "object") return false;
                const value = message as Record<string, unknown>;
                return value.role === "assistant" && (value.stopReason === "stop" || value.stopReason === "length");
              }) && <button type="button" disabled={forkDisabled || forking || pendingFork.current !== null}
                title="继承截至这条回复的上下文，原会话保留" onClick={() => void fork(entry.id)}>
                从此处新建分支会话
              </button>}

              {entry.model !== null &&
                entry.model !== undefined && (
                  <details className="transcript-model">
                    <summary>查看模型内容</summary>
                    <span>Entry #{entry.id}</span>
                    <pre>
                      {formatContent(entry.model)}
                    </pre>
                  </details>
                )}
            </article>
          ))}
        </div>
      )}


    </div>
  );
}
