import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import test, { type TestContext } from "node:test";
import { getCapability } from "./capabilities.ts";
import { WORKER_CAPABILITY, type WorkerCapability, type WorkerStateChange } from "./api.ts";
import { WORKER_SNAPSHOT_ENTRY } from "./history.ts";
import workerExtension, { validateWorkerInput, batchResponse, batchUiSnapshot } from "./index.ts";
import { WorkerRuntime } from "./runtime.ts";
import { DEFAULT_OPTIONS } from "./config.ts";
import { compactWorkerResult, modelVisibleResult, serializePayload, sanitizeStructuredValue, sanitizeUiText } from "./data.ts";
import type { RouteOverrides, WorkerUiDetails } from "./types.ts";
import type { executeTask } from "./process.ts";
import { isFinishedPayload, until, start, task as writeTask } from "./fixtures/helpers.ts";

const complete = { status: "completed", summary: ["done"] };
const task = { mode: "planner", preset: "normal", sessionMode: "fork", objective: "fixture" };
const payload = (result: any) => JSON.parse(result.content[0].text);
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}
function harness(execute: typeof executeTask, maxConcurrentWorkers = DEFAULT_OPTIONS.maxConcurrentWorkers, overrides?: RouteOverrides) {
	const tools = new Map<string, any>();
	const handlers = new Map<string, any>();
	const oldMode = process.env.PI_WORKER_MODE;
	delete process.env.PI_WORKER_MODE;
	const messages: any[] = [];
	const snapshots: WorkerUiDetails[] = [];
	const bus = new EventEmitter();
	const events = {
		emit: (name: string, value: unknown) => bus.emit(name, value),
		on(name: string, listener: (value: unknown) => void) {
			bus.on(name, listener);
			return () => { bus.off(name, listener); };
		},
	};
	const agent = { idle: false, pending: false };
	const ctx = {
		cwd: process.cwd(), hasUI: false, sessionManager: { getBranch: () => [] },
		isIdle: () => agent.idle, hasPendingMessages: () => agent.pending,
	};
	let loads = 0;
	try {
		const preset = { model: "fixture/local", thinking: "high" as const };
		workerExtension({
			on: (event: string, fn: any) => handlers.set(event, fn),
			registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {},
			events,
			appendEntry(type: string, data: WorkerUiDetails) { if (type === WORKER_SNAPSHOT_ENTRY) snapshots.push(data); },
			sendMessage(message: unknown, options: unknown) { messages.push({ message, options }); },
		} as any, {
			executeTask: execute,
			loadRoutingConfig: () => { loads++; return { config: { ...DEFAULT_OPTIONS, maxConcurrentWorkers, normal: preset, deep: preset, overrides }, warnings: [], path: "fixture" }; },
		});
	} finally {
		if (oldMode === undefined) delete process.env.PI_WORKER_MODE; else process.env.PI_WORKER_MODE = oldMode;
	}
	const tool = tools.get("worker");
	const capability = getCapability<WorkerCapability>({ events }, WORKER_CAPABILITY)!;
	return {
		tools, agent, messages, snapshots, loads: () => loads,
		capability, session: capability.getSession(),
		startRun: (signal: AbortSignal) => handlers.get("agent_start")({}, { ...ctx, signal }),
		emit: (name: string, event = {}) => handlers.get(name)(event, ctx),
		beforeTurn: () => handlers.get("before_agent_start")({ systemPrompt: "original" }),
		call: (input: any, signal?: AbortSignal, onUpdate?: (update: any) => void) => tool.execute("fixture-call", input, signal, onUpdate, ctx),
		close: () => handlers.get("session_shutdown")({}),
	};
}


function completingHarness(t: TestContext, execute: typeof executeTask) {
	const h = harness(execute);
	t.after(h.close);
	return h;
}

test("registered Worker streams only detached card metadata and the latest safe activity per task", async (t) => {
	const updates: any[] = [];
	const tasks = [
		{ ...task, title: "Inspect cards", objective: "first-body:" + "正文".repeat(2000) },
		{ ...task, sessionMode: "new", objective: "second-body" },
	] as const;
	const usage = { input: 20, output: 10, cacheRead: 3, cacheWrite: 4, contextTokens: 1200, turns: 2, lastInput: 15 };
	const transcript = { version: 1 as const, id: "12345678-1234-4234-8234-123456789abc" };
	const findings = Array(10).fill("report-only:" + "证".repeat(240));
	const activity = { id: "latest", type: "tool" as const, status: "running" as const, at: 42, contextSizeEstimate: 77 };
	let historyReads = 0, readsDuringProgress = -1;
	const h = harness(async (received, _config, _warnings, _ctx, _signal, progress) => {
		if (received.title) {
			progress!({ activities: [{ ...activity, label: "read\nsecond-line", detail: "file.ts" }] });
			return { ...complete, findings, transcript, execution: { usage, actual_model_id: "fixture/local", actual_thinking: "high", resolved_preset: "normal", attempt: 1 } };
		}
		progress!({ phase: "Checking", phaseCode: "validating", toolCalls: 3, activities: [
			{ ...activity, id: "old", get label() { historyReads++; return "history-only"; } },
			{ ...activity, label: "查" + "🚀".repeat(200), detail: "界".repeat(119) + " " + "X".repeat(90) + "\r\nsecond-line" },
		] });
		readsDuringProgress = historyReads;
		return complete;
	}, 1);
	t.after(h.close);
	const pending = h.tools.get("worker").execute("origin", { tasks }, undefined, (update: any) => updates.push(update),
		{ cwd: process.cwd(), hasUI: false, sessionManager: { getBranch: () => [] } });
	const initial = updates[0].details;
	await assert.rejects(h.call({ batchId: initial.batchId, cancel: false }), /Invalid worker input/);
	const final = await pending;
	assert.equal(updates.length, 3);
	assert.equal(readsDuringProgress, 0);
	assert.deepEqual(initial.tasks.map((item: any) => [item.index, item.status, item.activities]), [[0, "running", []], [1, "queued", []]]);
	for (const update of updates) {
		const { details } = update;
		assert.doesNotMatch(JSON.stringify(update), /first-body|second-body|report-only|history-only|second-line|X{8}|�/);
		assert.equal(details.kind, "worker-ui");
		assert.equal(details.batchId, final.details.batchId);
		assert.equal(details.originToolCallId, "origin");
		assert.equal(typeof details.snapshotAt, "number");
		assert.equal(details.startedAt, final.details.startedAt);
		assert.equal("payload" in details || "controlErrors" in details, false);
		for (const item of details.tasks) {
			assert.equal(item.objective, "");
			assert.equal("result" in item, false);
			assert.ok(item.activities.length <= 1);
		}
	}
	const live = updates[2].details;
	assert.ok(live.revision > initial.revision);
	assert.deepEqual([live.limit, live.total, live.completed], [1, 2, 1]);
	const [done, running] = live.tasks;
	assert.deepEqual([done.title, done.mode, done.sessionMode, done.requestedPreset, done.resolvedPreset], [tasks[0].title, "planner", "fork", "normal", "normal"]);
	assert.deepEqual([done.status, done.phaseCode, done.modelId, done.thinking, done.attempt], ["completed", "completed", "fixture/local", "high", 1]);
	assert.ok(done.finishedAt >= done.startedAt);
	assert.deepEqual(done.usage, usage);
	assert.deepEqual(done.transcript, transcript);
	assert.equal(done.activities[0].label, "read");
	assert.deepEqual([running.title, running.status, running.phase, running.phaseCode, running.toolCalls], [undefined, "running", "Checking", "validating", 3]);
	const [latest] = running.activities;
	assert.deepEqual(latest, { ...activity, phaseCode: undefined, label: "查" + "🚀".repeat(95), detail: "界".repeat(119) + " [高熵内容已隐藏]" });
	assert.ok(Buffer.byteLength(latest.detail) <= 384);
	assert.ok(Buffer.byteLength(JSON.stringify(live)) * 5 < Buffer.byteLength(JSON.stringify(final.details)));
	done.usage.input = -1;
	done.transcript.id = latest.label = done.activities[0].label = "mutated";
	assert.equal(updates[1].details.tasks[0].activities[0].label, "read");
	const queried = await h.call({ batchId: live.batchId });
	for (const { details } of [final, queried]) {
		assert.deepEqual(details.tasks.map((item: any) => item.objective), tasks.map((item) => item.objective));
		assert.deepEqual(details.tasks[0].result.findings, findings);
		assert.deepEqual(details.payload.result.results[0].findings, findings);
		assert.deepEqual(details.tasks[0].usage, usage);
		assert.deepEqual(details.tasks[0].transcript, transcript);
		assert.equal(details.tasks[0].activities[0].label, "read\nsecond-line");
		assert.deepEqual(details.tasks[1].activities.map((item: any) => item.label), ["history-only", "查" + "🚀".repeat(200)]);
		assert.equal(details.controlErrors.length, 1);
	}
});

