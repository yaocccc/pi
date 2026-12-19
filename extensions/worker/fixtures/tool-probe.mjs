// Real CLI parsing, SDK tool selection, extension loading and file I/O, without a model call.
import assert from "node:assert/strict";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

process.env.PI_OFFLINE = "1";
const { parseArgs } = await import(new URL("./cli/args.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const args = parseArgs(process.argv.slice(2));
const cwd = process.cwd();
const agentDir = path.join(cwd, "agent");
const settingsManager = SettingsManager.inMemory({ defaultTools: ["read", "bash"] });
const resourceLoader = new DefaultResourceLoader({
	cwd, agentDir, settingsManager, additionalExtensionPaths: [...args.extensions, fileURLToPath(new URL("../index.ts", import.meta.url))],
	noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
});
await resourceLoader.reload();
assert.deepEqual(resourceLoader.getExtensions().errors, []);
const { session } = await createAgentSession({
	cwd, agentDir, resourceLoader, settingsManager, sessionManager: args.noSession ? SessionManager.inMemory(cwd) : SessionManager.open(args.session, args.sessionDir),
	tools: args.tools, noTools: args.noTools, excludeTools: args.excludeTools,
});
try {
	const { agent } = session;
	const active = session.getActiveToolNames();
	for (const name of ["bash", "read", "write", "edit", "grep", "find", "ls"]) assert.ok(active.includes(name), `${name} missing: ${active}`);
	assert.ok(!active.includes("worker"));
	async function call(name, input) {
		const toolCall = { type: "toolCall", id: name, name, arguments: input };
		return runToolCall(toolCall, {
			tools: agent.state.tools, context: { messages: [], tools: agent.state.tools },
			assistantMessage: { role: "assistant", content: [toolCall] }, beforeToolCall: agent.beforeToolCall,
		});
	}
	const file = path.join(cwd, "sub", "test.txt");
	const write = await call("write", { path: file, content: "hello" });
	assert.equal(write.isError, false, JSON.stringify(write.result));
	const edit = await call("edit", { path: file, edits: [{ oldText: "hello", newText: "done" }] });
	assert.equal(edit.isError, false, JSON.stringify(edit.result));
	if (process.env.PI_WORKER_MODE === "executor") {
		for (const blocked of [
			await call("write", { path: "outside.txt", content: "blocked" }),
			await call("edit", { path: "outside.txt", edits: [{ oldText: "hello", newText: "blocked" }] }),
		]) {
			assert.equal(blocked.isError, true);
			assert.match(JSON.stringify(blocked.result), /allowedPaths/);
		}
	}
	console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }));
} finally {
	session.dispose();
}
