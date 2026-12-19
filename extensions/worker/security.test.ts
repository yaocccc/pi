import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	attributeChangedFiles,
	changedSince,
	concurrentAttributionRisk,
	fileHash,
	runCommand,
	snapshotWorkspace,
	declaredWriteBoundary,
	filterChangedFilesToBoundary,
	workerTaskScopesConflict,
} from "./security.ts";
import type { WorkerTask } from "./types.ts";
import { validateWorkerWritePath } from "./guard.ts";

const workerTasksConflict = (left: WorkerTask, right: WorkerTask, cwd: string) => workerTaskScopesConflict(left, cwd, right, cwd);

const readTask = (cwd?: string): WorkerTask => ({ mode: "planner", preset: "normal", sessionMode: "fork", objective: "read", cwd });
const writeTask = (allowedPaths: string[], cwd?: string): WorkerTask => ({ mode: "executor", preset: "normal", sessionMode: "fork", objective: "write", allowedPaths, cwd });

async function workspace(t: test.TestContext): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "worker-security-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

test("already-dirty files retain content while worktree and index executable modes are detected", async (t) => {
	const root = await workspace(t);
	const git = async (...args: string[]) => assert.equal((await runCommand("git", args, root)).code, 0);
	await git("init", "-q");
	await git("config", "core.filemode", "true");
	const file = join(root, "file.txt");
	await writeFile(file, "original");
	await chmod(file, 0o644);
	await git("add", "file.txt");
	await writeFile(file, "user modification");
	const before = await snapshotWorkspace(root);
	assert.equal(before.statusPaths.has("file.txt"), true);
	await chmod(file, 0o755);
	const changed = await changedSince(before);
	assert.deepEqual(changed.changed, ["file.txt"]);
	assert.deepEqual(changed.after.statusPaths, before.statusPaths);
	assert.equal(await readFile(file, "utf8"), "user modification");
	await git("update-index", "--chmod=+x", "file.txt");
	assert.deepEqual((await changedSince(changed.after)).changed, ["file.txt"]);
	assert.equal(await readFile(file, "utf8"), "user modification");
});

test("batched index fingerprints keep literal NUL-delimited paths and all conflict stages", async (t) => {
	const root = await workspace(t);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
	git("init", "-q");
	const name = ":(glob)*\tline\nbreak";
	const oid = git("hash-object", "-w", "--stdin").toString().trim();
	const stages = [1, 2, 3].map(stage => `100644 ${oid} ${stage}`);
	execFileSync("git", ["update-index", "-z", "--index-info"], {
		cwd: root,
		input: stages.map(stage => `${stage}\t${name}\0`).join("") + `100755 ${oid} 0\tdir/other\0`,
	});
	const before = await snapshotWorkspace(root, new Set(["dir"]));
	assert.equal(before.files.get(name)?.index, stages.join("\0"));
	assert.equal(before.files.get("dir/other")?.index, `100755 ${oid} 0`);
	assert.equal(before.files.get("dir")?.index, `100755 ${oid} 0`);
	git("update-index", "--cacheinfo", `100644,${oid},dir/other`);
	assert.deepEqual((await changedSince(before)).changed, ["dir/other"]);
});

test("nested snapshots compare paths entering and leaving Git status even with identical hashes", async (t) => {
	const root = await workspace(t);
	const nested = join(root, "nested");
	await mkdir(nested);
	assert.equal((await runCommand("git", ["init", "-q"], root)).code, 0);
	await writeFile(join(root, "one"), "same");
	await writeFile(join(nested, "two"), "same");
	const exclude = join(root, ".git", "info", "exclude");
	await writeFile(exclude, "two\n");
	const before = await snapshotWorkspace(nested, new Set(["nested/two"]));
	await writeFile(exclude, "one\n");
	const { changed, after } = await changedSince(before);
	assert.deepEqual(after.files, before.files);
	assert.deepEqual(after.statusPaths, new Set(["nested/two"]));
	assert.deepEqual(changed, ["../one", "two"]);
});

test("final delta rejects a nested repository replacing the original Git root", async (t) => {
	const root = await workspace(t);
	const cwd = join(root, "sub");
	await mkdir(cwd);
	execFileSync("git", ["init", "-q"], { cwd: root });
	const before = await snapshotWorkspace(cwd);
	assert.equal(before.statusPaths.size, 0);
	execFileSync("git", ["init", "-q"], { cwd });
	await writeFile(join(cwd, "file.ts"), "changed");
	await assert.rejects(changedSince(before), /Git 工作区根目录已改变/);
});