test("disabled modes block a whole batch before execution and refresh on the next turn", async (t) => {
	const overrides = { reviewer: { enabled: false } };
	const starts: string[] = [];
	const h = harness(async (received) => { starts.push(received.mode); return complete; }, 2, overrides);
	t.after(h.close);
	assert.match(h.beforeTurn().systemPrompt, /^original.*Disabled Worker modes: reviewer\./s);
	const reviewer = { ...task, mode: "reviewer", preset: "deep" };
	assert.match(h.beforeTurn().systemPrompt, /background:true allowed: planner\./);
	const blocked = payload(await h.call({ tasks: [task, reviewer] }));
	assert.match(payload(await h.call({ tasks: [reviewer], background: true })).summary[0], /Disabled Worker modes: reviewer/);
	assert.equal(blocked.status, "blocked");
	assert.match(blocked.summary[0], /Disabled Worker modes: reviewer\./);
	assert.deepEqual(starts, []);
	await h.call({ tasks: [task] });
	assert.deepEqual(starts, ["planner"]);
	overrides.reviewer.enabled = true;
	assert.doesNotMatch(h.beforeTurn().systemPrompt, /Disabled Worker modes/);
	assert.match(h.beforeTurn().systemPrompt, /background:true allowed: planner, reviewer/);
	await h.call({ tasks: [reviewer] });
	assert.deepEqual(starts, ["planner", "reviewer"]);
});

test("background policy blocks the whole start, never downgrades, and does not govern collection", async (t) => {
	const overrides: RouteOverrides = {};
	const starts: string[] = [];
	const h = harness(async (input) => { starts.push(input.mode); return complete; }, 2, overrides);
	t.after(h.close);
	const write = writeTask("fixture.ts");
	const review = { ...task, mode: "reviewer" };
	const mixed = { tasks: [task, write, review], background: true };
	const blocked = payload(await h.call(mixed));
	assert.equal(blocked.status, "blocked");
	assert.match(blocked.summary[0], /Background.*not allowed.*executor.*Retry.*synchronously.*background:true/);
	assert.deepEqual(h.snapshots, []);
	assert.deepEqual(starts, []);
	assert.equal(payload(await h.call({ ...mixed, background: false })).status, "completed");
	assert.deepEqual(starts, ["planner", "executor", "reviewer"]);
	const readers = payload(await h.call({ tasks: [task, review], background: true }));
	assert.equal(readers.status, "running");
	overrides.planner = overrides.reviewer = { allowBackground: false };
	assert.match(h.beforeTurn().systemPrompt, /background:true allowed: none\./);
	const loads = h.loads();
	assert.equal(payload(await h.call({ batchId: readers.batchId })).status, "completed");
	assert.equal(h.loads(), loads);
	overrides.executor = { allowBackground: true };
	assert.match(h.beforeTurn().systemPrompt, /background:true allowed: executor\. Synchronous only: planner, reviewer\./);
	assert.match(payload(await h.call(mixed)).summary[0], /not allowed.*planner, reviewer\./);
	assert.equal(starts.length, 5);
	const { batchId } = payload(await h.call({ tasks: [write], background: true }));
	overrides.executor.allowBackground = false;
	assert.ok(isFinishedPayload(payload(await h.call({ batchId, cancel: true }))));
});

test("field clipping is visible, keeps explicit failures, and survives further byte compression", async (t) => {
	const result = {
		status: "completed",
		findings: [...Array.from({ length: 10 }, () => ({ severity: "low" })), { severity: "critical" }],
		validation: [...Array.from({ length: 8 }, () => ({ result: "passed" })), { result: "failed" }],
		acceptance: [...Array.from({ length: 8 }, () => ({ result: "passed" })), { result: "failed" }],
		changed_files: Array.from({ length: 51 }, (_, i) => String(i)),
	};
	assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024);
	const original = structuredClone(result);
	const compact = compactWorkerResult(result);
	assert.equal(compact.truncated, true);
	assert.deepEqual(compact.omitted, { findings: 1, validation: 1, acceptance: 1, changed_files: 1 });
	assert.equal(compact.findings[0].severity, "critical");
	assert.equal(compact.validation[0].result, "failed");
	assert.equal(compact.acceptance[0].result, "failed");
	const minimal = compactWorkerResult(compact, "minimal");
	assert.equal(minimal.omitted.findings, 7);
	assert.equal(minimal.omitted.validation, 6);
	for (const budget of [8192, 800, 300, 20]) {
		const serialized = serializePayload({ status: "completed", results: [compact] }, budget);
		assert.ok(Buffer.byteLength(serialized.text) <= budget);
		assert.equal(JSON.parse(serialized.text).truncated, true);
	}
	assert.equal(compactWorkerResult(complete).truncated, undefined);
	assert.equal(serializePayload({ results: [compactWorkerResult(complete)] }, 8192).payload.truncated, undefined);
	assert.deepEqual(result, original);
	const h = completingHarness(t, async () => structuredClone(result));
	const response = await h.call({ tasks: [task] });
	assert.equal(payload(response).result.truncated, true);
	assert.equal(payload(response).result.results[0].omitted.findings, 1);
	assert.equal(payload(response).result.results[0].validation[0].result, "failed");
});

