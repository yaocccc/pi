import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { compactWorkerResult } from "./data.ts";
import workerExtension, { InputSchema, TOOL_DESCRIPTION, validateWorkerInput } from "./index.ts";
import { settings } from "./test-helpers.ts";
import { buildTaskPrompt, workerPromptBody } from "./prompt.ts";
import type { WorkerTask } from "./types.ts";

const modes = ["planner", "executor", "reviewer"] as const;
const contract = (prompt: string) => JSON.parse(prompt.split("\n")[1]);

test("minimal task prompts omit empty context and host-owned route metadata", () => {
	const prompt = buildTaskPrompt({ mode: "reviewer", preset: "normal", sessionMode: "fork", title: "Short UI label", objective: "  review output  ", relevantFiles: [], context: "" }, null);
	assert.deepEqual(contract(prompt), { mode: "reviewer", objective: "review output", sessionMode: "fork", allowedPaths: [] });
	assert.ok(Buffer.byteLength(prompt) <= 700, "bound repeated task boilerplate");
	assert.match(prompt, /"summary":\["结论与限制，勿重复验证结果"\]/);
	assert.doesNotMatch(prompt, /工作、验证及限制/);
	assert.match(prompt, /不输出隐藏思考/);
	assert.match(prompt, /历史上下文不扩大权限/);
	// Structured frontends may recognise worker contracts by this exact prefix; keep it stable.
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
		assert.throws(() => validateWorkerInput({ tasks: [{ mode: "planner", objective: "x", preset: "normal", sessionMode: "new", [removed]: ["y"] }] }));
	}
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = fileURLToPath(new URL("../../", import.meta.url));
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	assert.deepEqual(InputSchema.properties.tasks.items.properties.mode.enum, modes);
	for (const mode of modes) {
		const body = workerPromptBody(mode);
		assert.ok(Buffer.byteLength(body) <= 3000, `${mode} prompt budget`);
		assert.ok(!body.startsWith("---"));
		for (const instruction of ["blocked", "不覆盖或撤销已有修改", "不可逆命令", "不再派发 Worker"]) {
			assert.ok(body.includes(instruction), `${mode}: ${instruction}`);
		}
		if (mode === "executor") {
			assert.match(body, /含 bash.*仅可写入 allowedPaths，避开 forbiddenPaths.*task.cwd.*dir\/\*\*/);
			assert.doesNotMatch(body, /自建临时目录/);
		} else {
			assert.match(body, /全部基础工具（含 edit、write、bash）/);
			assert.match(body, /即使提供 allowedPaths.*严禁直接或间接修改项目工作区和 Git 状态.*命令、脚本、构建或测试的副作用/);
			assert.match(body, /项目外自建临时目录.*实验、测试、编译和复现.*用后自行清理/);
		}
		if (mode === "reviewer") assert.match(body, /独立核实证据.*复现时记录条件、命令、预期与实际行为/);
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
	assert.match(TOOL_DESCRIPTION, /new if self-contained, fork if history matters/);
	assert.match(TOOL_DESCRIPTION, /Bundle tiny same-scope checks/);
	assert.match(TOOL_DESCRIPTION, /do not ask the user/);
	const skill = fs.readFileSync(new URL("./SKILL.md", import.meta.url), "utf8");
	assert.ok(Buffer.byteLength(skill) <= 4500);
	assert.match(skill, /同目标、同权限的小检查合成一项/);
	assert.match(skill, /独立审查、不同权限不合并/);
	assert.match(TOOL_DESCRIPTION, /requires explicit preset and sessionMode/);
	assert.match(TOOL_DESCRIPTION, /normal for ordinary work, deep for difficult work/);
	assert.match(TOOL_DESCRIPTION, /ONE unfinished batch per session/);
	assert.match(TOOL_DESCRIPTION, /Continue: \{batchId\}\. Cancel: \{batchId,cancel:true\}\. Never mix these forms/);
	assert.match(TOOL_DESCRIPTION, /Main session only/);
	assert.match(TOOL_DESCRIPTION, /all parallel tasks in one array/);
	assert.doesNotMatch(TOOL_DESCRIPTION + skill, /allowDelegation|maxDepth|advisor|scout/i);
	assert.match(skill, /`sessionMode` 和 `preset` 均必填/);
	assert.doesNotMatch(skill, /thinking|worker-settings\.json|思考强度/i);
	assert.doesNotMatch(skill, /manual|automaticDelegationEnabled/);
	assert.match(TOOL_DESCRIPTION, /background:true/);
	assert.deepEqual(Object.keys(InputSchema.properties).sort(), ["background", "batchId", "cancel", "tasks"]);
	assert.match(skill, /`executor`：.*须有非空 `allowedPaths`，只跑测试时也是/);
	assert.match(skill, /`planner`：.*可只返回调研结果/);
	assert.match(skill, /`reviewer`：独立审查、复现、验证并给建议/);
	assert.match(skill, /`planner`：存在实质不确定性、重要取舍、根因不明或修复失败时咨询/);
	assert.match(skill, /`planner`：.*方案清楚不重复规划/);
	// The planner prompt states the host limits its plan must fit; keep the two in step.
	const planner = fs.readFileSync(new URL("./agents/planner.md", import.meta.url), "utf8");
	assert.match(planner, /可只返回调研结果/);
	const kept = compactWorkerResult({ status: "completed", recommended_next_action: Array.from({ length: 20 }, (_, step) => ({ objective: `step ${step}` })) }).recommended_next_action;
	assert.match(planner, new RegExp(`至多 ${kept.length} 个可独立派发、可验收的步骤，按执行顺序写入 recommended_next_action`));
	assert.deepEqual(kept[0], { objective: "step 0" });
	assert.match(skill, /Worker 不自动加载 skills 或项目上下文文件/);
	assert.match(skill, /不默认追加审查/);
});

function loadExtension(t: TestContext, mode?: string) {
	const handlers = new Map<string, any>();
	const tools = new Map<string, any>();
	const previous = process.env.PI_WORKER_MODE;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_WORKER_MODE;
		else process.env.PI_WORKER_MODE = previous;
	});
	if (mode === undefined) delete process.env.PI_WORKER_MODE;
	else process.env.PI_WORKER_MODE = mode;
	workerExtension({
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {},
		events: { emit() {}, on() { return () => {}; } },
	} as any, {
		executeTask: async () => { throw new Error("unused"); },
		loadRoutingConfig: () => ({ config: settings(), warnings: [], path: "fixture" }),
	});
	t.after(() => handlers.get("session_shutdown")?.({}));
	const prompt = () => handlers.get("before_agent_start")?.({ systemPrompt: "base" })?.systemPrompt;
	return { handlers, tools, prompt };
}

for (const mode of [undefined, ""]) {
	test(`primary sessions register the skill and worker tool (PI_WORKER_MODE=${mode})`, (t) => {
		const main = loadExtension(t, mode);
		assert.ok(main.handlers.has("resources_discover"));
		assert.equal(main.tools.get("worker").description, TOOL_DESCRIPTION);
		assert.match(TOOL_DESCRIPTION, /Read the worker-orchestration skill/);
		assert.equal(main.prompt(), undefined, "primary session prompt stays unchanged");
	});
}

for (const mode of [...modes, "unknown", " "]) {
	test(`loading the scheduler entry in a child (${mode}) installs cache and guards only executor writes`, (t) => {
		const child = loadExtension(t, mode);
		assert.equal(child.tools.size, 0);
		const expected = mode === "executor" ? ["before_provider_request", "tool_call"] : ["before_provider_request"];
		assert.deepEqual([...child.handlers.keys()].sort(), expected);
	});
}