for (const suffix of [" ", "\t", "\n", "\r"]) {
	test(`Git root preserves trailing ${JSON.stringify(suffix)} in snapshots and deltas`, { skip: process.platform === "win32" }, async (t) => {
		const cwd = join(await workspace(t), `repo${suffix}`);
		await mkdir(cwd);
		execFileSync("git", ["init", "-q"], { cwd });
		const before = await snapshotWorkspace(cwd);
		assert.equal(before.gitRoot, await realpath(cwd));
		await writeFile(join(cwd, "file.ts"), "changed");
		assert.deepEqual((await changedSince(before)).changed, ["file.ts"]);
	});
}

test("failed index lookup cannot masquerade as an untracked file", async (t) => {
	const root = await workspace(t);
	assert.equal((await runCommand("git", ["init", "-q"], root)).code, 0);
	await assert.rejects(snapshotWorkspace(root, new Set(["../outside"])), /ls-files.*失败/);
});

test("unreadable dirty files fail both the initial snapshot and the final delta", {
	skip: process.platform === "win32" || process.getuid?.() === 0,
}, async (t) => {
	const root = await workspace(t);
	execFileSync("git", ["init", "-q"], { cwd: root });
	const file = join(root, "untracked");
	await writeFile(file, "before");
	const before = await snapshotWorkspace(root);
	await chmod(file, 0);
	await assert.rejects(snapshotWorkspace(root), { code: "EACCES" });
	await assert.rejects(changedSince(before), { code: "EACCES" });
});

test("deleted files, replaced parents and dangling links retain distinct fingerprints", async (t) => {
	const root = await workspace(t);
	execFileSync("git", ["init", "-q"], { cwd: root });
	const dir = join(root, "dir");
	await mkdir(dir);
	await writeFile(join(dir, "file"), "before");
	await writeFile(join(root, "deleted"), "before");
	const before = await snapshotWorkspace(root);
	await unlink(join(root, "deleted"));
	await rm(dir, { recursive: true });
	await writeFile(dir, "after");
	await symlink("missing", join(root, "link"));
	const { changed, after } = await changedSince(before);
	assert.deepEqual(changed, ["deleted", "dir", "dir/file", "link"]);
	assert.equal(after.files.get("deleted")?.worktree, null);
	assert.equal(after.files.get("dir/file")?.worktree, null);
	assert.match(after.files.get("link")?.worktree ?? "", /^120000:/);
});

test("symlink fingerprints use link text even when both targets contain identical bytes", async (t) => {
	const root = await workspace(t);
	assert.equal((await runCommand("git", ["init", "-q"], root)).code, 0);
	await writeFile(join(root, "a"), "same bytes");
	await writeFile(join(root, "b"), "same bytes");
	const link = join(root, "link");
	await symlink("a", link);
	assert.equal((await runCommand("git", ["add", "."], root)).code, 0);
	const before = await snapshotWorkspace(root);
	const oldBytes = await readFile(link);
	const oldHash = fileHash(link);
	await unlink(link);
	await symlink("b", link);
	// Minimal reproduction of the old stat/readFile implementation's blind spot.
	assert.deepEqual(await readFile(link), oldBytes);
	assert.notEqual(fileHash(link), oldHash);
	assert.deepEqual((await changedSince(before)).changed, ["link"]);
});

test("read/read is concurrent while read/write is exclusive", async (t) => {
	const root = await workspace(t);
	assert.equal(workerTasksConflict(readTask(), readTask(), root), false);
	assert.equal(workerTasksConflict(readTask(), writeTask(["a.ts"]), root), true);
});

test("directory literals are exact while explicit globs describe subtrees", async (t) => {
	const root = await workspace(t);
	await mkdir(join(root, "src", "left"), { recursive: true });
	await mkdir(join(root, "src", "right"), { recursive: true });
	await writeFile(join(root, "src", "left.ts"), "");
	await writeFile(join(root, "src", "right.ts"), "");

	assert.equal(workerTasksConflict(writeTask(["src/left.ts"]), writeTask(["src/right.ts"]), root), false);
	assert.equal(workerTasksConflict(writeTask(["src/left.ts"]), writeTask(["src/left.ts"]), root), true);
	assert.equal(workerTasksConflict(writeTask(["src"]), writeTask(["src/left/file.ts"]), root), true);
	assert.equal(workerTasksConflict(writeTask(["src"]), writeTask(["src/**"]), root), true);
	assert.equal(workerTasksConflict(writeTask(["src/left/**"]), writeTask(["src/right/**"]), root), false);
	assert.equal(workerTasksConflict(writeTask(["src/**"]), writeTask(["src/left/*.ts"]), root), true);
	assert.equal(workerTasksConflict(writeTask(["src/*.ts"]), writeTask(["src/*.js"]), root), true);
	assert.equal(workerTasksConflict(writeTask(["*.ts"]), writeTask(["other/file.ts"]), root), true);
	assert.equal(workerTasksConflict(writeTask(["src/[ab].ts"]), writeTask(["other/file.ts"]), root), true);
});