test("real UI snapshots preserve numeric protocol usage and detach sanitized user content", async (t) => {
	const usage = { input: 20, output: 10, cacheRead: 3, cacheWrite: 4, contextTokens: 1200, turns: 2 };
	const result = { ...complete, execution: { usage }, failure: { api_key: "credential", accessToken: "credential", active: false, contextTokens: 1200 } };
	const original = structuredClone(result);
	const h = completingHarness(t, async () => result);
	const response = await h.call({ tasks: [task] });
	const snapshot = response.details;
	assert.deepEqual(snapshot.tasks[0].usage, usage);
	assert.deepEqual(JSON.parse(JSON.stringify(snapshot)).tasks[0].usage, usage);
	assert.deepEqual(sanitizeStructuredValue(result.failure), { api_key: "[已隐藏]", accessToken: "[已隐藏]", active: false, contextTokens: 1200 });
	snapshot.tasks[0].usage.contextTokens = -1;
	snapshot.tasks[0].activities.push({ label: "tampered" });
	const next = await h.call({ batchId: snapshot.batchId });
	assert.equal(next.details.tasks[0].usage.contextTokens, 1200);
	assert.equal(next.details.tasks[0].activities.some((item: any) => item.label === "tampered"), false);
	assert.deepEqual(result, original);
});

test("UI text masks assigned key segments without changing word boundaries or separators", () => {
	assert.equal(sanitizeUiText("app_ApI-Key_v2 : x; a-ToKeN-id=y"), "app_ApI-Key_v2 : [已隐藏]; a-ToKeN-id=[已隐藏]");
	assert.equal(sanitizeUiText("_a-token=v _a_token=v"), "_a-token=[已隐藏] _a_token=v");
	assert.equal(sanitizeUiText("authorization=x note=token=y"), "authorization=[已隐藏] note=token=[已隐藏]");
	assert.equal(sanitizeUiText("token-token-word tokenized=x"), "token-token-word tokenized=x");
	assert.equal(sanitizeUiText("token-".repeat(96) + "word"), "[高熵内容已隐藏]");
});

test("UI text uses the first non-overlapping sensitive PEM footer and preserves unclosed blocks", () => {
	const header = "-----BEGIN RSA PRIVATE KEY-----";
	const footer = "-----END SECRET-----";
	assert.equal(sanitizeUiText(`${header}\nx\n${footer} ${footer}`), `[PEM 已隐藏] ${footer}`);
	const shared = `${header}END SECRET-----`;
	assert.equal(sanitizeUiText(shared), shared);
	const open = `${header}\n`.repeat(128);
	assert.equal(sanitizeUiText(open + "token=x"), open + "token=[已隐藏]");
});

test("registered Worker redacts token credentials while preserving numeric counters and independent snapshots", async () => {
	const credentials = {
		accessTokenValue: "fixture-login-7f3b9c2d5e8a",
		tokenValue: "fixture-session-9b4e2d8c",
		password: "fixture-password-short",
		secret: "fixture-secret-short",
		authorization: "fixture-authorization-short",
		credentials: "fixture-credentials-short",
		secretAccessKey: "fixture-access-key-short",
	};
	const credentialCounters = { contextTokens: "fixture-counter-credential", tokenCount: "fixture-count-credential" };
	const findings = [{ ...credentials, contextTokens: 1200, tokenCount: 7 }, credentialCounters];
	const usage = { input: 20, output: 10, cacheRead: 3, cacheWrite: 4, contextTokens: 1200, turns: 2 };
	const original = { ...complete, findings, execution: { usage } };
	const before = structuredClone(original);
	const h = harness(async () => original);
	try {
		const response = await h.call({ tasks: [task] });
		const expected = [
			{ ...Object.fromEntries(Object.keys(credentials).map((key) => [key, "[已隐藏]"])), contextTokens: 1200, tokenCount: 7 },
			{ contextTokens: "[已隐藏]", tokenCount: "[已隐藏]" },
		];
		assert.deepEqual(payload(response).result.results[0].findings, expected);
		assert.deepEqual(response.details.tasks[0].result.findings, expected);
		assert.deepEqual(response.details.payload.result.results[0].findings, expected);
		assert.deepEqual(response.details.tasks[0].usage, usage);
		// Completed runs keep usage for the UI only; the model-facing copy drops execution.
		assert.deepEqual(response.details.tasks[0].result.execution.usage, { input: 20, output: 10, cacheRead: 3, cacheWrite: 4, turns: 2 });
		assert.equal(payload(response).result.results[0].execution, undefined);
		for (const secret of [...Object.values(credentials), ...Object.values(credentialCounters)]) {
			assert.equal(response.content[0].text.includes(secret), false);
			assert.equal(JSON.stringify(response.details).includes(secret), false);
		}
		assert.deepEqual(original, before);
		response.details.tasks[0].usage.contextTokens = -1;
		response.details.tasks[0].result.findings[0].contextTokens = -1;
		response.details.payload.result.results[0].findings[0].tokenCount = -1;
		const next = await h.call({ batchId: response.details.batchId });
		assert.deepEqual(next.details.tasks[0].usage, usage);
		assert.deepEqual(next.details.tasks[0].result.findings, expected);
		assert.deepEqual(next.details.payload.result.results[0].findings, expected);
		assert.deepEqual(original, before);
	} finally { await h.close(); }
});

test("thrown and rejected task errors are sanitized and compacted before batch presentation", async () => {
	const error = new Error(`\x1b[31mfailed\x1b[0m password=测试凭据 ${"detail ".repeat(500)}`);
	const h = harness(({ objective }) => {
		if (objective === "throw") throw error;
		if (objective === "reject") return Promise.reject(error);
		return Promise.resolve(complete);
	});
	try {
		const response = await h.call({ tasks: [{ ...task, objective: "throw" }, { ...task, objective: "reject" }, task] });
		const model = payload(response);
		assert.equal(model.status, "partial");
		assert.deepEqual(response.details.payload, model);
		assert.deepEqual(model.result.results[2], complete);
		assert.deepEqual(response.details.tasks[2].result, compactWorkerResult(complete));
		for (const index of [0, 1]) {
			const result = model.result.results[index];
			const ui = response.details.tasks[index];
			assert.equal(ui.status, "failed");
			assert.equal(result.status, "failed");
			assert.ok(result.summary[0].startsWith("failed password=[已隐藏] detail "));
			assert.ok(Buffer.byteLength(result.summary[0]) <= 768);
			assert.equal(result.truncated, true);
			assert.ok(result.omitted["summary.bytes"] > 0);
			assert.deepEqual(Object.keys(result).sort(), ["omitted", "status", "summary", "truncated"]);
			assert.deepEqual(ui.result, {
				...result, changed_files: [], validation: [], acceptance: [], findings: [],
				risks: [], out_of_scope: [], recommended_next_action: [],
			});
		}
		assert.doesNotMatch(JSON.stringify(response), /测试凭据|\\u001b/);
	} finally { await h.close(); }
});

test("title survives schema, execution and UI snapshots without replacing objective", async (t) => {
	const titled = { ...task, title: "Inspect task cards" };
	const h = completingHarness(t, async (received) => {
		assert.equal(received.title, titled.title);
		assert.equal(received.objective, task.objective);
		return structuredClone(complete);
	});
	for (const title of [undefined, "", " \t ", titled.title]) {
		assert.doesNotThrow(() => validateWorkerInput({ tasks: [{ ...task, title }] }));
	}
	assert.throws(() => validateWorkerInput({ tasks: [{ ...task, title: 42 }] }));
	const response = await h.call({ tasks: [titled] });
	assert.equal(response.details.tasks[0].status, "completed");
	assert.equal(response.details.tasks[0].title, titled.title);
	assert.equal(response.details.tasks[0].objective, task.objective);
});

