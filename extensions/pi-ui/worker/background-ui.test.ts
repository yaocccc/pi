import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createEventBus, type Theme } from "@earendil-works/pi-coding-agent";
import workerExtension, { batchResponse } from "../../worker/index.ts";
import { WorkerRuntime } from "../../worker/runtime.ts";
import { start, task, until } from "../../worker/fixtures/helpers.ts";
import { DEFAULT_OPTIONS } from "../../worker/config.ts";
import type { executeTask } from "../../worker/process.ts";
import { renderWorkerDetails } from "./ui.ts";
import { registerWorkerUI } from "./index.ts";
import { getWorkerRenderSnapshot } from "./presentation.ts";
const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
const secret = (name: string) => `${name}=${name}-fixture-hidden`;
const complete = { status: "completed", summary: ["done"] };

function harness(execute: typeof executeTask, adapterFirst = false) {
	const tools = new Map<string, any>();
	const handlers = new Map<string, any>();
	const commands = new Map<string, any>();
	const usage: any[] = [];
	const branch: any[] = [];
	const eventHandlers = createEventBus();
	const resolvers: any[] = [];
	const oldMode = process.env.PI_WORKER_MODE;
	delete process.env.PI_WORKER_MODE;
	const preset = { model: "fixture/local", thinking: "high" as const };
	try {
		const pi = {
			on: (event: string, fn: any) => { const previous = handlers.get(event); handlers.set(event, previous ? async (...args: any[]) => { await previous(...args); return fn(...args); } : fn); },
			registerTool: (tool: any) => { for (const resolver of resolvers) Object.assign(tool, resolver(tool.name, () => undefined)); tools.set(tool.name, tool); },
			registerToolRenderer: (resolver: any) => { resolvers.push(resolver); for (const tool of tools.values()) Object.assign(tool, resolver(tool.name, () => undefined)); },
			registerCommand: (name: string, value: any) => commands.set(name, value),
			events: { on: eventHandlers.on, emit: (name: string, item: any) => { usage.push(item); eventHandlers.emit(name, item); } },
			appendEntry: (customType: string, data: any) => branch.push({ type: "custom", customType, data }),
			sendMessage: () => { throw new Error("must not inject messages"); },
		};
		if (adapterFirst) registerWorkerUI(pi as any);
		workerExtension(pi as any, { executeTask: execute, loadRoutingConfig: () => ({ config: { ...DEFAULT_OPTIONS, normal: preset, deep: preset, overrides: { executor: { allowBackground: true } } }, warnings: [], path: "fixture" }) });
		if (!adapterFirst) registerWorkerUI(pi as any);
	} finally {
		if (oldMode === undefined) delete process.env.PI_WORKER_MODE; else process.env.PI_WORKER_MODE = oldMode;
	}
	const ctx = { sessionManager: { getBranch: () => branch }, cwd: process.cwd(), hasUI: true, mode: "tui", ui: new Proxy({}, { get() { throw new Error("no widget/footer/custom UI allowed"); } }) };
	return { tools, handlers, commands, usage, ctx, branch, eventHandlers };
}

test("/worker_stop works while idle and reports success only after cleanup", async () => {
	let release!: () => void;
	const cleanup = new Promise<void>(resolve => { release = resolve; });
	let active!: AbortSignal;
	const h = harness(async (_, _config, _warnings, _ctx, signal) => {
		active = signal!;
		await cleanup;
		return complete;
	}, true);
	const notices: string[] = [];
	const ctx = { ...h.ctx, isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (message: string) => notices.push(message) } };
	const stop = () => h.commands.get("worker_stop").handler("", ctx);
	await h.handlers.get("session_start")({}, ctx);
	try {
		const tool = h.tools.get("worker");
		const result = await tool.execute("origin", { background: true, tasks: [task("src.ts")] }, undefined, undefined, ctx);
		const stopping = stop();
		assert.equal(active.aborted, true);
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.deepEqual(notices, []);
		release();
		await stopping;
		await stop();
		assert.deepEqual(notices, ["后台 Worker 已停止。", "没有正在运行的后台 Worker。"]);
		const done = await tool.execute("collect", { batchId: result.details.batchId }, undefined, undefined, ctx);
		assert.equal(done.details.tasks[0].phaseCode, "cancelled");
	} finally { release(); await h.handlers.get("session_shutdown")({}); }
});

