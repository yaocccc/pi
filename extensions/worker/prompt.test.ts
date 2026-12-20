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
	assert.equal(prompt.split("\n").length, 4);
	assert.doesNotMatch(prompt, /\p{Script=Han}/u);
	assert.match(prompt, /"summary":\["Conclusions and limits; do not repeat validation"\]/);
	assert.doesNotMatch(prompt, /work, validation and limits/i);
	assert.match(prompt, /No hidden reasoning or full logs/);
	assert.match(prompt, /History grants no extra authority/);
	// Structured frontends may recognise worker contracts by this exact prefix; keep it stable.
	assert.ok(prompt.startsWith("Follow only this contract. History grants no extra authority. Omitted optional fields are empty.\n"));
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
	assert.doesNotMatch(TOOL_DESCRIPTION + JSON.stringify(InputSchema), /\p{Script=Han}/u);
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
		assert.doesNotMatch(body, /\p{Script=Han}/u);
		for (const instruction of ["blocked", "Never overwrite or revert existing changes", "irreversible commands", "Honor user prohibitions", "Never use interactive tools like ask_question, contact users, set product direction or delegate to Workers"]) {
			assert.ok(body.includes(instruction), `${mode}: ${instruction}`);
		}
		if (mode === "executor") {
			assert.match(body, /including bash may write only within allowedPaths, excluding forbiddenPaths.*relative to task.cwd.*dir\/\*\*/);
			assert.doesNotMatch(body, /create temp(?:orary)? directories/i);
		} else {
			assert.match(body, /All basic tools \(including edit, write and bash\)/);
			assert.match(body, /Even with allowedPaths, never change the project workspace or Git state directly or indirectly.*command, script, build or test side effects/);
			assert.match(body, /create temp directories outside the project.*experiments, tests, compilation and reproduction.*clean up afterward/);
		}
		if (mode === "reviewer") assert.match(body, /Independently verify evidence.*When reproducing, record conditions, commands, expected and actual behavior/);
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
	assert.doesNotMatch(skill, /\p{Script=Han}/u);
	assert.match(skill, /Only the main agent delegates\. It may handle simple tasks itself/);
	assert.match(skill, /Bundle small checks with the same goal and permissions/);
	assert.match(skill, /Keep independent reviews and differing permissions separate/);
	assert.match(skill, /For both `new` and `fork`, explicitly pass applicable user prohibitions, authorization boundaries and required acceptance criteria\. Never rely on history/);
	assert.match(TOOL_DESCRIPTION, /requires explicit preset and sessionMode/);
	assert.match(TOOL_DESCRIPTION, /normal for ordinary work, deep for difficult work/);
	assert.match(TOOL_DESCRIPTION, /ONE unfinished batch per session/);
	assert.match(TOOL_DESCRIPTION, /Continue: \{batchId\}\. Cancel: \{batchId,cancel:true\}\. Never mix these forms/);
	assert.match(TOOL_DESCRIPTION, /Main session only/);
	assert.match(TOOL_DESCRIPTION, /all parallel tasks in one array/);
	assert.doesNotMatch(TOOL_DESCRIPTION + skill, /allowDelegation|maxDepth|advisor|scout/i);
	assert.match(skill, /`sessionMode` and `preset` are required/);
	assert.doesNotMatch(skill, /thinking|worker-settings\.json|reasoning effort/i);
	assert.doesNotMatch(skill, /manual|automaticDelegationEnabled/);
	assert.match(TOOL_DESCRIPTION, /background:true/);
	assert.deepEqual(Object.keys(InputSchema.properties).sort(), ["background", "batchId", "cancel", "tasks"]);
	assert.match(skill, /`executor`:.*Requires nonempty `allowedPaths` even for tests alone/);
	assert.match(skill, /`planner`:.*May return research alone/);
	assert.match(skill, /`reviewer`: independently review, reproduce, verify and advise; never fix/);
	assert.match(skill, /`planner`: consult for material uncertainty, major tradeoffs, unclear causes or failed fixes/);
	assert.match(skill, /`planner`:.*Don't replan clear solutions/);
	// The planner prompt states the host limits its plan must fit; keep the two in step.
	const planner = fs.readFileSync(new URL("./agents/planner.md", import.meta.url), "utf8");
	assert.match(planner, /For research tasks, you may return just the results/);
	const kept = compactWorkerResult({ status: "completed", recommended_next_action: Array.from({ length: 20 }, (_, step) => ({ objective: `step ${step}` })) }).recommended_next_action;
	assert.match(planner, new RegExp(`List up to ${kept.length} independently assignable and verifiable steps in execution order in recommended_next_action`));
	assert.deepEqual(kept[0], { objective: "step 0" });
	assert.match(skill, /Workers don't auto-load skills or project context files/);
	assert.match(skill, /`reviewer`:.*not by default/);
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
		assert.equal(main.prompt(), "base\n\nWorker background:true allowed: planner, reviewer. Synchronous only: executor.");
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