test("host transcript locator survives completion without progress and result compaction", async (t) => {
	const transcript = { version: 1 as const, id: "12345678-1234-4234-8234-123456789abc" };
	const h = completingHarness(t, async () => ({ ...complete, transcript }));
	const response = await h.call({ tasks: [task] });
	assert.deepEqual(response.details.tasks[0].transcript, transcript);
	assert.notEqual(response.details.tasks[0].transcript, transcript);
	const continued = await h.call({ batchId: payload(response).batchId });
	assert.deepEqual(continued.details.tasks[0].transcript, transcript);
});

test("only tasks-array starts, continuations and cancellations are accepted", () => {
	for (const input of [{ tasks: [task] }, { tasks: [task], background: true }, { tasks: [task], background: false }, { tasks: [task, task] }, { tasks: Array(12).fill(task) }, { batchId: "batch" }, { batchId: "batch", cancel: true }]) {
		assert.doesNotThrow(() => validateWorkerInput(input));
	}
	for (const input of [
		undefined, null, [], {}, { task }, { task, tasks: [task] }, { tasks: task },
		{ tasks: undefined }, { tasks: null }, { tasks: [] }, { tasks: Array(13).fill(task) },
		{ tasks: [{ ...task, mode: "invalid" }] }, { tasks: [{ ...task, preset: "max" }] },
		...["preset", "sessionMode"].flatMap((field) => [
			{ tasks: [Object.fromEntries(Object.entries(task).filter(([key]) => key !== field))] },
			{ tasks: [{ ...task, [field]: undefined }] },
		]),
		{ tasks: [{ ...task, preset: "auto" }] },
		{ tasks: [{ ...task, unknown: true }] }, ...[true, false, "yes"].map((manual) => ({ tasks: [task], manual })), { tasks: [task], waitMs: 0 },
		{ tasks: [task], batchId: "batch" }, { tasks: [task], cancel: true }, { batchId: "" }, { batchId: " " },
		{ batchId: "batch", task }, { batchId: "batch", manual: true }, { batchId: "batch", cancel: false },
		{ batchId: "batch", answers: [{ taskId: "t", questionId: "q", answer: "yes" }] },
		{ batchId: "batch", questionOffset: 0 },
		{ background: true }, { tasks: [task], background: "true" }, { tasks: [{ ...task, background: true }] },
		{ batchId: "batch", background: false }, { batchId: "batch", cancel: true, background: true },
	]) assert.throws(() => validateWorkerInput(input), /Invalid worker input/);
});

test("legacy modes and delegation flags reject the entire batch before admission", async (t) => {
	let starts = 0;
	const h = completingHarness(t, async () => { starts++; return structuredClone(batchResultFixture); });
	for (const legacy of [{ mode: "scout" }, { mode: "advisor" }, { mode: "review" }, { allowDelegation: true }, { allowDelegation: false }]) {
		await assert.rejects(h.call({ tasks: [task, { ...task, ...legacy }] }), /Invalid worker input/);
	}
	assert.equal(h.loads(), 0);
	assert.equal(starts, 0);
});

test("continuations preserve completed results and do not reload settings or admit work", async (t) => {
	let starts = 0;
	const h = completingHarness(t, async () => { starts++; return structuredClone(batchResultFixture); });
	const expected = compactWorkerResult(batchResultFixture);
	const visible = modelVisibleResult(expected, task.mode);
	assert.deepEqual([...h.tools.keys()], ["worker"]);
	await assert.rejects(h.call({ task }), /Invalid worker input/);
	await assert.rejects(h.call({ task, tasks: [task] }), /Invalid worker input/);
	await assert.rejects(h.call({ tasks: [task], manual: true }), /Invalid worker input/);
	assert.equal(h.loads(), 0);
	assert.equal(starts, 0);
	for (const input of [{ tasks: [task] }, { tasks: [task, task] }]) {
		const first = await h.call(input);
		assert.deepEqual(first.details.tasks.map((item: any) => item.result), input.tasks.map(() => expected));
		assert.deepEqual(first.details.payload.result, { status: "completed", results: input.tasks.map(() => visible) });
		for (const item of first.details.tasks) assert.equal("observed_changed_files" in item.result, false);
		assert.equal(first.content[0].text.includes("observed_changed_files"), false);
		const loads = h.loads();
		const calls: number = starts;
		const continued = await h.call({ batchId: first.details.batchId });
		assert.deepEqual(continued.content, first.content);
		assert.equal(first.content[0].text, JSON.stringify(payload(first)));
		assert.deepEqual(continued.details, { ...first.details, snapshotAt: continued.details.snapshotAt });
		assert.ok(isFinishedPayload(payload(await h.call({ batchId: first.details.batchId, cancel: true }))));
		assert.equal(h.loads(), loads);
		assert.equal(starts, calls);
	}
	assert.equal(starts, 3);
	await assert.rejects(h.call({ batchId: "foreign" }), /未知/);
});

test("progress, snapshots and control errors only affect the changed batch", async () => {
	const finish = deferred();
	let progress!: NonNullable<Parameters<typeof executeTask>[5]>;
	const h = harness(async (input, _config, _warnings, _ctx, _signal, update) => {
		if (input.objective === "live") {
			progress = update!;
			await finish.promise;
		}
		return complete;
	});
	try {
		const first = await h.call({ tasks: [task] });
		const old = first.details.batchId;
		assert.deepEqual(h.snapshots.map(s => s.tasks[0].status), ["queued", "running", "completed"]);
		const changes: WorkerStateChange[] = [];
		h.session.subscribe(change => changes.push(change));
		const { batchId } = payload(await h.call({ tasks: [{ ...task, objective: "live" }], background: true }));
		const revision = h.session.lookup(batchId)!.revision!;
		progress({ phase: "working" });
		progress({ phase: "checking" });
		assert.equal(h.session.lookup(old)!.revision, first.details.revision);
		assert.equal(h.session.lookup(batchId)!.revision, revision + 2);
		assert.deepEqual(changes, Array(4).fill({ type: "batch", batchId }));
		assert.deepEqual(h.snapshots.slice(3).map(s => [s.batchId, s.tasks[0].status]), [[batchId, "queued"], [batchId, "running"]]);

		await assert.rejects(h.call({ batchId: old, cancel: false }), /Invalid worker input/);
		assert.deepEqual(changes.slice(4), [{ type: "batch", batchId: old }]);
		assert.equal(h.session.lookup(batchId)!.revision, revision + 2);
		assert.equal(h.snapshots.length, 6);
		const error = h.snapshots.at(-1)!;
		assert.equal(error.batchId, old);
		assert.equal(error.revision, first.details.revision + 1);
		assert.equal(error.controlErrors!.length, 1);
		finish.resolve();
		const done = await h.call({ batchId });
		assert.equal(h.snapshots.length, 7);
		assert.equal(h.snapshots.at(-1)!.revision, done.details.revision);
		assert.equal(h.snapshots.at(-1)!.tasks[0].status, "completed");
		assert.equal(h.session.lookup(old)!.revision, error.revision);
	} finally { finish.resolve(); await h.close(); }
});