test("adapter can load before Worker and freezes final cleanup state rather than pre-shutdown state", async () => {
	let running = false;
	const h = harness(async (_task, _config, _warnings, _ctx, signal) => {
		running = true;
		await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
		return complete;
	}, true);
	await h.handlers.get("session_start")({}, h.ctx);
	const tool = h.tools.get("worker");
	const args = { tasks: [{ mode: "planner", preset: "normal", sessionMode: "fork", objective: "cancel via shutdown" }] };
	const context = { toolCallId: "owner", args, state: {}, invalidate() {} };
	const execution = tool.execute("owner", args, undefined, (result: any) => tool.renderResult(result, {}, theme, context), h.ctx);
	try {
		await until(() => running);
		await h.handlers.get("session_shutdown")({});
		const result = await execution;
		assert.ok(getWorkerRenderSnapshot(context.state)?.finishedAt);
		assert.equal(getWorkerRenderSnapshot(context.state)?.tasks[0].status, result.details.tasks[0].status);
		assert.equal(result.details.tasks[0].status, "failed");
	} finally { await h.handlers.get("session_shutdown")({}); }
});

test("RPC follows the original background card without rendering, coalesces updates and sends one final snapshot", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let release!: () => void;
	const hold = new Promise<void>((resolve) => { release = resolve; });
	let progress!: NonNullable<Parameters<typeof executeTask>[5]>;
	const h = harness(async (_, _config, _warnings, _ctx, _signal, update) => {
		progress = update!;
		await hold;
		return complete;
	}, true);
	const notices: string[] = [];
	const ctx = { ...h.ctx, mode: "rpc", isIdle: () => false, ui: { notify: (message: string) => notices.push(message) } };
	await h.handlers.get("session_start")({}, ctx);
	try {
		const tool = h.tools.get("worker");
		const args = { background: true, tasks: [{ mode: "planner", preset: "normal", sessionMode: "new", objective: "inspect" }] };
		const result = await tool.execute("origin", args, undefined, undefined, ctx);
		const { batchId } = result.details;
		const end = h.handlers.get("tool_execution_end");
		const event = { toolName: "worker", toolCallId: "origin", result };
		await end(event, ctx);
		await end({ ...event, toolCallId: "continuation" }, ctx);
		t.mock.timers.tick(200);
		assert.equal(notices.length, 0, "initial result already carries the first revision");
		const transcript = { version: 1 as const, id: "recording" };
		const usage = { input: 15, output: 6, cacheRead: 0, cacheWrite: 0, contextTokens: 21, turns: 1 };
		progress({ phase: "first" });
		progress({ phase: secret("api_key"), transcript, usage });
		t.mock.timers.tick(200);
		assert.equal(notices.length, 1);
		assert.match(notices[0], /^pi-goui:event:v1:/);
		assert.doesNotMatch(notices[0], /fixture-hidden/);
		const { name, data } = JSON.parse(notices[0].slice("pi-goui:event:v1:".length));
		assert.equal(name, "tool.snapshot");
		assert.equal(data.toolCallId, "origin");
		assert.equal(data.toolName, "worker");
		assert.equal(data.details.batchId, batchId);
		assert.deepEqual(data.details.tasks[0].transcript, transcript);
		assert.deepEqual(data.details.tasks[0].usage, usage);
		release();
		await new Promise<void>((resolve) => setImmediate(resolve)); // Finish with no tool invocation waiting.
		t.mock.timers.tick(200);
		assert.equal(notices.length, 2);
		const final = JSON.parse(notices[1].slice("pi-goui:event:v1:".length)).data.details;
		assert.ok(final.finishedAt && final.revision > data.details.revision);
		assert.equal(final.tasks[0].result.status, "completed");
		// A very fast batch may finish before Pi emits the initial tool_execution_end.
		const next = await tool.execute("next", args, undefined, undefined, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		t.mock.timers.tick(200);
		assert.equal(notices.length, 2);
		await end({ ...event, toolCallId: "next", result: next }, ctx);
		t.mock.timers.tick(200);
		assert.equal(notices.length, 3);
		const caughtUp = JSON.parse(notices[2].slice("pi-goui:event:v1:".length)).data;
		assert.equal(caughtUp.toolCallId, "next");
		assert.ok(caughtUp.details.finishedAt);
	} finally { release(); await h.handlers.get("session_shutdown")({}); }
});

for (const lifecycle of ["session_tree", "session_shutdown"]) test(`RPC drops pending background snapshots on ${lifecycle}`, async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const h = harness(async (_, _config, _warnings, _ctx, signal) => {
		await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
		return complete;
	});
	const notices: string[] = [];
	const ctx = { ...h.ctx, mode: "rpc", isIdle: () => false, ui: { notify: (message: string) => notices.push(message) } };
	await h.handlers.get("session_start")({}, ctx);
	const result = await h.tools.get("worker").execute("origin", { background: true, tasks: [task("src.ts")] }, undefined, undefined, ctx);
	await h.handlers.get("tool_execution_end")({ toolName: "worker", toolCallId: "origin", result }, ctx);
	await h.handlers.get(lifecycle)({}, ctx);
	t.mock.timers.tick(200);
	assert.deepEqual(notices, []);
});