test("task cwd boundaries use canonical main-workspace coordinates", async (t) => {
	const root = await workspace(t);
	await mkdir(join(root, "packages", "a", "src"), { recursive: true });
	await mkdir(join(root, "packages", "b", "src"), { recursive: true });

	assert.equal(workerTasksConflict(
		writeTask(["src/**"], "packages/a"),
		writeTask(["src/**"], "packages/b"),
		root,
	), false);
	assert.equal(workerTasksConflict(
		writeTask(["a/src/**"], "packages"),
		writeTask(["src/**"], "packages/a"),
		root,
	), true);
	assert.equal(workerTasksConflict(
		writeTask(["*.ts"], "packages/a"),
		writeTask(["src/**"], "packages/b"),
		root,
	), true);
});

test("symlink aliases resolve to one write boundary", async (t) => {
	const root = await workspace(t);
	await mkdir(join(root, "real"), { recursive: true });
	await symlink(join(root, "real"), join(root, "alias"), "dir");
	assert.equal(workerTasksConflict(writeTask(["alias/**"]), writeTask(["real/**"]), root), true);
	const task = writeTask(["./alias/p?g/**/*.ts"]);
	const files = ["real/pkg/new.ts", "real/pkg/lib/new.ts", "real/pkg/new.js", "real/other/new.ts"];
	assert.deepEqual(filterChangedFilesToBoundary(task, root, files), ["real/pkg/new.ts", "real/pkg/lib/new.ts"]);
});

test("path boundaries preserve filename whitespace and distinguish dot names from parent traversal", async (t) => {
	const root = await workspace(t);
	await mkdir(join(root, " spaced"));
	await mkdir(join(root, "..cache"));
	assert.equal(workerTasksConflict(writeTask([" spaced/**"]), writeTask(["new.ts"], " spaced"), root), true);
	assert.equal(workerTasksConflict(writeTask(["..cache/**"]), writeTask(["new.ts"], "..cache"), root), true);
	assert.equal(workerTasksConflict(writeTask(["..cache/**"]), writeTask(["..cache/..file.ts"]), root), true);
	const policy = { cwd: root, allowedPaths: ["..cache/**", " spaced/**"], forbiddenPaths: [] };
	assert.equal(validateWorkerWritePath(policy, "..cache/..file.ts"), undefined);
	assert.equal(validateWorkerWritePath(policy, " spaced/new.ts"), undefined);
	assert.match(validateWorkerWritePath(policy, "../escape.ts")!, /越出/);
});

test("dangling symlink boundaries are unknown and conflict conservatively", async (t) => {
	const root = await workspace(t);
	await mkdir(join(root, "other"), { recursive: true });
	await symlink(join(root, "missing"), join(root, "dangling"), "dir");
	assert.equal(declaredWriteBoundary(writeTask(["dangling/**"]), root).unknown, true);
	assert.equal(workerTasksConflict(writeTask(["dangling/**"]), writeTask(["other/**"]), root), true);
});

test("changed_files attribution keeps the full delta alone and filters possible concurrent writes", async (t) => {
	const root = await workspace(t);
	await mkdir(join(root, "packages", "a", "src"), { recursive: true });
	await mkdir(join(root, "packages", "b", "src"), { recursive: true });
	const task = writeTask(["src/**"], "packages/a");
	const observed = ["src/own.ts", "../b/src/sibling.ts", "../shared.ts"];

	assert.deepEqual(filterChangedFilesToBoundary(task, root, observed), ["src/own.ts"]);
	const solo = attributeChangedFiles(task, root, observed, false);
	assert.deepEqual(solo, { changedFiles: observed, attributedToDeclaredPaths: false, filteredOutCount: 0 });
	assert.equal(concurrentAttributionRisk(solo), undefined);
	const shared = attributeChangedFiles(task, root, observed, true);
	assert.deepEqual(shared, { changedFiles: ["src/own.ts"], attributedToDeclaredPaths: true, filteredOutCount: 2 });
	const risk = concurrentAttributionRisk(shared)!;
	assert.match(risk, /^Concurrent writes to the Git working tree are possible/);
	assert.match(risk, /out-of-scope paths: 2\)/);
	assert.match(risk, /git status/);
	assert.doesNotMatch(risk, /observed_changed_files/);
	assert.equal(risk.split(".").filter(Boolean).length, 1);
	const clean = attributeChangedFiles(task, root, ["src/own.ts"], true);
	assert.deepEqual(clean, { changedFiles: ["src/own.ts"], attributedToDeclaredPaths: true, filteredOutCount: 0 });
	const cleanRisk = concurrentAttributionRisk(clean)!;
	assert.match(cleanRisk, /^Concurrent writes to the Git working tree are possible/);
	assert.doesNotMatch(cleanRisk, /out-of-scope|observed_changed_files/);

	// A background reader never owns the main agent's writes, even if given allowedPaths.
	for (const mode of ["planner", "reviewer"] as const) {
		const reader = { ...task, mode };
		const delta = attributeChangedFiles(reader, root, ["src/main.ts"], true);
		assert.deepEqual(delta.changedFiles, []);
		assert.match(concurrentAttributionRisk(delta)!, /out-of-scope paths: 1\)/);
		assert.deepEqual(attributeChangedFiles(reader, root, ["src/main.ts"], false).changedFiles, ["src/main.ts"]);
	}
});

