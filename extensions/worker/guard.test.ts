import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWorkerWriteGuard } from "./guard.ts";

function fixture(t: test.TestContext) {
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worker-guard-")));
	const previous = process.env;
	process.env = {
		...previous, PI_WORKER_MODE: "executor", PI_WORKER_CWD: cwd,
		PI_WORKER_ALLOWED_PATHS: '["src/**"]', PI_WORKER_FORBIDDEN_PATHS: '["src/private/**"]',
	};
	t.after(() => {
		process.env = previous;
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	return cwd;
}

function guard() {
	let call: (event: unknown) => { block: boolean; reason: string } | undefined;
	registerWorkerWriteGuard({
		events: createEventBus(),
		on(name: string, handler: typeof call) { if (name === "tool_call") call = handler; },
	} as unknown as ExtensionAPI);
	return (file: string, toolName = "write") => call({ type: "tool_call", toolName, input: { path: file } });
}

test("executor checks lexical and canonical scopes, retargeted aliases and malformed policies", (t) => {
	const cwd = fixture(t);
	const src = path.join(cwd, "src");
	for (const dir of ["public", "private"]) fs.mkdirSync(path.join(src, dir), { recursive: true });
	const alias = path.join(src, "alias");
	fs.symlinkSync("public", alias, "dir");
	const check = guard();
	assert.equal(check("src/alias/new.ts"), undefined);
	fs.unlinkSync(alias);
	fs.symlinkSync("private", alias, "dir");
	assert.match(check("src/alias/new.ts", "edit")?.reason ?? "", /forbiddenPaths/);
	assert.match(check("other.ts")?.reason ?? "", /allowedPaths/);
	for (const invalid of [undefined, "{", "[]", "[null]", '["../bad"]']) {
		if (invalid === undefined) delete process.env.PI_WORKER_ALLOWED_PATHS;
		else process.env.PI_WORKER_ALLOWED_PATHS = invalid;
		assert.equal(guard()("src/file")?.block, true);
	}
});
