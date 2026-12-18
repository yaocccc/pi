import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import persistentReasoning from "./index.ts";
import type { Item } from "./protocol.ts";

// Never read the user's Codex catalog: an empty CODEX_HOME has none.
const home = mkdtempSync(join(tmpdir(), "persistent-reasoning-"));
process.env.CODEX_HOME = home;
test.after(() => rmSync(home, { recursive: true, force: true }));
const id = "gpt-6.3-astra";
const deadline = { type: "reasoning_deadline", id: "rd_1", deadline: "2027-01-01T00:00:00Z", reason: "activated" };
const timing = [deadline, { type: "current_time_reminder", id: "ctr_1", current_time: "2026-12-31T00:00:00Z" },
	{ type: "clock_call", id: "cc_1", call_id: "clock" }, { type: "clock_call_output", id: "cco_1", call_id: "clock", output: "now" }];
const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque", summary: [] };
const commentary = { type: "message", role: "assistant", id: "msg_1", phase: "commentary", content: [] };
const call = { type: "function_call", id: "fc_1", call_id: "c1", name: "read", arguments: '{ "path": "x" }' };
const result = { type: "function_call_output", call_id: "c1", output: "packed by SoL-Pi" };
const user = { role: "user", content: "task" };

function fixture(provider = "openai", branch: Item[] = [], session = "main") {
	const handlers = new Map<string, (event: Item, ctx: Item) => any>();
	persistentReasoning({ on: (name: string, fn: any) => handlers.set(name, fn) } as unknown as ExtensionAPI);
	const ctx = {
		model: { id, provider, api: `${provider}-responses`, baseUrl: "https://chatgpt.com/backend-api", reasoning: true, thinkingLevelMap: { max: "max" } },
		thinkingLevel: "max", sessionManager: { getBranch: () => branch, getSessionId: () => session },
	};
	const emit = (name: string, event: Item = {}) => handlers.get(name)!({ type: name, ...event }, ctx);
	const stream = (data: Item) => emit("provider_stream_event", { provider, model: id, data });
	function request(input: Item[], body: Item = {}) {
		emit("context_with_system");
		return emit("before_provider_request", { payload: { model: ctx.model.id, input, ...body } });
	}
	function end(stopReason = "toolUse", responseId = "resp_1") {
		const message = { role: "assistant", model: id, provider, responseId, stopReason,
			content: [{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoning) }] };
		const replacement = emit("message_end", { message });
		branch.push({ type: "message", message: replacement?.message ?? message });
		return replacement;
	}
	return { ctx, emit, stream, request, end, branch };
}

test("Codex max stays native without a trusted catalog: no hosted clock, persistent settings or replay metadata", () => {
	const f = fixture("openai-codex");
	const body = { reasoning: { effort: "max" }, tools: [{ type: "function", name: "read" }] };
	const original = structuredClone(body);
	assert.equal(f.request([user], body), undefined);
	assert.deepEqual(body, original);
	assert.equal(f.emit("cache_warming_decision"), undefined);
	f.stream({ type: "response.completed", response: { output: [call] } });
	assert.equal(f.end(), undefined);
});

test("OpenAI max rewrites effort, not other tools, settings or input", () => {
	const f = fixture();
	const tool = { type: "function", name: "read" };
	const body = { reasoning: { effort: "medium", summary: "auto" }, service_tier: "priority", tools: [tool, { type: "clock" }], include: ["other"] };
	const input = [{ type: "configuration_update", reasoning: { effort: "max" } }, user];
	const request = f.request(input, body);
	assert.deepEqual(request.reasoning, { summary: "auto", experimental: { persistent: { deadline: "24h" } } });
	assert.deepEqual(request.tools, [tool, { type: "clock" }]);
	assert.deepEqual(request.input, [user]);
	assert.equal(request.store, false);
	assert.equal(request.service_tier, "priority");
	assert.deepEqual(request.include, ["other", "reasoning.encrypted_content"]);
	assert.equal(input.length, 2);
	assert.equal(body.reasoning.effort, "medium");
	assert.deepEqual(f.emit("cache_warming_decision"), { action: "stop" });
	assert.equal(f.emit("before_provider_request", { payload: { model: id, input } }), undefined);
});