test("blocked worker results return immediately without a waiting state or legacy response fields", async (t) => {
	const h = completingHarness(t, async () => ({ status: "blocked", summary: ["Need a decision"], recommended_next_action: ["Provide context in a new contract"] }));
	const result = payload(await h.call({ tasks: [task] }));
	assert.ok(isFinishedPayload(result));
	assert.equal(result.status, "partial");
	assert.equal(result.result.results[0].status, "blocked");
	assert.deepEqual(Object.keys(result).sort(), ["batchId", "result", "status"]);
	assert.ok(isFinishedPayload(payload(await h.call({ tasks: [task] }))));
});

test("background dispatch detaches, crosses turns and wakes an idle agent exactly once", async (t) => {
	const finish = deferred();
	const updates: any[] = [];
	const h = completingHarness(t, async (_task, _config, _warnings, _ctx, signal, progress, concurrent) => {
		assert.equal(concurrent!(), true); // The parent can now write outside the task scope.
		await finish.promise;
		progress!({ phase: "final" });
		return { status: "completed", summary: [signal!.aborted ? "cancelled" : "private result"] };
	});
	const run = new AbortController();
	h.startRun(run.signal);
	const turn = new AbortController();
	const start = await h.call({ tasks: [task], background: true }, turn.signal, update => updates.push(update));
	const { batchId } = start.details;
	assert.deepEqual(payload(start), { batchId, status: "running" });
	assert.equal(start.details.tasks[0].objective, task.objective);
	for (const details of [updates[0].details, start.details]) {
		assert.equal(details.background, true);
		assert.equal(details.continuation, undefined);
		assert.equal(details.originToolCallId, "fixture-call");
		assert.ok(details.revision > 0);
	}
	turn.abort(); // The returned tool invocation no longer owns the batch.
	h.agent.idle = true;
	h.emit("agent_settled", { aborted: false });
	assert.equal(getEventListeners(run.signal, "abort").length, 0);
	run.abort();
	assert.equal(payload(await h.call({ tasks: [task] })).activeBatchId, batchId);
	assert.equal(h.messages.length, 0);
	finish.resolve();
	await until(() => h.messages.length > 0);
	h.emit("agent_settled");
	assert.equal(h.messages.length, 1);
	const { message, options } = h.messages[0];
	assert.equal(message.display, false);
	assert.ok(message.content.includes(batchId));
	assert.doesNotMatch(message.content, /private result/);
	assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
	const result = await h.call({ batchId });
	assert.deepEqual(payload(result).result.results[0].summary, ["private result"]);
	assert.equal(result.details.continuation, true);
	assert.ok(result.details.revision > start.details.revision);
	assert.equal(updates.length, 1); // No post-return tool callbacks.
	assert.deepEqual(payload(await h.call({ batchId })), { batchId, status: "already_collected" });
});

for (const when of ["same run", "later run", "settled fallback"]) {
	test(`main abort (${when}) stops detached and queued work, retaining locks and one collection`, async () => {
		const cleanup = deferred();
		const signals: AbortSignal[] = [];
		const h = harness(async (_, _config, _warnings, _ctx, signal) => {
			signals.push(signal!);
			await cleanup.promise;
			return complete;
		}, 1);
		try {
			const run = new AbortController();
			if (when === "same run") h.startRun(run.signal);
			if (when === "later run") h.startRun(new AbortController().signal);
			const { batchId } = payload(await h.call({ tasks: [task, task], background: true }));
			if (when === "later run") {
				h.emit("agent_settled", { aborted: false });
				h.startRun(run.signal);
			}
			h.agent.idle = true;
			if (when === "settled fallback") h.emit("agent_settled", { aborted: true });
			else run.abort();
			assert.equal(signals[0].aborted, true, "must cancel immediately, before settlement");
			assert.deepEqual(h.session.lookup(batchId)!.tasks.map(t => t.phaseCode), ["running", "cancelled"]);
			assert.equal(payload(await h.call({ tasks: [task] })).activeBatchId, batchId);
			cleanup.resolve();
			await new Promise<void>(resolve => setImmediate(resolve));
			h.emit("agent_settled", { aborted: false });
			assert.equal(h.messages.length, 0);
			assert.equal(signals.length, 1);
			const report = payload(await h.call({ batchId }));
			assert.ok(report.result.results.every((item: any) => item.execution.cancelled));
			assert.equal(payload(await h.call({ batchId })).status, "already_collected");
		} finally { cleanup.resolve(); await h.close(); }
	});
}

test("abort suppresses both ready and just-finished wakes without silencing future batches", async (t) => {
	const h = completingHarness(t, async () => complete);
	const run = new AbortController();
	h.startRun(run.signal);
	const dispatch = async () => payload(await h.call({ tasks: [task], background: true })).batchId;
	const ready = await dispatch();
	await new Promise<void>(resolve => setImmediate(resolve));
	const unsubscribe = h.session.subscribe(change => {
		if (change.type === "batch" && h.session.lookup(change.batchId)?.finishedAt) {
			unsubscribe();
			run.abort(); // Final snapshot precedes the detached wait callback.
		}
	});
	const late = await dispatch();
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(run.signal.aborted, true);
	h.agent.idle = true;
	h.emit("agent_settled", { aborted: false });
	assert.equal(h.messages.length, 0);
	const next = await dispatch();
	await until(() => h.messages.length === 1);
	assert.ok(h.messages[0].message.content.includes(next));
	for (const batchId of [ready, late]) {
		assert.ok(!h.messages[0].message.content.includes(batchId));
		assert.equal(payload(await h.call({ batchId })).status, "completed");
		assert.equal(payload(await h.call({ batchId })).status, "already_collected");
	}
});

test("run listeners follow replacement runs and sessions, including an already aborted signal", async (t) => {
	const cleanup = deferred();
	let signal!: AbortSignal;
	const h = harness(async (_, _config, _warnings, _ctx, active) => {
		signal = active!;
		await cleanup.promise;
		return complete;
	});
	t.after(async () => { cleanup.resolve(); await h.close(); });
	const old = new AbortController(), replaced = new AbortController();
	h.startRun(old.signal);
	await h.emit("session_tree");
	assert.equal(getEventListeners(old.signal, "abort").length, 0);
	h.startRun(replaced.signal);
	const current = new AbortController();
	h.startRun(current.signal);
	assert.equal(getEventListeners(replaced.signal, "abort").length, 0);
	const { batchId } = payload(await h.call({ tasks: [task], background: true }));
	old.abort();
	replaced.abort();
	assert.equal(signal.aborted, false);
	const wait = h.call({ batchId });
	h.startRun(AbortSignal.abort());
	assert.equal(signal.aborted, true);
	cleanup.resolve();
	assert.equal(payload(await wait).result.results[0].execution.cancelled, true);
	assert.equal(payload(await h.call({ batchId })).status, "already_collected");
	assert.equal((await h.call({ tasks: [task], background: true })).details.status, "failed");
	assert.equal(h.messages.length, 0);
});