test("worker discovers its bundled orchestration skill", async () => {
	const h = harness(async () => complete);
	const resources = await h.handlers.get("resources_discover")();
	assert.deepEqual(resources, {
		skillPaths: [fileURLToPath(new URL("../../worker/SKILL.md", import.meta.url))],
	});
	const { readFile } = await import("node:fs/promises");
	assert.match(await readFile(resources.skillPaths[0], "utf8"), /^name: worker-orchestration$/m);
});

// Exercise the installed Pi implementation, not a mock that assumes invalidate
// works after execute. Resolve relative to the public package, without patching it.
async function piToolComponent() {
	const root = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
	const { initTheme } = await import(pathToFileURL(join(root, "modes/interactive/theme/theme.js")).href);
	initTheme("dark", false);
	return (await import(pathToFileURL(join(root, "modes/interactive/components/tool-execution.js")).href)).ToolExecutionComponent;
}


test("original Pi card receives progress until completion and continuations remain hidden", async () => {
	let release!: () => void, ready = false;
	const hold = new Promise<void>((resolve) => { release = resolve; });
	const h = harness(async (_task, _config, _warnings, _ctx, _signal, progress) => {
		progress?.({ status: "running", phase: "运行", usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, contextTokens: 30, turns: 1 } });
		ready = true; await hold;
		return { ...complete, execution: { usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, contextTokens: 30, turns: 1 } } };
	});
	await h.handlers.get("session_start")({}, h.ctx);
	try {
		const tool = h.tools.get("worker");
		const args = { tasks: [{ mode: "planner", preset: "normal", sessionMode: "fork", objective: "live task" }] };
		const Component = await piToolComponent();
		const row = new Component("worker", "owner", args, {}, tool, { requestRender() {} }, process.cwd());
		row.markExecutionStarted(); row.setArgsComplete();
		let details: any;
		const first = tool.execute("owner", args, undefined, (value: any) => { details = value.details; row.updateResult(value, true); }, h.ctx);
		await until(() => ready);
		assert.match(stripTerminalSequences(row.render(160).join("\n")), /live task/);
		assert.equal(details.tasks[0].status, "running");
		assert.ok(h.usage.length > 0);
		const invalid = { batchId: details.batchId, cancel: false };
		await assert.rejects(tool.execute("invalid", invalid, undefined, undefined, h.ctx), /Invalid worker input/);
		await until(() => /控制错误/.test(stripTerminalSequences(row.render(160).join("\n"))));
		const hidden = new Component("worker", "invalid", invalid, {}, tool, { requestRender() {} }, process.cwd());
		hidden.updateResult({ content: [{ type: "text", text: "参数错误" }], isError: true }, false);
		assert.deepEqual(hidden.render(80), []);
		release();
		const result = await first; row.updateResult(result, false);
		assert.equal(result.details.tasks[0].status, "completed");
		const before = structuredClone(result.details);
		for (const expanded of [false, true]) {
			const render = (value: any) => tool.renderResult(value, { expanded, isPartial: false }, theme).render(160);
			const normal = render(result);
			assert.ok(normal.length > 0);
			assert.deepEqual(render({ details: result.details, get content() { throw new Error("UI must not read JSON content"); } }), normal);
		}
		assert.deepEqual(result.details, before, "rendering must not mutate details");
		const followup = new Component("worker", "continue", {}, {}, tool, { requestRender() {} }, process.cwd());
		assert.deepEqual(followup.render(80), []);
		const continuation = { batchId: details.batchId };
		followup.updateArgs(continuation);
		followup.markExecutionStarted();
		assert.deepEqual(followup.render(80), []);
		const continued = await tool.execute("continue", continuation, undefined, undefined, h.ctx);
		followup.updateResult(continued, false);
		assert.deepEqual(followup.render(80), []);
		followup.setExpanded(true);
		assert.deepEqual(followup.render(80), []);
		assert.ok(h.branch.length > 0, "progress and completion snapshots persist");
	} finally { release(); await h.handlers.get("session_shutdown")({}); }
});

