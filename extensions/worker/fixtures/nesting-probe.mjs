// Local stand-in for the Pi CLI. Load only the entry passed to -e and actually
// invoke its Worker tool to exercise the complete dispatch chain without a model.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createEventBus, ExtensionRunner, SessionManager } from "@earendil-works/pi-coding-agent";

const { loadExtensions } = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const entry = process.argv[process.argv.indexOf("-e") + 1];
const depth = Number(process.env.PI_WORKER_DEPTH);
const cwd = process.cwd();
const sessionManager = SessionManager.inMemory(cwd);
const loaded = await loadExtensions([entry], cwd, createEventBus());
assert.deepEqual(loaded.errors, []);
const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, sessionManager, undefined);
const [worker] = runner.getAllRegisteredTools();
const denied = await runner.emitToolCall({ type: "tool_call", toolCallId: "guard", toolName: "write", input: { path: "private.ts", content: "denied" } });
assert.equal(denied?.block, true);
assert.equal(worker?.definition.name, depth === 1 ? "worker" : undefined);
assert.equal(process.env.PI_WORKER_ALLOW_DELEGATION, depth === 1 ? "1" : "0");
assert.equal(process.env.PI_WORKER_PRESET, "normal");
if (depth === 2 && process.platform === "linux") {
	// The primary scheduler terminates the entire group headed by its first worker.
	const stat = fs.readFileSync("/proc/self/stat", "utf8");
	assert.equal(Number(stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[2]), process.ppid);
}
if (depth === 1) {
	const ctx = { cwd, sessionManager, modelRegistry: { getAvailable: () => [{ provider: "fixture", id: "normal", reasoning: true }] } };
	const tasks = [{ mode: "scout", preset: "normal", objective: "nested probe", sessionMode: "new" }];
	const call = async input => JSON.parse((await worker.definition.execute("probe", input, undefined, undefined, ctx)).content[0].text);
	const invalid = await call({ tasks: [{ ...tasks[0], mode: "executor", allowedPaths: ["private.ts"] }] });
	assert.match(invalid.validation_errors[0].errors[0], /只读/);
	// A grandchild would be the leaf, so it cannot be granted delegation.
	assert.equal((await call({ tasks: [{ ...tasks[0], allowDelegation: true }] })).status, "blocked");
	// This Worker runs as normal, so it cannot dispatch a stronger preset.
	assert.match((await call({ tasks: [{ ...tasks[0], preset: "deep" }] })).validation_errors[0].errors[0], /高于当前 Worker 的 normal/);
	const result = await call({ tasks });
	assert.equal(result.status, "completed", JSON.stringify(result));
	assert.equal(result.result.results[0].summary[0], "2:guard-entry.ts");
	// A reduced limit blocks new batches, but not access to an existing batch.
	const file = path.join(process.env.PI_CODING_AGENT_DIR, "worker-settings.json");
	fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), maxDepth: 1 }));
	assert.equal((await call({ tasks })).status, "blocked");
	assert.equal((await call({ batchId: result.batchId })).status, "completed");
}
const text = JSON.stringify({ status: "completed", summary: [`${depth}:${path.basename(entry)}`] });
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }));