test("stopBackground ignores a foreground invocation", async () => {
	const finish = deferred();
	const h = harness(async () => { await finish.promise; return complete; });
	try {
		const result = h.call({ tasks: [task] });
		assert.equal(await h.capability.stopBackground(), false);
		finish.resolve();
		assert.equal(payload(await result).status, "completed");
	} finally { finish.resolve(); await h.close(); }
});

test("an early wait takes over notification and never polls or redispatches", async (t) => {
	const finish = deferred();
	const h = completingHarness(t, async () => { await finish.promise; return complete; });
	const { batchId } = payload(await h.call({ tasks: [task], background: true }));
	const wait = h.call({ batchId });
	h.agent.idle = true;
	finish.resolve();
	assert.equal(payload(await wait).status, "completed");
	h.emit("agent_settled");
	assert.equal(h.loads(), 1);
	assert.equal(h.messages.length, 0);
});

test("aborted settlement may precede session shutdown; never restart the retiring agent", async (t) => {
	const h = completingHarness(t, async () => complete);
	await h.call({ tasks: [task], background: true });
	await new Promise<void>(resolve => setImmediate(resolve));
	h.agent.idle = true;
	h.emit("agent_settled", { aborted: true });
	await h.close();
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(h.messages.length, 0);
});

test("manual compaction can settle without another agent run", async (t) => {
	const h = completingHarness(t, async () => complete);
	await h.call({ tasks: [task], background: true });
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(h.messages.length, 0);
	h.emit("session_compact", { reason: "manual" });
	h.agent.idle = true;
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(h.messages.length, 1);
});

test("settlement prioritizes queued input and suppresses notices for already collected results", async (t) => {
	const h = completingHarness(t, async () => complete);
	const dispatch = async () => {
		const { batchId } = payload(await h.call({ tasks: [task], background: true }));
		await new Promise<void>(resolve => setImmediate(resolve));
		return batchId;
	};
	const first = await dispatch();
	const second = await dispatch();
	assert.equal(h.messages.length, 0);
	h.agent.idle = true;
	h.agent.pending = true;
	h.emit("agent_settled");
	assert.equal(h.messages.length, 0);
	const waits = await Promise.all([h.call({ batchId: first }), h.call({ batchId: first })]);
	assert.deepEqual(waits.map(r => payload(r).status), ["completed", "already_collected"]);
	h.agent.pending = false;
	h.emit("agent_settled");
	h.emit("agent_settled");
	assert.equal(h.messages.length, 1);
	assert.ok(h.messages[0].message.content.includes(second));
	assert.ok(!h.messages[0].message.content.includes(first));
	assert.equal(payload(await h.call({ tasks: [task], background: false })).status, "completed");
	assert.equal(h.messages.length, 1);
});

for (const cancel of [true, false]) {
	test(`background ${cancel ? "cancel" : "wait interrupted"} awaits cleanup without an extra wake-up`, async () => {
		const cleanup = deferred();
		let starts = 0;
		const h = harness(async (_task, _config, _warnings, _ctx, signal) => {
			starts++;
			await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
			await cleanup.promise;
			return complete;
		}, 1);
		try {
			const { batchId } = payload(await h.call({ tasks: [task, task], background: true }));
			const controller = new AbortController();
			const wait = h.call(cancel ? { batchId, cancel } : { batchId }, controller.signal);
			if (!cancel) controller.abort();
			assert.equal(payload(await h.call({ tasks: [task] })).activeBatchId, batchId);
			cleanup.resolve();
			assert.ok(payload(await wait).result.results.every((r: any) => r.execution.cancelled));
			assert.deepEqual(h.snapshots.map(s => s.tasks.map(task => task.phaseCode)), [
				["queued", "queued"], ["running", "queued"], ["running", "cancelled"], ["cancelled", "cancelled"],
			]);
			h.agent.idle = true;
			h.emit("agent_settled");
			assert.equal(starts, 1);
			assert.equal(h.messages.length, 0);
		} finally { cleanup.resolve(); await h.close(); }
	});
}

test("session replacement discards pending completions and closes detached tasks", async (t) => {
	let aborted = false;
	const h = completingHarness(t, async (input, _config, _warnings, _ctx, signal) => {
		if (input.objective === "wait") {
			await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
			aborted = true;
		}
		return complete;
	});
	const { batchId } = payload(await h.call({ tasks: [task], background: true }));
	await new Promise<void>(resolve => setImmediate(resolve));
	await h.call({ tasks: [{ ...task, objective: "wait" }], background: true });
	h.agent.idle = true;
	const saved = h.snapshots.length;
	await h.emit("session_tree");
	assert.equal(h.snapshots.length, saved, "old cleanup must not append to the new branch");
	h.emit("agent_settled");
	assert.ok(aborted);
	assert.equal(h.messages.length, 0);
	await assert.rejects(h.call({ batchId }), /未知/);
});