test("non-max, other models/routes, background calls and ordinary cache warming are untouched", () => {
	const f = fixture();
	assert.equal(f.emit("before_provider_request", { payload: { model: id, input: [user] } }), undefined);
	f.ctx.thinkingLevel = "xhigh";
	assert.equal(f.request([user]), undefined);
	assert.equal(f.emit("cache_warming_decision"), undefined);
	for (const override of [{ id: "gpt-6.2-astra" }, { api: "openai-completions" }, { provider: "custom" }, { thinkingLevelMap: {} }]) {
		const other = fixture();
		Object.assign(other.ctx.model, override);
		assert.equal(other.request([user]), undefined);
	}
});

test("restart replays ordered terminal output, exact tool arguments and the current packed result, without duplicating encrypted blocks", () => {
	const f = fixture();
	f.request([user]);
	f.stream({ type: "response.output_item.done", output_index: 1, item: { ...reasoning, encrypted_content: undefined } });
	const output = [deadline, reasoning, ...timing.slice(1), commentary, call];
	f.stream({ type: "response.done", response: { id: "resp_1", output: Object.freeze(output) } });
	f.stream({ type: "response.output_item.done", output_index: 1, item: commentary });
	f.end();
	const serialized = JSON.stringify(f.branch);
	assert.equal(serialized.match(/opaque/g)?.length, 1);
	const restored = fixture("openai", JSON.parse(serialized));
	const native = [user, reasoning, { ...commentary, phase: undefined }, { ...call, arguments: '{"path":"x"}' }, result];
	assert.deepEqual(restored.request(native).input, [user, ...output, result]);
	assert.deepEqual(fixture("openai", f.branch, "fork").request(native).input, native);
	assert.equal(fixture("openai-codex", f.branch).request(native), undefined);
});

test("sparse stream indexes replay in numeric order without holes or invalid items", () => {
	const f = fixture();
	f.request([user]);
	const done = (item: Item, output_index?: unknown) => f.stream({ type: "response.output_item.done", output_index, item });
	for (const index of [-1, 1.5, "0", "length", Number.MAX_SAFE_INTEGER + 1]) done(commentary, index);
	done(commentary, Number.MAX_SAFE_INTEGER);
	done(timing[1], 1_000_000_000);
	done(deadline, 2);
	done(reasoning, Number.MAX_SAFE_INTEGER);
	done(call);
	f.emit("provider_stream_event", { provider: "openai-codex", model: id, data: { type: "response.output_item.done", item: commentary } });
	f.end();
	assert.deepEqual(f.request([user, call, result]).input, [user, deadline, timing[1], reasoning, call, result]);
	f.stream({ type: "response.created", response: { id: "other" } });
	assert.equal(f.end(), undefined);
});

test("rolling compaction retains the original timer and reasoning, not summarized tool traffic or a completed task", () => {
	const f = fixture();
	f.request([user]);
	f.stream({ type: "response.completed", response: { output: [...timing, reasoning, call] } });
	f.end();
	const call2 = { ...call, id: "fc_2", call_id: "c2" };
	const result2 = { ...result, call_id: "c2" };
	const second = { ...reasoning, id: "rs_2", encrypted_content: "next" };
	f.request([user, reasoning, call, result]);
	f.stream({ type: "response.output_item.done", output_index: 1, item: call2 });
	f.stream({ type: "response.output_item.done", output_index: 0, item: second });
	f.end();
	const summary = { role: "user", content: "summary" };
	f.branch.push({ type: "compaction" });
	assert.deepEqual(f.request([summary, second, call2, result2]).input, [summary, ...timing, reasoning, second, call2, result2]);
	f.branch.push({ type: "compaction" });
	const resumed = fixture("openai", structuredClone(f.branch));
	assert.deepEqual(resumed.request([summary]).input, [summary, ...timing, reasoning, second]);
	resumed.stream({ type: "response.completed", response: { output: [{ ...commentary, phase: "final_answer" }] } });
	resumed.end("stop");
	assert.deepEqual(resumed.request([summary, user]).input, [summary, user]);
});

test("interrupted streams keep timing but not pending calls; a replacement stream resets partial output and expiry never renews", () => {
	const f = fixture();
	f.request([user]);
	for (const item of [deadline, call]) f.stream({ type: "response.output_item.done", item });
	f.end("error");
	assert.deepEqual(f.request([user]).input, [user, deadline]);
	f.stream({ type: "response.output_item.done", item: { ...deadline, id: "discard" } });
	f.stream({ type: "response.created", response: { id: "resp_2" } });
	f.stream({ type: "response.incomplete", response: { id: "resp_2", incomplete_details: { reason: "reasoning_deadline_exceeded" } } });
	assert.equal(f.end("error", "resp_2").message.stopReason, "error");
	assert.deepEqual(f.request([user]).input, [user, deadline]);
});
