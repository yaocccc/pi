import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { backendInvocation, createBackendAdapter } from "./backends.ts";
import { DEFAULT_OPTIONS, resolveRoute, validateConfig } from "./config.ts";
import { createWorkerEventProgress } from "./event-progress.ts";
import { parseSettings } from "./api.ts";
import { executeTask } from "./process.ts";
import { saveWorkerSettings } from "./settings.ts";
import { context, settings, settingsFile } from "./test-helpers.ts";
import type { Route, RoutingConfig, WorkerBackend, WorkerTask } from "./types.ts";

const route = (backend: WorkerBackend, modelId: string): Route => ({ requestedPreset: "normal", resolvedPreset: "normal", backend, modelId, provider: backend, thinking: "low", routeReason: [] });
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const translateAll = (backend: WorkerBackend, records: unknown[]) => {
	const adapter = createBackendAdapter(route(backend, "gpt-test"))!;
	const events = [...records.flatMap((record) => adapter.translate(record)), ...adapter.flush()];
	const progress = createWorkerEventProgress([], () => {});
	for (const event of events) progress.record(event);
	return { events, ...progress.snapshot(), shape: events.map((event) => event.type === "message_end" ? `${event.message.role}:${event.message.stopReason ?? event.message.toolCallId}` : event.type === "message_start" ? "start" : `${event.type}:${event.toolCallId}`) };
};
const lastAssistant = (events: any[]) => events.filter((event) => event.type === "message_end" && event.message.role === "assistant").at(-1).message;

test("a route's backend selects the CLI; external routes skip pi's model registry", (t) => {
	const file = settingsFile(t);
	const task = (mode: WorkerTask["mode"]): WorkerTask => ({ mode, preset: "deep", sessionMode: "new", objective: "x" });
	const config: RoutingConfig = { ...settings(), deep: { backend: "codex", model: "gpt-test", thinking: "xhigh" }, overrides: { review: { deep: { backend: "claude", model: "opus[1m]", thinking: "max" } } } };
	assert.deepEqual(parseSettings(config), config);
	assert.deepEqual(validateConfig(config).config, config);
	// The fixture registry knows neither model: only the pi route is looked up there.
	assert.deepEqual(saveWorkerSettings(context(), config, file), config);
	assert.deepEqual({ ...resolveRoute(task("executor"), config, context()), routeReason: [] }, { ...route("codex", "gpt-test"), requestedPreset: "deep", resolvedPreset: "deep", thinking: "xhigh" });
	assert.equal(resolveRoute(task("review"), config, context()).backend, "claude");
	assert.equal(resolveRoute({ ...task("executor"), preset: "normal" }, config, context()).backend, "pi");
	assert.equal(resolveRoute({ ...task("executor"), preset: "normal" }, { ...config, normal: { ...config.normal, backend: "pi" } }, context()).modelId, "fixture/normal");

	// Each CLI has its own effort vocabulary, checked on save and again at dispatch.
	const off: RoutingConfig = { ...config, deep: { backend: "codex", model: "gpt-test", thinking: "off" } };
	assert.throws(() => saveWorkerSettings(context(), off, file), (error: any) => error.data.code === "thinking-unsupported" && error.data.field === "deep");
	assert.throws(() => resolveRoute(task("executor"), off, context()), /codex 后端不支持 thinking off/);
	// A model name is one CLI argument and must not be readable as an option.
	for (const deep of [{ backend: "codex", model: "--dangerous", thinking: "low" }, { backend: "claude", model: "two words", thinking: "low" }, { backend: "claude", model: "", thinking: "low" }, { backend: "gemini", model: "x", thinking: "low" }, { model: "gpt-test", thinking: "low" }]) {
		assert.throws(() => parseSettings({ ...settings(), deep }), (error: any) => error.data.code === "invalid-config" && error.data.field === "deep", JSON.stringify(deep));
		assert.throws(() => validateConfig({ ...settings(), deep } as any), /deep\.(model|backend)/, JSON.stringify(deep));
	}
});

