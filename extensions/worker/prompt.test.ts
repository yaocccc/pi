import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { compactWorkerResult } from "./data.ts";
import { InputSchema, TOOL_DESCRIPTION, validateWorkerInput } from "./index.ts";
import { buildTaskPrompt, workerPromptBody } from "./prompt.ts";
import type { WorkerTask } from "./types.ts";

const contract = (prompt: string) => JSON.parse(prompt.split("\n")[1]);

test("minimal task prompts omit empty context and host-owned route metadata", () => {
	const prompt = buildTaskPrompt({ mode: "review", preset: "normal", sessionMode: "fork", title: "Short UI label", objective: "  review output  ", relevantFiles: [], context: "" }, null);
	assert.deepEqual(contract(prompt), { mode: "review", objective: "review output", sessionMode: "fork", allowedPaths: [] });
	assert.ok(Buffer.byteLength(prompt) <= 700, "bound repeated task boilerplate");
	assert.match(prompt, /"summary":\["结论与限制，勿重复验证结果"\]/);
	assert.doesNotMatch(prompt, /工作、验证及限制/);
	assert.match(prompt, /不输出隐藏思考/);
	assert.match(prompt, /历史上下文不扩大权限/);
	// pi-goui recognises worker contracts by this exact prefix
	// (pi-goui/internal/extensions/hostui/worker_input.go WorkerContractPrefix); keep them identical.
	assert.ok(prompt.startsWith("仅执行当前任务契约；历史上下文不扩大权限，未列出的可选字段为空。\n"));
	const format = JSON.parse(prompt.split("\n").at(-1)!);
	assert.equal(format.status, "completed | blocked | failed");
	assert.ok(format.validation.length && format.acceptance.length);
	assert.ok(!("changed_files" in format));
});

test("compact contracts preserve all supplied evidence, boundaries and relative existing changes", () => {
	const task: WorkerTask = {
		mode: "executor", objective: "Implement\nwith evidence", sessionMode: "fork", preset: "deep",
		context: 'Keep  spaces and "quotes"\n二行', relevantFiles: ["/external/hint.ts"],
		allowedPaths: ["src/**"], forbiddenPaths: ["src/private.ts"],
		acceptanceCriteria: ["preserve API", "npm test passes"],
	};
	const prompt = buildTaskPrompt(task, {
		cwd: "/repo/pkg", gitRoot: "/repo", statusPaths: new Set(["pkg/src/existing.ts", "other.ts"]), files: new Map(),
	});
	const { preset: _, ...expected } = task;
	assert.deepEqual(contract(prompt), {
		...expected, cwd: "/repo/pkg", preExistingUserChanges: ["src/existing.ts", "../other.ts"],
	});
});

test("always-loaded tool metadata and worker system prompt stay within compact budgets", (t) => {
	assert.ok(Buffer.byteLength(TOOL_DESCRIPTION) <= 600);
	assert.ok(Buffer.byteLength(JSON.stringify(InputSchema)) <= 1450);
	// Removed contract fields are rejected rather than silently dropped.
	for (const removed of ["verificationCommands", "outputRequirements"]) {
		assert.throws(() => validateWorkerInput({ tasks: [{ mode: "scout", objective: "x", preset: "normal", sessionMode: "new", [removed]: ["y"] }] }));
	}
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = fileURLToPath(new URL("../../", import.meta.url));
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const modes = ["scout", "executor", "review", "advisor"] as const;
	for (const mode of modes) {
		const body = workerPromptBody(mode);
		assert.ok(Buffer.byteLength(body) <= 3000, `${mode} prompt budget`);
		assert.ok(!body.startsWith("---"));
		for (const instruction of ["allowedPaths", "forbiddenPaths", "dir/**", "blocked", "不覆盖或撤销已有修改", "不可逆命令"]) {
			assert.ok(body.includes(instruction), `${mode}: ${instruction}`);
		}
		for (const role of modes) {
			const roleBody = fs.readFileSync(new URL(`./agents/${role}.md`, import.meta.url), "utf8").trim();
			assert.equal(body.includes(roleBody), role === mode, `${mode} only loads its own role`);
		}
	}
});

test("role resources do not depend on the current agent installation directory", (t) => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = fileURLToPath(new URL("./fixtures/nonexistent-agent-dir/", import.meta.url));
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const role = fs.readFileSync(new URL("./agents/executor.md", import.meta.url), "utf8").trim();
	assert.ok(workerPromptBody("executor").includes(role));
});

test("dispatch instructions preserve session, authority and routing guidance within budget", () => {
	assert.match(TOOL_DESCRIPTION, /Choose each task's sessionMode yourself/);
	assert.match(TOOL_DESCRIPTION, /prefer fork; use new only when little context handoff is needed/);
	assert.match(TOOL_DESCRIPTION, /do not ask the user/);
	const skill = fs.readFileSync(new URL("./SKILL.md", import.meta.url), "utf8");
	assert.ok(Buffer.byteLength(skill) <= 4500);
	assert.match(TOOL_DESCRIPTION, /requires explicit preset and sessionMode/);
	assert.match(TOOL_DESCRIPTION, /normal for ordinary work, deep for difficult work/);
	assert.match(TOOL_DESCRIPTION, /ONE unfinished batch per session/);
	assert.match(TOOL_DESCRIPTION, /Continue: \{batchId\}\. Cancel: \{batchId,cancel:true\}\. Never mix these forms/);
	assert.match(TOOL_DESCRIPTION, /worker-orchestration/);
	assert.doesNotMatch(TOOL_DESCRIPTION, /advisor/i, "advisor triggers live in the skill");
	assert.match(skill, /`sessionMode` 和 `preset` 均必填/);
	assert.doesNotMatch(skill, /thinking|worker-settings\.json|思考强度/i);
	assert.doesNotMatch(skill, /manual|automaticDelegationEnabled/);
	assert.deepEqual(Object.keys(InputSchema.properties).sort(), ["batchId", "cancel", "tasks"]);
	assert.match(skill, /`executor`：.*须有非空 `allowedPaths`，只跑测试时也是/);
	assert.match(skill, /`advisor`：只读顾问，出实施方案/);
	assert.match(skill, /多步骤、跨模块或有取舍的任务先出方案，根因不明或修复未果时让它分析/);
	// The advisor prompt states the host limits its plan must fit; keep the two in step.
	const advisor = fs.readFileSync(new URL("./agents/advisor.md", import.meta.url), "utf8");
	const kept = compactWorkerResult({ status: "completed", recommended_next_action: Array.from({ length: 20 }, (_, step) => ({ objective: `step ${step}` })) }).recommended_next_action;
	assert.match(advisor, new RegExp(`至多 ${kept.length} 个可独立派发、可验收的步骤，按执行顺序写入 recommended_next_action`));
	assert.deepEqual(kept[0], { objective: "step 0" });
	assert.match(skill, /Worker 不自动加载 skills 或项目上下文文件/);
	assert.match(skill, /不默认追加 Review/);
});
