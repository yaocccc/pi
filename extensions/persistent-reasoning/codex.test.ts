import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadPolicy } from "./codex.ts";
import persistentReasoning from "./index.ts";
import type { Item } from "./protocol.ts";

const id = "gpt-6.3-astra";
const entry = {
	slug: id,
	supported_reasoning_levels: [{ effort: "max" }, { effort: "persistent" }],
	model_messages: {
		persistent_instructions: "Keep going.",
		persistent_turn_budget: { instructions: "Use the budget.", deadline_template: "The task deadline is {{ deadline }}.", budget_seconds: 86400, refresh_interval_seconds: 43200 },
	},
};
const root = mkdtempSync(join(tmpdir(), "persistent-codex-"));
test.after(() => rmSync(root, { recursive: true, force: true }));
function catalog(models: unknown[]) {
	const home = mkdtempSync(join(root, "catalog-"));
	writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models }));
	return home;
}
// Never read the user's real ~/.codex.
process.env.CODEX_HOME = catalog([entry]);

const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque", summary: [] };
const call = { type: "function_call", id: "fc_1", call_id: "c1", name: "read", arguments: "{}" };
const result = { type: "function_call_output", call_id: "c1", output: "ok" };
const user = { role: "user", content: "task" };
const T0 = Date.UTC(2026, 11, 7, 14);

function fixture(branch: Item[] = [], session = "main", baseUrl = "https://chatgpt.com/backend-api") {
	const handlers = new Map<string, (event: Item, ctx: Item) => any>();
	persistentReasoning({ on: (name: string, fn: any) => handlers.set(name, fn) } as unknown as ExtensionAPI);
	const provider = "openai-codex";
	const ctx = {
		model: { id, provider, api: "openai-codex-responses", baseUrl, reasoning: true, thinkingLevelMap: { max: "max" } },
		thinkingLevel: "max", sessionManager: { getBranch: () => branch, getSessionId: () => session },
	};
	const emit = (name: string, event: Item = {}) => handlers.get(name)!({ type: name, ...event }, ctx);
	function request(input: Item[], body: Item = { reasoning: { effort: "max", summary: "auto" } }) {
		emit("context_with_system");
		return emit("before_provider_request", { payload: { model: id, input, ...body } });
	}
	function end(output: Item[], stopReason = "toolUse") {
		emit("provider_stream_event", { provider, model: id, data: { type: "response.completed", response: { id: "r", output } } });
		const message = { role: "assistant", model: id, provider, responseId: "r", stopReason, content: [] };
		const replacement = emit("message_end", { message });
		branch.push({ type: "message", message: replacement?.message ?? message });
		return replacement;
	}
	return { emit, request, end, branch };
}
const developer = (input: Item[]) => input.filter(item => item.role === "developer").map(item => item.content as string);
const deadlines = (input: Item[]) => developer(input).flatMap(text => text.match(/deadline is (\S+)\./)?.[1] ?? []);
const at = (t: TestContext, ms: number) => t.mock.timers.enable({ apis: ["Date"], now: ms });

test("catalog: exact Astra entry with persistent level, instructions and a deadline template", () => {
	assert.deepEqual(loadPolicy(), { instructions: "Keep going.", budget: "Use the budget.", template: "The task deadline is {{ deadline }}.", seconds: 86400 });
	const without = (patch: Item) => loadPolicy(catalog([{ ...entry, ...patch }]));
	assert.equal(without({ supported_reasoning_levels: [{ effort: "max" }] }), undefined);
	assert.equal(without({ slug: "gpt-6.3-astra-mini" }), undefined);
	assert.equal(without({ model_messages: { ...entry.model_messages, persistent_instructions: null } }), undefined);
	assert.equal(without({ model_messages: { ...entry.model_messages, persistent_turn_budget: { ...entry.model_messages.persistent_turn_budget, deadline_template: "soon" } } }), undefined);
	assert.equal(loadPolicy(root), undefined);
});