test("read-only modes stay read-only on external CLIs; executor is unrestricted", () => {
	const task = (mode: WorkerTask["mode"]): WorkerTask => ({ mode, preset: "normal", sessionMode: "new", objective: "x" });
	const invoke = (backend: WorkerBackend, mode: WorkerTask["mode"]) => backendInvocation(route(backend, "m"), task(mode), "SYSTEM", "/tmp/system.md", "PROMPT");
	for (const mode of ["scout", "review", "advisor"] as const) {
		assert.equal(invoke("codex", mode).args.join(" ").includes("-s read-only"), true, mode);
		assert.equal(invoke("claude", mode).args.join(" ").includes("--disallowedTools Edit Write NotebookEdit"), true, mode);
	}
	assert.equal(invoke("codex", "executor").args.join(" ").includes("-s danger-full-access"), true);
	assert.equal(invoke("claude", "executor").args.includes("--disallowedTools"), false);
	const codex = invoke("codex", "scout"), claude = invoke("claude", "scout");
	assert.deepEqual([codex.command, ...codex.args.slice(0, 2)], ["codex", "exec", "--json"]);
	assert.deepEqual(codex.args.slice(-6), ["-m", "m", "-c", 'model_reasoning_effort="low"', "--", "SYSTEM\n\nPROMPT"]);
	assert.equal(claude.command, "claude");
	assert.deepEqual(claude.args.slice(-4), ["--append-system-prompt-file", "/tmp/system.md", "--", "PROMPT"]);
	assert.deepEqual(claude.args.slice(claude.args.indexOf("--model"), claude.args.indexOf("--model") + 4), ["--model", "m", "--effort", "low"]);
	assert.equal(createBackendAdapter(route("pi", "fixture/local")), undefined);
});

// Recorded from claude 2.1.339 (reduced to the fields read): a parallel tool call whose
// first result arrives before the message that requested it has finished streaming.
test("claude stream becomes pi events in pi order with the stream's exact usage", () => {
	const records = JSON.parse(fs.readFileSync(fixture("claude-stream.json"), "utf8"));
	const { events, shape, usage, toolCalls } = translateAll("claude", records);
	assert.deepEqual(shape, [
		"start", "assistant:toolUse", "tool_execution_start:toolu_2", "tool_execution_start:toolu_3", "tool_execution_end:toolu_2", "toolResult:toolu_2",
		"tool_execution_end:toolu_3", "toolResult:toolu_3",
		"start", "assistant:stop",
	]);
	const total = records.at(-1).usage;
	assert.deepEqual(usage, { input: total.input_tokens, output: total.output_tokens, cacheRead: total.cache_read_input_tokens, cacheWrite: total.cache_creation_input_tokens, contextTokens: 2 + 11 + 23100 + 2124, turns: 2, lastInput: 2 + 23100 + 2124 });
	assert.equal(toolCalls, 2);
	const first = events[1].message;
	assert.deepEqual(first.content.map((part: any) => [part.type, part.name, part.arguments?.command]), [["toolCall", "Bash", "cat a.txt"], ["toolCall", "Bash", "cat b.txt"]]);
	assert.deepEqual(events[4].result, { content: [{ type: "text", text: "hello" }] });
	assert.deepEqual([lastAssistant(events).provider, lastAssistant(events).model, lastAssistant(events).content], ["claude", "claude-fable-5-2", [{ type: "text", text: '{"status":"completed"}' }]]);
});

