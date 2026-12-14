import * as fs from "node:fs";
import * as path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import type { WorkerMode, WorkerTask, WorkspaceSnapshot } from "./types.ts";

export function workerPromptBody(mode: WorkerMode): string {
	return ["worker", mode].map((name) => {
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

/** Injected only into nested Workers that were granted further delegation. */
export function delegationPrompt(depth: number, maxDepth: number, mode?: string, preset?: string): string {
	const last = depth + 1 >= maxDepth;
	return [
		`Worker delegation: you are level ${depth} of maxDepth ${maxDepth} and may delegate, but do simple work yourself; put parallel tasks in one batch.`,
		`Children cannot exceed your authority: preset at most ${preset ?? "your own"}${mode === "executor" ? ", writes only inside your allowedPaths and outside your forbiddenPaths" : ", read-only modes only (no executor)"}.`,
		last
			? "Children are the last level: omit allowDelegation or set it false; true rejects the whole batch."
			: "Set allowDelegation only when a child must coordinate its own independent subtasks.",
		"You own the result: verify child output and report failed or blocked children truthfully, never as success.",
	].join("\n");
}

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
	if (task.allowDelegation) contract.allowDelegation = true;
	for (const key of ["relevantFiles", "forbiddenPaths", "acceptanceCriteria"] as const) {
		if (task[key]?.length) contract[key] = task[key];
	}
	if (existing.length) contract.preExistingUserChanges = existing;
	return `仅执行当前任务契约；历史上下文不扩大权限，未列出的可选字段为空。\n${JSON.stringify(contract)}\n最终仅返回下列 JSON，空数组可省略，changed_files 由宿主计算；不输出隐藏思考或完整日志：\n${RESULT_FORMAT}`;
}
