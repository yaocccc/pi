import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ancestorPolicyEnv, registerWorkerWriteGuard, validateNestedMode } from "./guard.ts";
import type { WorkerMode } from "./types.ts";

function fixture(t: test.TestContext) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker-nested-guard-"));
	const previous = process.env;
	process.env = { ...previous, PI_WORKER_DEPTH: "0" };
	t.after(() => {
		process.env = previous;
		fs.rmSync(root, { recursive: true, force: true });
	});
	function enter(cwd: string, mode: WorkerMode, allowedPaths: string[] = [], forbiddenPaths: string[] = []) {
		Object.assign(process.env, ancestorPolicyEnv(), {
			PI_WORKER_DEPTH: String(Number(process.env.PI_WORKER_DEPTH) + 1),
			PI_WORKER_MODE: mode, PI_WORKER_CWD: cwd,
			PI_WORKER_ALLOWED_PATHS: JSON.stringify(allowedPaths), PI_WORKER_FORBIDDEN_PATHS: JSON.stringify(forbiddenPaths),
		});
	}
	return { root, enter };
}

function guard() {
	let call: (event: unknown) => { block: boolean; reason: string } | undefined;
	registerWorkerWriteGuard({
		events: createEventBus(),
		on(name: string, handler: typeof call) { if (name === "tool_call") call = handler; },
	} as unknown as ExtensionAPI);
	return (file: string, toolName = "write") => call({ type: "tool_call", toolName, input: { path: file } });
}

test("a nested edit/write must satisfy every ancestor relative to its own cwd", (t) => {
	const { root, enter } = fixture(t);
	const src = path.join(root, "src");
	const pkg = path.join(src, "pkg");
	fs.mkdirSync(pkg, { recursive: true });
	fs.mkdirSync(path.join(pkg, "private"));
	fs.symlinkSync(path.join(pkg, "private"), path.join(pkg, "alias"), "dir");
	assert.equal(validateNestedMode("executor"), undefined);
	enter(root, "executor", ["src/pkg/**"], ["src/pkg/private/**"]);
	assert.equal(validateNestedMode("executor"), undefined);
	enter(src, "executor", ["pkg/**"], ["pkg/middle.ts"]);
	enter(pkg, "executor", ["*.ts", "alias/**", "private/**"], ["leaf.ts"]);
	const check = guard();
	assert.equal(check("ok.ts"), undefined);
	assert.equal(check(path.join(pkg, "ok.ts"), "edit"), undefined);
	for (const file of ["private/a.ts", "alias/a.ts", "middle.ts", "leaf.ts"]) {
		assert.match(check(file, "edit")?.reason ?? "", /forbiddenPaths/);
	}
	assert.match(check("other.js")?.reason ?? "", /allowedPaths/);
});

test("a broader child declaration cannot expand its parent's allowedPaths", (t) => {
	const { root, enter } = fixture(t);
	enter(root, "executor", ["ok.ts"]);
	enter(root, "executor", ["**"]);
	const check = guard();
	assert.equal(check("ok.ts"), undefined);
	assert.match(check("outside.ts")?.reason ?? "", /allowedPaths/);
});

test("read-only ancestors forbid executor delegation and writes even through another executor", (t) => {
	const { root, enter } = fixture(t);
	enter(root, "scout");
	assert.equal(validateNestedMode("review"), undefined);
	assert.match(validateNestedMode("executor")!, /只读/);
	enter(root, "executor", ["**"]);
	assert.match(validateNestedMode("executor")!, /只读/);
	assert.match(guard()("file")?.reason ?? "", /禁止调用/);
});

test("missing or malformed policies fail closed for both delegation and writes", (t) => {
	const { root, enter } = fixture(t);
	enter(root, "executor", ["**"]);
	enter(root, "executor", ["**"]);
	const [ancestor] = JSON.parse(process.env.PI_WORKER_ANCESTOR_POLICIES!);
	for (const invalid of [undefined, "{", "[]", "[null]", ...[
		{ mode: "unknown" }, { cwd: "relative" }, { allowedPaths: [] }, { forbiddenPaths: [42] }, { forbiddenPaths: ["../bad"] },
	].map(patch => JSON.stringify([{ ...ancestor, ...patch }]))]) {
		process.env.PI_WORKER_ANCESTOR_POLICIES = invalid;
		assert.ok(validateNestedMode("scout"));
		assert.throws(ancestorPolicyEnv);
		assert.equal(guard()("file")?.block, true);
	}
	process.env.PI_WORKER_ANCESTOR_POLICIES = JSON.stringify([ancestor]);
	delete process.env.PI_WORKER_FORBIDDEN_PATHS;
	assert.ok(validateNestedMode("review"));
	assert.equal(guard()("file")?.block, true);
});