test("cancel waits for cleanup, cancels queued siblings and prevents new admission until released", async () => {
	const cleanup = deferred(), running = deferred();
	let starts = 0, aborted = false;
	const h = harness(async (_task, _config, _warnings, _ctx, signal) => {
		if (++starts === 1) {
			running.resolve();
			await new Promise<void>((resolve) => signal!.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
			await cleanup.promise;
		}
		return complete;
	}, 1);
	try {
		const write = { mode: "executor", preset: "normal", sessionMode: "fork", objective: "same", allowedPaths: ["same.ts"] };
		const first = h.call({ tasks: [write, write] });
		await running.promise;
		const blocked = payload(await h.call({ tasks: [write] }));
		let returned = false;
		const cancellation = h.call({ batchId: blocked.activeBatchId, cancel: true }).then((value: any) => { returned = true; return value; });
		await until(() => aborted);
		assert.equal(returned, false);
		assert.equal(payload(await h.call({ tasks: [write] })).activeBatchId, blocked.activeBatchId);
		cleanup.resolve();
		const done = payload(await cancellation);
		assert.ok(isFinishedPayload(done));
		assert.ok(done.result.results.every((item: any) => item.status === "failed"));
		assert.ok(isFinishedPayload(payload(await first)));
		assert.ok(isFinishedPayload(payload(await h.call({ tasks: [write] }))));
		assert.equal(starts, 2);
	} finally { cleanup.resolve(); await h.close(); }
});

for (const mode of ["initial", "continue", "pre-continue"] as const) {
	test(`${mode} invocation abort cancels and awaits cleanup`, async () => {
		const running = deferred(), cleanup = deferred();
		let aborted = false;
		const h = harness(async (_task, _config, _warnings, _ctx, signal) => {
			running.resolve();
			await new Promise<void>((resolve) => signal!.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
			await cleanup.promise; return complete;
		});
		try {
			const controller = new AbortController();
			const first = h.call({ tasks: [task] }, mode === "initial" ? controller.signal : undefined);
			await running.promise;
			let invocation = first;
			if (mode !== "initial") {
				const blocked = payload(await h.call({ tasks: [task] }));
				if (mode === "pre-continue") controller.abort();
				invocation = h.call({ batchId: blocked.activeBatchId }, controller.signal);
			}
			let returned = false;
			void invocation.then(() => { returned = true; });
			controller.abort(); await until(() => aborted);
			assert.equal(returned, false);
			cleanup.resolve();
			const done = payload(await invocation);
			assert.ok(isFinishedPayload(done));
			assert.equal(done.result.results[0].execution.cancelled, true);
			await first;
		} finally { cleanup.resolve(); await h.close(); }
	});
}

test("one invalid directory scope rejects the entire batch before routing or subprocess execution", async (t) => {
	let starts = 0;
	const h = completingHarness(t, async () => { starts++; return complete; });
	const result = payload(await h.call({ tasks: [
		{ mode: "executor", preset: "normal", sessionMode: "fork", objective: "backend", allowedPaths: ["extensions/worker"] },
		{ mode: "executor", preset: "normal", sessionMode: "fork", objective: "frontend", allowedPaths: ["README.md"] },
	] }));
	assert.equal(result.status, "failed");
	assert.match(result.validation_errors[0].errors[0], /extensions\/worker\/\*\*/);
	assert.deepEqual(result.validation_errors[1].errors, []);
	assert.equal(h.loads(), 0);
	assert.equal(starts, 0);
	assert.ok(isFinishedPayload(payload(await h.call({ tasks: [{ mode: "executor", preset: "normal", sessionMode: "fork", objective: "valid", allowedPaths: ["README.md"] }] }))));
	assert.equal(starts, 1);
});


test("reentrant cancellation on enqueue saves queued and cancelled snapshots once each", async (t) => {
	const h = completingHarness(t, async () => complete);
	let cancellation: Promise<any> | undefined;
	const unsubscribe = h.session.subscribe(change => {
		if (change.type !== "batch") return;
		unsubscribe();
		cancellation = h.call({ batchId: change.batchId, cancel: true });
	});
	await h.call({ tasks: [task] });
	assert.equal(payload(await cancellation).status, "partial");
	assert.deepEqual(h.snapshots.map(s => s.tasks[0].phaseCode), ["queued", "cancelled"]);
});

test("a reentrant start during fork capture cannot admit two batches", async (t) => {
	const h = completingHarness(t, async () => complete);
	let nested!: Promise<any>;
	const ctx = { cwd: process.cwd(), sessionManager: { getBranch() {
		nested = h.call({ tasks: [task], background: true });
		return [];
	} } };
	const outer = await h.tools.get("worker").execute("outer", { tasks: [task] }, undefined, undefined, ctx);
	const { batchId } = payload(await nested);
	assert.equal(payload(outer).activeBatchId, batchId);
	assert.equal(payload(await h.call({ batchId })).status, "completed");
	assert.ok(h.snapshots.every(s => s.batchId === batchId));
});

test("background abort during admission and a concurrent takeover share one result", async (t) => {
	const h = completingHarness(t, async () => complete);
	const controller = new AbortController();
	let wait!: Promise<any>;
	const start = h.call({ tasks: [task], background: true }, controller.signal, ({ details }) => {
		wait = h.call({ batchId: details.batchId });
		controller.abort();
	});
	const results = (await Promise.all([start, wait])).map(payload);
	assert.deepEqual(results.map(r => r.status).sort(), ["already_collected", "partial"]);
	assert.equal(results.find(r => r.result).result.results[0].execution.termination_source, "invocation_abort");
});

test("a second start is rejected while the first still waits before completion", async () => {
	const finish = deferred();
	let starts = 0;
	const h = harness(async () => { starts++; await finish.promise; return complete; }, 1);
	try {
		let firstReturned = false;
		const first = h.call({ tasks: [task] }).then((value: any) => { firstReturned = true; return value; });
		const secondCall = h.call({ tasks: [task] });
		assert.equal(starts, 0, "admission is synchronous even before execution microtasks");
		const second = payload(await secondCall);
		assert.equal(second.status, "blocked");
		assert.ok(second.activeBatchId);
		assert.doesNotMatch(second.summary[0] + second.next_action, /\p{Script=Han}/u);
		assert.equal(firstReturned, false);
		await until(() => starts === 1);
		assert.equal(firstReturned, false);
		finish.resolve();
		assert.equal(payload(await first).batchId, second.activeBatchId);
		assert.ok(isFinishedPayload(payload(await h.call({ tasks: [task] }))));
	} finally { finish.resolve(); await h.close(); }
});


test("pre-aborted start admits no worker; completion  waits beyond 30 seconds", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const finish = deferred();
	let starts = 0;
	const h = harness(async () => { starts++; await finish.promise; return complete; });
	try {
		const controller = new AbortController(); controller.abort();
		await h.call({ tasks: [task] }, controller.signal);
		assert.equal(starts, 0);
		let returned = false;
		const invocation = h.call({ tasks: [task] }).then((value: any) => { returned = true; return value; });
		await Promise.resolve();
		t.mock.timers.tick(60_000);
		await Promise.resolve();
		assert.equal(returned, false);
		finish.resolve();
		assert.ok(isFinishedPayload(payload(await invocation)));
		assert.equal(starts, 1);
	} finally { finish.resolve(); await h.close(); t.mock.timers.reset(); }
});


test("session shutdown wakes an indefinite invocation only after cleanup completes", async () => {
	const running = deferred();
	const cleanup = deferred();
	let aborted = false;
	const h = harness(async (_task, _config, _warnings, _ctx, signal) => {
		running.resolve();
		await new Promise<void>((resolve) => signal!.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
		await cleanup.promise;
		return complete;
	});
	try {
		let returned = false;
		const invocation = h.call({ tasks: [task] }).then((value: any) => { returned = true; return value; });
		await running.promise;
		const closing = h.close();
		assert.equal(aborted, true);
		await Promise.resolve();
		assert.equal(returned, false);
		cleanup.resolve();
		await closing;
		assert.ok(isFinishedPayload(payload(await invocation)));
		await assert.rejects(h.call({ tasks: [task] }), /会话已关闭/);
	} finally { cleanup.resolve(); await h.close(); }
});


test("task timeout wakes an indefinite tool wait and returns cleanup-complete failure", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const running = deferred();
	const h = harness(async (_task, _config, _warnings, _ctx, signal) => {
		running.resolve();
		await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
		return complete;
	});
	try {
		const result = h.call({ tasks: [task] });
		await running.promise;
		t.mock.timers.tick(DEFAULT_OPTIONS.defaultTimeoutMs);
		const done = payload(await result);
		assert.ok(isFinishedPayload(done));
		assert.equal(done.result.results[0].failure.category, "timeout");
		assert.equal(done.result.results[0].execution.timed_out, true);
	} finally { await h.close(); t.mock.timers.reset(); }
});

const batchResultFixture = {
	status: "completed",
	execution: { requested_preset: "normal", resolved_preset: "normal", actual_model_id: "fixture/local", actual_thinking: "high", attempt: 1, warnings: [], usage: { input: 42, output: 17, cacheRead: 0, cacheWrite: 0, contextTokens: 59, turns: 1 } },
	failure: null,
	summary: ["保留中文、空格  和换行\n第二行", 'Quotes: "fixture", path: C:\\fixture'],
	changed_files: ["src/fixture.ts"],
	validation: [{ command: "fixture test", result: "passed", details: "2 checks" }],
	acceptance: [{ criterion: "preserve data", result: "passed", evidence: "fixture" }],
	findings: [{ severity: "info", file: "src/fixture.ts", location: "1", problem: "fixture only", evidence: "none", impact: "none", recommendation: "none", confidence: 1 }],
	risks: ["fixture risk"],
	out_of_scope: ["fixture exclusion"],
	recommended_next_action: ["Review actual diff."],
};

test("final tool text includes control metadata within its byte budget", async (t) => {
	const runtime = new WorkerRuntime(() => false);
	t.after(() => runtime.dispose());
	const batch = start(runtime, [writeTask("budget.ts")], async () => ({ status: "completed", summary: ["x".repeat(8100)] }));
	await runtime.wait(batch.id);
	batch.maxOutputBytes = 8192;
	// The result alone fits; only the counted envelope pushes it over budget.
	assert.ok(Buffer.byteLength(JSON.stringify({ status: "completed", results: [{ status: "completed", summary: ["x".repeat(8100)] }] })) < batch.maxOutputBytes);
	const response = batchResponse(batch);
	assert.ok(Buffer.byteLength(response.content[0].text) <= batch.maxOutputBytes);
	assert.equal(payload(response).batchId, batch.id);
	assert.equal(payload(response).result.truncated, true);
});

test("single and multi batch JSON is compact and preserves fields and detached UI details", async (t) => {
	t.mock.method(Date, "now", () => 1_700_000_000_000);
	const runtime = new WorkerRuntime(() => false);
	t.after(() => runtime.dispose());
	for (const count of [1, 2]) {
		const batch = start(runtime, Array.from({ length: count }, (_, i) => writeTask(`fixture${i}.ts`)), async () => structuredClone(batchResultFixture));
		await runtime.wait(batch.id);
		const { execution: _execution, ...visible } = batchResultFixture;
		const expectedPayload = {
			batchId: batch.id, status: "completed",
			result: { status: "completed", results: Array(count).fill(visible) },
		};
		const expectedDetails = { ...batchUiSnapshot(batch), payload: expectedPayload };
		const beforeUi = structuredClone(batch.ui);
		const result = batchResponse(batch);
		assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expectedPayload) }]);
		assert.ok(Buffer.byteLength(result.content[0].text) < Buffer.byteLength(JSON.stringify(expectedPayload, null, 2)));
		assert.deepEqual(result.details, expectedDetails);
		assert.deepEqual(batch.ui, beforeUi);
	}
});

