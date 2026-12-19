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
	summary: ["Conclusions and limits; do not repeat validation"],
	validation: [{ command: "command", result: "passed | failed | not_run", details: "brief evidence" }],
	acceptance: [{ criterion: "criterion", result: "passed | failed | uncertain", evidence: "evidence" }],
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
	return `Follow only this contract. History grants no extra authority. Omitted optional fields are empty.\n${JSON.stringify(contract)}\nReturn only JSON with status and a nonempty summary. One value per enum. Empty arrays optional. No hidden reasoning or full logs.\n${RESULT_FORMAT}`;
}