test("Codex max sends disabled effort with client guidance, no hosted clock or API persistent settings", (t) => {
	at(t, T0);
	const f = fixture();
	const tools = [{ type: "function", name: "read" }];
	const update = { type: "configuration_update", reasoning: { effort: "max" } };
	const body = f.request([user, update], { reasoning: { effort: "max", summary: "auto" }, tools });
	assert.deepEqual(body.reasoning, { effort: "disabled", summary: "auto" });
	assert.deepEqual(body.tools, tools);
	assert.equal(JSON.stringify(body).includes("clock"), false);
	assert.equal(JSON.stringify(body).includes("experimental"), false);
	assert.deepEqual(body.input.slice(0, 2), [user, { ...update, reasoning: { effort: "disabled" } }]);
	const [guidance, reminder] = developer(body.input);
	assert.match(guidance, /<persistent_mode>\nKeep going\.\n<\/persistent_mode>/);
	assert.match(guidance, /<developer_instructions>Use the budget\.<\/developer_instructions>\n\nThe task deadline is 2026-12-08T14:00:00Z\./);
	assert.equal(reminder, "<current_time_reminder>It is 2026-12-07T14:00:00Z.</current_time_reminder>");
	assert.deepEqual(f.emit("cache_warming_decision"), { action: "stop" });
});

test("an older effort never overrides the current persistent turn", () => {
	const body = fixture().request([user, { type: "configuration_update", reasoning: { effort: "xhigh" } }], { reasoning: { effort: "high" } });
	assert.equal(body.reasoning.effort, "disabled");
	assert.deepEqual(body.input.at(-3), { type: "configuration_update", reasoning: { effort: "disabled" } });
});

test("tool continuations keep the exact earlier input as a prefix and the original deadline", (t) => {
	at(t, T0);
	const f = fixture();
	const first = f.request([user]).input;
	f.end([reasoning, call]);
	t.mock.timers.setTime(T0 + 3_600_000);
	const second = f.request([user, reasoning, call, result]).input;
	assert.deepEqual(second.slice(0, first.length + 2), [...first, reasoning, call]);
	assert.deepEqual(second.slice(first.length + 2), [result, { role: "developer", content: "<current_time_reminder>It is 2026-12-07T15:00:00Z.</current_time_reminder>" }]);
	assert.deepEqual(deadlines(second), ["2026-12-08T14:00:00Z"]);
});

test("restart and rolling compaction keep the turn deadline; a final answer, fork or non-standard backend do not inherit it", (t) => {
	at(t, T0);
	const f = fixture();
	f.request([user]);
	f.end([reasoning, call]);
	const call2 = { ...call, id: "fc_2", call_id: "c2" };
	const reasoning2 = { ...reasoning, id: "rs_2" };
	t.mock.timers.setTime(T0 + 7_200_000);
	f.request([user, reasoning, call, result]);
	f.end([reasoning2, call2]);
	const restored = JSON.parse(JSON.stringify(f.branch));
	t.mock.timers.setTime(T0 + 30 * 3_600_000);
	const summary = { role: "user", content: "summary" };
	// The first request was summarized: guidance moves to the first surviving output.
	const compacted = fixture(restored).request([summary, reasoning2, call2, { ...result, call_id: "c2" }]).input;
	assert.equal(compacted[1].role, "developer");
	assert.deepEqual(deadlines(compacted), ["2026-12-08T14:00:00Z"]);
	assert.equal(developer(compacted).length, 3);
	// Everything summarized: the unfinished turn still gets its original deadline.
	const again = fixture(restored).request([summary]).input;
	assert.deepEqual(deadlines(again), ["2026-12-08T14:00:00Z"]);
	assert.deepEqual(deadlines(fixture(restored, "fork").request([summary]).input), ["2026-12-09T20:00:00Z"]);
	const done = fixture(restored);
	done.request([summary]);
	done.end([{ type: "message", id: "msg_1" }], "stop");
	assert.deepEqual(deadlines(done.request([summary, { role: "user", content: "next" }]).input), ["2026-12-09T20:00:00Z"]);
	assert.equal(fixture([], "main", "https://proxy.example/backend-api").request([user]), undefined);
});
