import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerEventProgress } from "./event-progress.ts";

test("JSON message_update counts full deltas and cumulative usage until authoritative message_end", () => {
	const progress = createWorkerEventProgress([], () => {});
	const update = (type: string, delta: string, output: number) => progress.record({
		type: "message_update", usage: { input: 30, output, cacheRead: 7, cacheWrite: 0, totalTokens: 37 + output },
		assistantMessageEvent: { type, contentIndex: 0, delta },
	});
	update("thinking_delta", "x".repeat(4000), 0);
	update("text_delta", "y".repeat(2000), 0);
	assert.equal(progress.snapshot().usage.output, 1500);
	assert.equal(progress.snapshot().usage.input, 30);
	update("text_delta", "z", 1700);
	assert.equal(progress.snapshot().usage.output, 1700);
	progress.record({ type: "message_end", message: { role: "assistant", content: [], usage: { input: 28, output: 1234, cacheRead: 0, totalTokens: 1262 } } });
	assert.equal(progress.snapshot().usage.output, 1234);
	assert.equal(progress.snapshot().usage.cacheRead, 0);
	update("text_delta", "next", 0);
	assert.equal(progress.snapshot().usage.output, 1235);
});

test("lastInput is the latest completed call's full input, not cumulative or streaming", () => {
	const progress = createWorkerEventProgress([], () => {});
	const end = (usage: any) => progress.record({ type: "message_end", message: { role: "assistant", content: [], usage } });
	assert.equal(progress.snapshot().usage.lastInput, undefined);
	end({ input: 4, output: 289, cacheRead: 2893, cacheWrite: 11703, totalTokens: 14889 });
	assert.equal(progress.snapshot().usage.lastInput, 14600);
	end({ input: 2, output: 427, cacheRead: 120000, cacheWrite: 4877, totalTokens: 125306 });
	let usage = progress.snapshot().usage;
	assert.equal(usage.lastInput, 124879);
	assert.equal(usage.input, 6);
	assert.equal(usage.cacheRead, 122893);
	progress.record({ type: "message_update", usage: { input: 1, output: 5, cacheRead: 200000, cacheWrite: 0, totalTokens: 200006 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } });
	assert.equal(progress.snapshot().usage.lastInput, 124879);
	// Missing per-call usage must not keep presenting an older call as the latest one.
	progress.record({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
	usage = progress.snapshot().usage;
	assert.equal(usage.lastInput, undefined);
	assert.equal(usage.turns, 3);
});

test("run-wide usage without a per-call total does not set lastInput", () => {
	const progress = createWorkerEventProgress([], () => {});
	progress.record({ type: "message_end", message: { role: "assistant", content: [], usage: { input: 900, output: 30, cacheRead: 4000, cacheWrite: 0, totalTokens: 0 } } });
	const usage = progress.snapshot().usage;
	assert.equal(usage.lastInput, undefined);
	assert.equal(usage.input, 900);
	assert.equal(usage.cacheRead, 4000);
});