test("changed-file filtering matches exact literal and glob guard semantics", async (t) => {
	const root = await workspace(t);
	await mkdir(join(root, "src"), { recursive: true });
	assert.deepEqual(filterChangedFilesToBoundary(writeTask(["src"]), root, ["src", "src/file.ts"]), ["src"]);
	assert.deepEqual(filterChangedFilesToBoundary(writeTask(["src/**"]), root, ["src", "src/file.ts"]), ["src/file.ts"]);
	assert.deepEqual(filterChangedFilesToBoundary(writeTask(["src/*.ts"]), root, ["src/file.ts", "src/file.js", "src/nested/file.ts"]), ["src/file.ts"]);
});

test("nested aliases cannot escape canonical write scopes or forbidden targets", async (t) => {
	const root = await workspace(t);
	await mkdir(join(root, "left"));
	await mkdir(join(root, "right"));
	await writeFile(join(root, "right", "existing.ts"), "");
	await symlink(join(root, "right"), join(root, "left", "link"), "dir");
	await symlink(join(root, "right", "existing.ts"), join(root, "left", "file-alias"), "file");
	const policy = { cwd: root, allowedPaths: ["left/**"], forbiddenPaths: [] as string[] };
	for (const file of ["left/link/existing.ts", "left/link/new/deep.ts", "left/file-alias"]) {
		assert.match(validateWorkerWritePath(policy, file)!, /超出 allowedPaths/);
		assert.match(validateWorkerWritePath({ ...policy, allowedPaths: ["left/**", "right/**"], forbiddenPaths: ["right/**"] }, file)!, /命中 forbiddenPaths/);
	}
	assert.match(validateWorkerWritePath({ ...policy, allowedPaths: ["right/**"], forbiddenPaths: ["left/link/**"] }, "right/new.ts")!, /命中 forbiddenPaths/);
	// Explicit alias prefixes retain their meaning, and the scheduler locks their real targets.
	assert.equal(validateWorkerWritePath({ ...policy, allowedPaths: ["left/link/**"] }, "left/link/new.ts"), undefined);
	assert.equal(workerTasksConflict(writeTask(["left/link/**"]), writeTask(["right/**"]), root), true);
	assert.equal(validateWorkerWritePath({ ...policy, allowedPaths: ["left/file-alias"] }, "left/file-alias"), undefined);
	assert.equal(workerTasksConflict(writeTask(["left/file-alias"]), writeTask(["right/existing.ts"]), root), true);
	// A broad subtree remains independent only because escaping aliases above are denied.
	assert.equal(workerTasksConflict(writeTask(["left/**"]), writeTask(["right/**"]), root), false);
	assert.equal(validateWorkerWritePath({ ...policy, allowedPaths: ["left/**", "right/**"] }, "left/link/new.ts"), undefined);
	assert.equal(workerTasksConflict(writeTask(["left/**", "right/**"]), writeTask(["right/**"]), root), true);
});

test("write guard keeps exact file and subtree glob semantics without widening bare paths", async (t) => {
	const root = await workspace(t);
	await mkdir(join(root, "backend"));
	const base = { cwd: root, forbiddenPaths: [] };
	assert.match(validateWorkerWritePath({ ...base, allowedPaths: ["backend"] }, "backend/new.ts")!, /超出 allowedPaths/);
	assert.equal(validateWorkerWritePath({ ...base, allowedPaths: ["backend/**"] }, "backend/new.ts"), undefined);
	assert.equal(validateWorkerWritePath({ ...base, allowedPaths: ["backend/new.ts"] }, "backend/new.ts"), undefined);
	assert.match(validateWorkerWritePath({ ...base, allowedPaths: ["backend/new.ts"] }, "backend/other.ts")!, /超出 allowedPaths/);
	assert.equal(validateWorkerWritePath({ ...base, allowedPaths: ["backend/**"], forbiddenPaths: ["backend"] }, "backend/new.ts"), undefined);
	assert.match(validateWorkerWritePath({ ...base, allowedPaths: ["backend/**"], forbiddenPaths: ["backend/**"] }, "backend/new.ts")!, /命中 forbiddenPaths/);
});