test("claude failures and interrupted streams still end in an assistant message", () => {
	const partial = { type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "text", text: "half" }], usage: { input_tokens: 5, output_tokens: 1 } } };
	const failed = translateAll("claude", [partial, { type: "result", subtype: "error_max_turns", is_error: true, result: "" }]);
	assert.equal(lastAssistant(failed.events).errorMessage, "Claude error_max_turns");
	assert.equal(lastAssistant(failed.events).stopReason, "error");
	// e.g. an expired login: no model message at all, only the result record.
	const refused = translateAll("claude", [{ type: "result", subtype: "success", is_error: true, result: "Invalid API key" }]);
	assert.equal(lastAssistant(refused.events).errorMessage, "Claude success: Invalid API key");
	// Killed mid-message: flush keeps what arrived; subagent traffic is never the task's own answer.
	const killed = translateAll("claude", [partial, { ...partial, parent_tool_use_id: "toolu_task", message: { id: "sub", content: [{ type: "text", text: "subagent" }] } }]);
	assert.deepEqual(lastAssistant(killed.events).content, [{ type: "text", text: "half" }]);
	assert.equal(killed.usage.input, 5);
	assert.deepEqual(translateAll("claude", ["text", null, { type: "unknown" }]).events, []);
});

test("codex items become one assistant turn per tool call, with run usage on the final answer", () => {
	const run = spawnSync(process.execPath, [fixture("codex-cli.mjs"), "probe"], { encoding: "utf8" });
	const { events, shape, usage, toolCalls } = translateAll("codex", run.stdout.trim().split("\n").map((line) => JSON.parse(line)));
	assert.deepEqual(shape, [
		"start", "assistant:toolUse", "tool_execution_start:item_1", "tool_execution_end:item_1", "toolResult:item_1",
		"start", "assistant:toolUse", "tool_execution_start:item_2", "tool_execution_end:item_2", "toolResult:item_2",
		"start", "assistant:stop", "start", "assistant:stop",
	]);
	assert.deepEqual(events[1].message.content, [{ type: "thinking", thinking: "**Reading the file**" }, { type: "toolCall", id: "item_1", name: "bash", arguments: { command: "bash -lc 'cat a.txt'" } }]);
	assert.deepEqual([events[3].result.content[0].text, events[3].isError, events[8].result.content[0].text], ["hello\n", false, "update a.txt"]);
	// cached_input_tokens is a share of input_tokens, not an addition to it.
	assert.deepEqual(usage, { input: 600, output: 50, cacheRead: 400, cacheWrite: 0, contextTokens: 0, turns: 4 });
	assert.equal(toolCalls, 2);
	assert.deepEqual(JSON.parse(lastAssistant(events).content[0].text).findings, ["probe"]);

	const failedCommand = translateAll("codex", [{ type: "item.completed", item: { id: "c", type: "command_execution", command: "false", aggregated_output: "", exit_code: 1, status: "failed" } }]);
	assert.equal(failedCommand.events.find((event) => event.type === "tool_execution_end")?.isError, true);
	// Recorded from codex-cli 0.153.2 with an expired login.
	const expired = "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.";
	const failed = translateAll("codex", [{ type: "thread.started", thread_id: "t" }, { type: "turn.started" }, { type: "error", message: expired }, { type: "turn.failed", error: { message: expired } }]);
	assert.deepEqual([lastAssistant(failed.events).stopReason, lastAssistant(failed.events).errorMessage], ["error", expired]);
});