test("model-facing results drop completed execution and empty lists", () => {
	const execution = { session_mode: "fork", resolved_preset: "normal", actual_model_id: "fixture/local", actual_thinking: "high", attempt: 1, usage: { input: 1, output: 2 }, exit_code: 0, timed_out: false, cancelled: false, warnings: [] as string[] };
	const base = { status: "completed", execution, summary: ["done"], changed_files: [] as string[], validation: [], acceptance: [], findings: [], risks: [], out_of_scope: [], recommended_next_action: [] };
	for (const mode of ["planner", "reviewer"]) {
		assert.deepEqual(modelVisibleResult(base, mode), { status: "completed", summary: ["done"] }, mode);
		// A read-only task's Git delta is the only evidence of an unexpected change: keep it.
		assert.deepEqual(modelVisibleResult({ ...base, changed_files: ["a.ts"] }, mode).changed_files, ["a.ts"]);
	}
	assert.deepEqual(modelVisibleResult(base, "executor"), { status: "completed", summary: ["done"], changed_files: [] });
	assert.deepEqual(modelVisibleResult({ ...base, changed_files: ["a.ts"] }, "executor").changed_files, ["a.ts"]);
	assert.deepEqual(modelVisibleResult({ ...base, execution: { ...execution, warnings: ["w"] } }, "planner").execution, { warnings: ["w"] });
	for (const status of ["blocked", "failed"]) {
		const failure = { category: "worker_failed", reason: "x", retryable: false, next_action: "inspect" };
		const visible = modelVisibleResult({ ...base, status, failure }, "executor");
		assert.deepEqual(visible.execution, execution, status);
		assert.deepEqual(visible.failure, failure);
		assert.equal("recommended_next_action" in visible, false);
	}
	const clipped = modelVisibleResult({ ...base, truncated: true, omitted: { findings: 2 } }, "planner");
	assert.deepEqual([clipped.status, clipped.truncated, clipped.omitted], ["completed", true, { findings: 2 }]);
	assert.deepEqual(base.execution, execution, "input is not mutated");
});

test("background dispatch returns only a running receipt, then the final report", async () => {
	const gate = deferred();
	const h = harness(async () => { await gate.promise; return complete; }, 1, { executor: { allowBackground: true } });
	try {
		const receipt = await h.call({ tasks: [writeTask("envelope.ts")], background: true });
		const { batchId } = receipt.details;
		assert.deepEqual(payload(receipt), { batchId, status: "running" });
		assert.deepEqual(receipt.details.payload, payload(receipt));
		assert.equal(receipt.details.tasks[0].status, "running");
		gate.resolve();
		const done = await h.call({ batchId });
		assert.deepEqual(payload(done), { batchId, status: "completed", result: { status: "completed", results: [{ ...complete, changed_files: [] }] } });
		assert.deepEqual(done.details.payload, payload(done));
		assert.equal(receipt.details.tasks[0].status, "running", "the receipt is detached");
	} finally { gate.resolve(); await h.close(); }
});

test("UI tasks keep model, thinking, preset, attempt and usage when the model copy drops execution", async (t) => {
	const usage = { input: 42, output: 17, cacheRead: 1, cacheWrite: 0, contextTokens: 59, turns: 1 };
	const h = completingHarness(t, async () => ({
		status: "completed", summary: ["done"], changed_files: [],
		execution: { session_mode: "fork", resolved_preset: "deep", resolved_model_id: "fixture/local", actual_model_id: "fixture/actual", actual_thinking: "xhigh", attempt: 1, usage, warnings: [] },
	}));
	const response = await h.call({ tasks: [task] });
	const ui = response.details.tasks[0];
	assert.deepEqual([ui.resolvedPreset, ui.modelId, ui.thinking, ui.attempt], ["deep", "fixture/actual", "xhigh", 1]);
	assert.deepEqual(ui.usage, usage);
	assert.equal(ui.result.execution.actual_model_id, "fixture/actual", "UI result keeps execution for history usage");
	assert.deepEqual(ui.result.changed_files, []);
	assert.deepEqual(payload(response).result.results[0], { status: "completed", summary: ["done"] });
	assert.deepEqual(response.details.payload, payload(response));
});

test("minimal byte compression keeps the model-facing pruning", () => {
	const long = { status: "completed", execution: { attempt: 1, warnings: [] }, summary: ["x".repeat(2000)], changed_files: [], findings: Array.from({ length: 10 }, () => "y".repeat(500)) };
	const serialized = serializePayload({ status: "completed", results: [long] }, 3000, (result) => modelVisibleResult(result, "planner"));
	const [item] = JSON.parse(serialized.text).results;
	assert.equal(JSON.parse(serialized.text).truncated, true);
	assert.equal(item.truncated, true);
	for (const key of ["execution", "changed_files", "validation", "risks"]) assert.equal(key in item, false, key);
});
