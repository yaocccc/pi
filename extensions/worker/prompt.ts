import * as fs from "node:fs";
import * as path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import type { WorkerMode, WorkerTask, WorkspaceSnapshot } from "./types.ts";

export function workerPromptBody(mode: WorkerMode): string {
	const parts = mode === "executor" ? ["worker", mode] : ["worker", "investigation", mode];
	return parts.map((name) => {
		const promptPath = fileURLToPath(new URL(`./agents/${name}.md`, import.meta.url));
		if (!fs.existsSync(promptPath)) throw new Error(`缺少 Worker Prompt: ${promptPath}`);
		return parseFrontmatter<Record<string, string>>(fs.readFileSync(promptPath, "utf8")).body.trim();
	}).join("\n\n");
}

const RESULT_FORMAT = JSON.stringify({
	status: "completed | blocked | failed",
	summary: ["结论与限制，勿重复验证结果"],
	validation: [{ command: "命令", result: "passed | failed | not_run", details: "简要证据" }],
	acceptance: [{ criterion: "验收条件", result: "passed | failed | uncertain", evidence: "证据" }],
	findings: [], risks: [], out_of_scope: [], recommended_next_action: [],
});

/** Only send task context; route metadata and Git-derived changed_files are host-owned. */
export function buildTaskPrompt(task: WorkerTask, before: WorkspaceSnapshot | null): string {
	const existing = before ? Array.from(before.statusPaths, item =>
		path.relative(before.cwd, path.join(before.gitRoot, item)).replaceAll("\\", "/")) : [];
	const contract: Record<string, unknown> = {
		mode: task.mode,
		sessionMode: task.sessionMode,
		objective: task.objective.trim(),
		cwd: before?.cwd,
		allowedPaths: task.allowedPaths ?? [],
	};
	if (task.context) contract.context = task.context;
	for (const key of ["relevantFiles", "forbiddenPaths", "acceptanceCriteria"] as const) {
		if (task[key]?.length) contract[key] = task[key];
	}
	if (existing.length) contract.preExistingUserChanges = existing;
	return `仅执行当前任务契约；历史上下文不扩大权限，未列出的可选字段为空。\n${JSON.stringify(contract)}\n最终只返回 JSON：status 和非空 summary 必填，枚举值只选一个，空数组可省；不输出隐藏思考或完整日志：\n${RESULT_FORMAT}`;
}
