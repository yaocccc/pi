import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createBashTool, createReadTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { createWorkerOwner, runPiWorker } from "./process.ts";
import { captureWorkerSession } from "./session.ts";

// The local probe reports argv/env without loading Pi or making a model call.
test("child invocation explicitly loads the module-local guard independently of user discovery", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker-guard-argv-"));
	const originalArgv = process.argv[1];
	process.argv[1] = fileURLToPath(new URL("./fixtures/session-probe.mjs", import.meta.url));
	t.after(() => { process.argv[1] = originalArgv; fs.rmSync(root, { recursive: true, force: true }); });
	const child = await runPiWorker(
		{ mode: "executor", preset: "normal", sessionMode: "new", objective: "probe", allowedPaths: ["src/**"], forbiddenPaths: ["src/private.ts"] },
		{ requestedPreset: "normal", resolvedPreset: "normal", modelId: "fixture/probe", provider: "fixture", thinking: "off", routeReason: [] }, root, "system", "prompt", undefined, 5000, 1, undefined,
		{ owner: createWorkerOwner(), transcriptRoot: path.join(root, "recordings") },
	);
	assert.equal(child.exitCode, 0, child.stderr);
	const report = JSON.parse(child.assistantText);
	const index = report.args.indexOf("-e");
	assert.ok(index >= 0, "child must explicitly load its write guard");
	assert.equal(report.args[index + 1], fileURLToPath(new URL("./guard-entry.ts", import.meta.url)));
	assert.ok(fs.existsSync(report.args[index + 1]));
	assert.deepEqual(Object.keys(report.env).sort(), ["PI_WORKER_ALLOWED_PATHS", "PI_WORKER_CWD", "PI_WORKER_FORBIDDEN_PATHS", "PI_WORKER_MODE"]);
	assert.equal(report.env.PI_WORKER_MODE, "executor");
	assert.deepEqual(JSON.parse(report.env.PI_WORKER_ALLOWED_PATHS), ["src/**"]);
	assert.deepEqual(JSON.parse(report.env.PI_WORKER_FORBIDDEN_PATHS), ["src/private.ts"]);
	assert.ok(report.args.includes("--no-skills"));
	assert.ok(report.args.includes("--no-context-files"));
	assert.ok(report.args.includes("--no-session"));
});

for (const [mode, sessionMode] of [["planner", "new"], ["planner", "fork"], ["executor", "fork"], ["reviewer", "fork"]] as const) {
	test(`${mode}/${sessionMode} Pi CLI enables all basic tools without the Worker tool`, async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker-tools-"));
		const originalArgv = process.argv[1];
		process.argv[1] = fileURLToPath(new URL("./fixtures/tool-probe.mjs", import.meta.url));
		t.after(() => { process.argv[1] = originalArgv; fs.rmSync(root, { recursive: true, force: true }); });
		const manager = SessionManager.inMemory(root);
		manager.appendMessage({ role: "system", content: "restricted loadout", timestamp: Date.now(), toolsAdded: [createReadTool(root), createBashTool(root)] });
		const child = await runPiWorker(
			{ mode, preset: "normal", sessionMode, objective: "probe", allowedPaths: mode === "executor" ? ["sub/**"] : undefined },
			{ requestedPreset: "normal", resolvedPreset: "normal", modelId: "fixture/probe", provider: "fixture", thinking: "off", routeReason: [] },
			root, "system", "prompt", undefined, 15_000, 1, undefined,
			{ owner: createWorkerOwner(), transcriptRoot: path.join(root, "recordings"), sessionSnapshot: captureWorkerSession(manager) },
		);
		assert.equal(child.exitCode, 0, child.stderr);
		assert.equal(child.assistantText, "ok");
		assert.equal(fs.readFileSync(path.join(root, "sub", "test.txt"), "utf8"), "done");
	});
}