test("an external task runs end to end; fork is reported as the new session it actually was", async (t) => {
	settingsFile(t);
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "worker-backend-"));
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "worker-backend-bin-"));
	const oldPath = process.env.PATH;
	t.after(() => { process.env.PATH = oldPath; fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(bin, { recursive: true, force: true }); });
	execFileSync("git", ["init", "-q"], { cwd });
	fs.writeFileSync(path.join(bin, "codex"), `#!${process.execPath}\nawait import(${JSON.stringify(fixture("codex-cli.mjs"))});\n`, { mode: 0o700 });
	process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
	const preset = { backend: "codex" as const, model: "gpt-test", thinking: "low" as const };
	const config: RoutingConfig = { ...DEFAULT_OPTIONS, normal: preset, deep: preset };
	// An external fork never reads the parent session.
	const sessionManager = new Proxy({}, { get: () => assert.fail("external fork read the parent session") });
	const ctx = { cwd, sessionManager, modelRegistry: { getAvailable: () => [] } } as any;
	const patches: any[] = [];
	const result = await executeTask({ mode: "scout", sessionMode: "fork", objective: "inspect", preset: "normal" }, config, [], ctx, undefined, (patch) => patches.push(patch));
	assert.equal(result.status, "completed", JSON.stringify(result.failure));
	assert.deepEqual(result.summary, ["fixture"]);
	assert.deepEqual(result.recommended_next_action, [], "no host placeholder when the child gives none");
	// The CLI was really launched read-only, and its contract names the session it got.
	assert.deepEqual(result.findings.slice(0, 6), ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only"]);
	assert.match(result.findings.at(-1), /^[^{]*只读[\s\S]*"mode":"scout","sessionMode":"new","objective":"inspect"/);
	assert.equal(result.execution.session_mode, "new");
	assert.equal(result.execution.resolved_model_id, "codex/gpt-test");
	assert.equal(result.execution.actual_model_id, "codex/gpt-test");
	assert.match(result.risks[0], /codex 后端不支持 fork.*未继承主会话上下文/);
	assert.ok(result.execution.route_reason.includes(result.risks[0]));
	assert.deepEqual({ ...result.execution.usage, turns: 0 }, { input: 600, output: 50, cacheRead: 400, cacheWrite: 0, contextTokens: 0, turns: 0 });
	assert.ok(patches.some((patch) => patch.modelId === "codex/gpt-test"));
	assert.ok(patches.some((patch) => patch.sessionMode === "new"));
	assert.equal(patches.filter((patch) => patch.toolCalls !== undefined).at(-1).toolCalls, 2);
	assert.equal(result.transcript.incomplete, undefined);
});

test("claude usage: null is empty and an output-only delta keeps input and cache counts", () => {
	const text = (id: string, usage: unknown) => ({ type: "assistant", message: { id, content: [{ type: "text", text: "x" }], usage } });
	const delta = (usage: unknown) => ({ type: "stream_event", event: { type: "message_delta", usage } });
	const stop = { type: "stream_event", event: { type: "message_stop" } };
	for (const records of [[text("a", null)], [text("a", null), delta(null), stop], [text("a", "bad"), delta({ output_tokens: 3 }), stop]]) {
		const { usage } = translateAll("claude", records);
		assert.equal(usage.input + usage.cacheRead + usage.cacheWrite, 0);
	}
	const merged = translateAll("claude", [text("a", { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 }), delta({ output_tokens: 30 }), stop]);
	assert.deepEqual(lastAssistant(merged.events).usage, { input: 2, output: 30, cacheRead: 100, cacheWrite: 50, totalTokens: 182 });
});

test("codex: an error after the answer fails a stream that ends without a terminal turn record", () => {
	const answer = { type: "item.completed", item: { id: "a", type: "agent_message", text: "{\"status\":\"completed\"}" } };
	const lost = translateAll("codex", [answer, { type: "error", message: "stream disconnected" }]);
	assert.deepEqual([lastAssistant(lost.events).stopReason, lastAssistant(lost.events).errorMessage], ["error", "stream disconnected"]);
	// A recovered transient error does not fail a completed turn.
	const recovered = translateAll("codex", [{ type: "error", message: "Reconnecting... 1/5" }, answer, { type: "turn.completed", usage: {} }]);
	assert.deepEqual([lastAssistant(recovered.events).stopReason, lastAssistant(recovered.events).errorMessage], ["stop", undefined]);
});