test("snapshots are detached and redact secrets while preserving routing IDs outside compression", async () => {
	const runtime = new WorkerRuntime(() => false);
	const batch = start(runtime, [task("a.ts")], async () => ({ status: "completed", summary: ["long".repeat(5_000)] }));
	batch.maxOutputBytes = 256;
	batch.ui.originToolCallId = "origin-" + "a".repeat(100);
	batch.ui.controlErrors = [{ toolCallId: "control-" + "b".repeat(100), message: secret("password") }];
	await runtime.wait(batch.id);
	const response = batchResponse(batch);
	const payload = JSON.parse(response.content[0].text);
	assert.equal(payload.result.truncated, true);
	assert.equal(payload.batchId, batch.id);
	assert.equal("tasks" in payload, false);
	assert.equal(response.details.tasks[0].result?.status, "completed");
	assert.equal(response.details.originToolCallId, batch.ui.originToolCallId);
	assert.equal(response.details.controlErrors![0].toolCallId, batch.ui.controlErrors[0].toolCallId);
	assert.doesNotMatch(JSON.stringify(response), /password-fixture-hidden/);
	batch.ui.tasks[0].objective = "changed later";
	assert.notEqual(response.details.tasks[0].objective, "changed later");
	await runtime.dispose();
});

test("static historical cards freeze elapsed time and rebuild with the current theme", async (t) => {
	const runtime = new WorkerRuntime(() => false);
	const batch = start(runtime, [task("history.ts")], async () => complete);
	await runtime.wait(batch.id);
	const details = batchResponse(batch).details;
	details.finishedAt = undefined;
	details.snapshotAt = 5_000;
	details.tasks[0].startedAt = 1_000;
	details.tasks[0].finishedAt = undefined;
	details.tasks[0].status = "running";
	t.mock.method(Date, "now", () => 60_000);
	const first = renderWorkerDetails(details, theme, { snapshot: true }).render(160).join("\n");
	t.mock.method(Date, "now", () => 120_000);
	const later = renderWorkerDetails(details, theme, { snapshot: true }).render(160).join("\n");
	assert.equal(first, later);
	assert.match(first, /4\.0s/);
	assert.doesNotMatch(first, /历史快照|Batch |执行中/);
	const alternate = { ...theme, fg: (_: string, text: string) => `<new>${text}</new>` } as Theme;
	assert.match(renderWorkerDetails(details, alternate, { snapshot: true }).render(160).join("\n"), /<new>/);
	await runtime.dispose();
});

test("native Worker rows fit narrow terminals and keep unknown batch errors visible", async () => {
	const Component = await piToolComponent();
	const h = harness(async () => complete);
	await h.handlers.get("session_start")({}, h.ctx);
	try {
		const tool = h.tools.get("worker");
		const row = (id: string, args: object) => new Component("worker", id, args, {}, tool, { requestRender() {} }, process.cwd());
		const args = { tasks: [{ mode: "planner", preset: "normal", sessionMode: "fork", objective: "宽度中文ABC" }] };
		const owner = row("owner", args);
		owner.markExecutionStarted();
		assert.match(stripTerminalSequences(owner.render(40).join("\n")), /Worker/);
		owner.updateResult(await tool.execute("owner", args, undefined, undefined, h.ctx), false);
		for (const expanded of [false, true]) {
			owner.setExpanded(expanded);
			for (const width of [1, 2, 3, 8, 20, 40]) {
				assert.ok(owner.render(width).every((line: string) => visibleWidth(line) <= width), `owner width ${width}`);
			}
			assert.match(stripTerminalSequences(owner.render(40).join("\n")), /宽度中文ABC/);
		}

		const unknown = row("unknown", { batchId: "unrecognized" });
		unknown.updateResult({ content: [{ type: "text", text: "unknown failure" }], isError: true }, false);
		assert.match(stripTerminalSequences(unknown.render(40).join("\n")), /unknown failure/);
	} finally { await h.handlers.get("session_shutdown")({}); }
});

test("history reload merges only the selected branch snapshot and rejects stale live control", async () => {
	const h = harness(async () => complete);
	await h.handlers.get("session_start")({}, h.ctx);
	try {
		const tool = h.tools.get("worker");
		const args = { tasks: [{ mode: "planner", preset: "normal", sessionMode: "fork", objective: "branch snapshot" }] };
		const result = await tool.execute("origin", args, undefined, undefined, h.ctx);
		const batchId = result.details.batchId;
		await h.handlers.get("session_start")({}, h.ctx);
		assert.match(tool.renderResult(result, {}, theme, { toolCallId: "origin", args, state: {}, invalidate() {} }).render(100).join("\n"), /branch snapshot/);
		await assert.rejects(tool.execute("stale", { batchId }, undefined, undefined, h.ctx), /过期/);
		const otherCtx = { ...h.ctx, sessionManager: { getBranch: () => [] } };
		await h.handlers.get("session_start")({}, otherCtx);
		const continuation = tool.renderResult({ content: [{ type: "text", text: "unrecognized" }] }, {}, theme, { toolCallId: "new", args: { batchId } });
		assert.match(continuation.render(100).join("\n"), /unrecognized/);
	} finally { await h.handlers.get("session_shutdown")({}); }
});