// Model-free stand-in CLI on PATH: a node script printing fixed records, run through executeTask.
async function runFakeCli(t: any, backend: "codex" | "claude", script: string, task: Partial<WorkerTask> = {}) {
	settingsFile(t);
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "worker-backend-"));
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "worker-backend-bin-"));
	const oldPath = process.env.PATH;
	t.after(() => { process.env.PATH = oldPath; fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(bin, { recursive: true, force: true }); });
	execFileSync("git", ["init", "-q"], { cwd });
	fs.writeFileSync(path.join(bin, backend), `#!${process.execPath}\nconst emit = (record) => console.log(JSON.stringify(record));\n${script}\n`, { mode: 0o700 });
	process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
	const preset = { backend, model: "m-test", thinking: "low" as const };
	const ctx = { cwd, sessionManager: { getBranch: () => [] }, modelRegistry: { getAvailable: () => [] } } as any;
	return executeTask({ mode: "scout", sessionMode: "new", objective: "inspect", preset: "normal", ...task }, { ...DEFAULT_OPTIONS, normal: preset, deep: preset }, [], ctx, undefined);
}
const ANSWER = JSON.stringify(JSON.stringify({ status: "completed", summary: ["ok"] }));
const CLAUDE_ANSWER = `emit({ type: "assistant", message: { id: "m", content: [{ type: "text", text: ${ANSWER} }], usage: null } }); emit({ type: "result", subtype: "success", is_error: false });`;

test("a close-time flush failure ends the task as a protocol failure instead of crashing", async (t) => {
	// A tool name the progress projection cannot render, left buffered until the process closes.
	const result = await runFakeCli(t, "claude", `emit({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "t1", name: 7, input: {} }] } });`);
	assert.equal(result.status, "failed");
	assert.match(result.failure.reason, /Worker 协议事件无效/);
	assert.deepEqual([result.transcript.incomplete, result.transcript.error], [true, "protocol_error"]);
});

test("a CLI that fails only on stderr reports a bounded stderr tail", async (t) => {
	const result = await runFakeCli(t, "claude", `process.stderr.write("noise ".repeat(1000) + "\\nOAuth token has expired. Please run /login\\n"); process.exit(1);`);
	assert.notEqual(result.status, "completed");
	assert.equal(result.failure.category, "process_exit");
	assert.match(result.failure.reason, /Worker 子进程异常退出 \[code=EXIT_1[^\]]*\]: [a-z ]*OAuth token has expired\. Please run \/login$/);
	assert.ok(Buffer.byteLength(result.failure.reason) < 600, result.failure.reason);
});

test("codex: an answer followed by an error and a bare end is a failure carrying the error", async (t) => {
	const result = await runFakeCli(t, "codex", `emit({ type: "turn.started" }); emit({ type: "item.completed", item: { id: "a", type: "agent_message", text: ${ANSWER} } }); emit({ type: "error", message: "stream disconnected before completion" });`);
	assert.equal(result.status, "failed");
	assert.match(result.failure.reason, /stream disconnected before completion/);
});

test("external results state the permissions the CLI did not enforce", async (t) => {
	const readOnly = await runFakeCli(t, "claude", CLAUDE_ANSWER, { mode: "review" });
	assert.equal(readOnly.status, "completed", JSON.stringify(readOnly.failure));
	assert.ok(readOnly.risks.some((risk: string) => /claude 后端只读模式仅禁用了编辑工具，Bash 未受限/.test(risk)), JSON.stringify(readOnly.risks));
	const executor = await runFakeCli(t, "codex", `await import(${JSON.stringify(fixture("codex-cli.mjs"))});`, { mode: "executor", allowedPaths: ["a.txt"] });
	assert.equal(executor.status, "completed", JSON.stringify(executor.failure));
	assert.ok(executor.risks.some((risk: string) => /codex 后端未强制 allowedPaths\/forbiddenPaths，实际修改以 changed_files 为准/.test(risk)), JSON.stringify(executor.risks));
	assert.ok(!executor.risks.some((risk: string) => /只读模式/.test(risk)));
});
