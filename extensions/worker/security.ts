import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPathInside, resolveTaskCwd, WRITE_MODES } from "./config.ts";
import type { CommandResult, WorkerTask, WorkspaceSnapshot } from "./types.ts";

export const DEFAULT_GIT_COMMAND_TIMEOUT_MS = 30_000;
export const GIT_COMMAND_KILL_GRACE_MS = 1_000;
const DEFAULT_MAX_COMMAND_BYTES = 4 * 1024 * 1024;

// Auxiliary commands also use detached groups. Retain an exit fallback across
// extension reloads, without tying commands from one session to another owner.
const commandsKey = Symbol.for("pi.worker.commandChildren.v1");
const commandGlobals = globalThis as typeof globalThis & { [commandsKey]?: Set<ChildProcess> };
if (!commandGlobals[commandsKey]) {
	const children = commandGlobals[commandsKey] = new Set<ChildProcess>();
	process.once("exit", () => { for (const child of children) killProcessTree(child, "SIGKILL"); });
}
const commandChildren = commandGlobals[commandsKey];

export interface RunCommandOptions {
	maxBytes?: number;
	signal?: AbortSignal;
	timeoutMs?: number;
}

function throwIfAborted(signal: AbortSignal | undefined, phase: string): void {
	if (signal?.aborted) throw new Error(`${phase}已取消`);
}

function normalizeGlob(value: string): string {
	return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function globToRegExp(pattern: string): RegExp {
	const source = normalizeGlob(pattern).replace(/\*\*\/?|\*|\?|[.+^${}()|[\]\\]/g, token => {
		switch (token) {
			case "**/": return "(?:.*/)?";
			case "**": return ".*";
			case "*": return "[^/]*";
			case "?": return "[^/]";
			default: return `\\${token}`;
		}
	});
	return new RegExp(`^${source}$`);
}

export function matchesAny(file: string, patterns: string[]): boolean {
	const normalized = normalizeGlob(file);
	return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

export interface WriteBoundary {
	unknown: boolean;
	ranges: Array<{ root: string; kind: "exact" | "subtree"; relativePattern?: string }>;
}

/** Resolve symlinks in the longest existing prefix while retaining a not-yet-created suffix. */
export function canonicalizePotentialPath(filePath: string): string | null {
	const absolute = path.resolve(filePath);
	let ancestor = absolute;
	try {
		// Only a missing component is safe to append. Do not skip lookup errors.
		while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
			const parent = path.dirname(ancestor);
			if (parent === ancestor) return null;
			ancestor = parent;
		}
		// Resolve link targets with OS semantics: a link before ".." must be followed first.
		return path.resolve(fs.realpathSync.native(ancestor), path.relative(ancestor, absolute));
	} catch {
		// A dangling symlink or any other realpath failure makes independence
		// unprovable. Do not fall back to a lexical path and risk a false negative.
		return null;
	}
}

type WriteRange = WriteBoundary["ranges"][number];

/** Resolve only the literal prefix: an explicit alias is part of the scope,
 * but a link below the first wildcard cannot extend it. */
export function resolveWriteRange(
	cwd: string,
	rawPattern: string,
	usage: "guard" | "boundary",
): WriteRange | null {
	let pattern = rawPattern.replaceAll("\\", "/");
	if (usage === "boundary") {
		pattern = pattern.replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";
		// Scheduling cannot prove independence for root globs or unsupported syntax.
		if (/[\[\]{}]/.test(pattern)) return null;
	}
	const segments = pattern.split("/");
	const wildcard = segments.findIndex(segment => /[*?]/.test(segment));
	if (usage === "boundary" && wildcard === 0) return null;
	if (wildcard < 0) {
		const root = canonicalizePotentialPath(usage === "boundary" ? path.resolve(cwd, pattern) : path.resolve(cwd, ...segments));
		return root ? { root, kind: "exact" } : null;
	}
	const root = canonicalizePotentialPath(path.resolve(cwd, ...segments.slice(0, wildcard)));
	return root ? { root, kind: "subtree", relativePattern: segments.slice(wildcard).join("/") } : null;
}

export function matchesWriteRange(range: WriteRange, candidate: string, usage: "guard" | "filter"): boolean {
	if (range.kind === "exact") return range.root === candidate;
	if (usage === "guard" && !isPathInside(range.root, candidate)) return false;
	const relative = path.relative(range.root, candidate).replaceAll("\\", "/");
	// Attribution excludes the subtree root, even if ** matches the empty string.
	if (usage === "filter" && (!relative || relative.startsWith("../") || path.isAbsolute(relative))) return false;
	return range.relativePattern !== undefined && globToRegExp(range.relativePattern).test(normalizeGlob(relative));
}

function resolvedWriteScope(task: WorkerTask, baseCwd: string) {
	if (!WRITE_MODES.has(task.mode) || !task.allowedPaths?.length) return;
	let cwd: string;
	try { cwd = resolveTaskCwd(baseCwd, task.cwd); }
	catch { return; }
	const ranges: WriteRange[] = [];
	for (const pattern of task.allowedPaths) {
		const range = resolveWriteRange(cwd, pattern, "boundary");
		if (!range) return;
		ranges.push(range);
	}
	return { cwd, ranges };
}

/** An unknown boundary conflicts with every writer and cannot attribute changes. */
export function declaredWriteBoundary(task: WorkerTask, baseCwd: string): WriteBoundary {
	const scope = resolvedWriteScope(task, baseCwd);
	return { unknown: !scope, ranges: scope?.ranges ?? [] };
}

function rangesOverlap(left: WriteRange, right: WriteRange): boolean {
	// Scheduling is deliberately stricter than exact guard matching: changing an
	// ancestor node can affect a declared descendant even when the literal path
	// itself does not grant write access to the descendant.
	return isPathInside(left.root, right.root) || isPathInside(right.root, left.root);
}

/** Cross-batch tasks may have different session cwd snapshots. */
export function workerTaskScopesConflict(left: WorkerTask, leftCwd: string, right: WorkerTask, rightCwd: string): boolean {
	const leftWrites = WRITE_MODES.has(left.mode);
	const rightWrites = WRITE_MODES.has(right.mode);
	if (!leftWrites && !rightWrites) return false;
	// Read tasks do not declare a complete read set, so no read/write independence
	// can be proven within a shared worktree.
	if (leftWrites !== rightWrites) return true;
	const leftBoundary = declaredWriteBoundary(left, leftCwd);
	const rightBoundary = declaredWriteBoundary(right, rightCwd);
	if (leftBoundary.unknown || rightBoundary.unknown) return true;
	return leftBoundary.ranges.some((leftRange) => rightBoundary.ranges.some((rightRange) => rangesOverlap(leftRange, rightRange)));
}

export function filterChangedFilesToBoundary(task: WorkerTask, baseCwd: string, changedFiles: string[]): string[] {
	const scope = resolvedWriteScope(task, baseCwd);
	if (!scope) return [];
	return changedFiles.filter((file) => {
		const candidate = canonicalizePotentialPath(path.resolve(scope.cwd, file));
		return candidate !== null && scope.ranges.some(range => matchesWriteRange(range, candidate, "filter"));
	});
}

export interface ChangedFilesAttribution {
	changedFiles: string[];
	attributedToDeclaredPaths: boolean;
	/** Snapshot paths dropped because they fall outside the task's declared scope. */
	filteredOutCount: number;
}

/** Attribute snapshot changes to declared scope when the main agent or a sibling may also write. */
export function attributeChangedFiles(
	task: WorkerTask,
	baseCwd: string,
	observedChangedFiles: string[],
	mayHaveConcurrentWriter: boolean,
): ChangedFilesAttribution {
	const changedFiles = mayHaveConcurrentWriter
		? filterChangedFilesToBoundary(task, baseCwd, observedChangedFiles)
		: [...observedChangedFiles];
	return { changedFiles, attributedToDeclaredPaths: mayHaveConcurrentWriter, filteredOutCount: observedChangedFiles.length - changedFiles.length };
}

/** One-sentence risk for possible concurrent writes; mentions dropped paths only when any were filtered. */
export function concurrentAttributionRisk(attribution: ChangedFilesAttribution): string | undefined {
	if (!attribution.attributedToDeclaredPaths) return undefined;
	const base = "Concurrent writes to the Git working tree are possible; changed_files includes only changes within this task’s declared write scope";
	return attribution.filteredOutCount > 0
		? `${base}; check git status for changes of unknown origin filtered out of this list (out-of-scope paths: ${attribution.filteredOutCount}).`
		: `${base}.`;
}

export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (!child.pid) return;
	try {
		if (process.platform !== "win32") process.kill(-child.pid, signal);
		else child.kill(signal);
	} catch {
		try { child.kill(signal); } catch { /* already exited */ }
	}
}

/** false means no runnable members; unknown must retain the original kill deadline. */
export function processGroupActive(pid: number): boolean | undefined {
	try { process.kill(-pid, 0); }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined; }
	if (process.platform !== "linux") return undefined;
	// kill(0) also sees orphan zombies. They cannot execute and may never be reaped
	// by a container's PID 1, so do not wait for them indefinitely.
	try {
		let sawZombie = false;
		for (const entry of fs.readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			let stat: string;
			try { stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8"); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				return undefined;
			}
			const end = stat.lastIndexOf(") ");
			const fields = stat.slice(end + 2).split(" ", 3);
			if (end < 0 || !/^\d+$/.test(fields[2] ?? "")) return undefined;
			if (Number(fields[2]) !== pid) continue;
			if (!["Z", "X"].includes(fields[0])) return true;
			sawZombie = true;
		}
		// A group seen by kill(0) but absent from this scan is not confirmed empty.
		return sawZombie ? false : undefined;
	} catch { return undefined; }
}

export async function runCommand(command: string, args: string[], cwd: string, options: RunCommandOptions = {}): Promise<CommandResult> {
	const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_COMMAND_BYTES);
	const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_GIT_COMMAND_TIMEOUT_MS);
	throwIfAborted(options.signal, `命令 ${command} `);
	return await new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd, shell: false, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
		commandChildren.add(child);
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let settled = false;
		let terminating = false;
		let terminationError: Error | undefined;
		let closedCode: number | undefined;
		let escalation: NodeJS.Timeout | undefined;
		let groupTimer: NodeJS.Timeout | undefined;
		let timeout: NodeJS.Timeout | undefined;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			clearTimeout(escalation);
			clearTimeout(groupTimer);
			options.signal?.removeEventListener("abort", abortHandler);
			if (closedCode !== undefined || !child.pid) commandChildren.delete(child);
			if (terminationError) reject(terminationError);
			else resolve({ code: closedCode ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
		};
		const checkClosedGroup = () => {
			if (settled || closedCode === undefined) return;
			if (process.platform === "win32" || !child.pid || processGroupActive(child.pid) === false) { finish(); return; }
			groupTimer = setTimeout(checkClosedGroup, 100);
		};
		const terminate = (error?: Error) => {
			if (settled) return;
			terminationError ??= error;
			if (terminating) return;
			terminating = true;
			killProcessTree(child, "SIGTERM");
			escalation = setTimeout(() => {
				killProcessTree(child, "SIGKILL");
				escalation = setTimeout(() => {
					terminationError = new Error(`${terminationError?.message ?? `命令 ${command} 清理失败`} [cleanup=FORCE_SETTLE]`);
					child.stdout.destroy();
					child.stderr.destroy();
					child.unref();
					finish();
				}, GIT_COMMAND_KILL_GRACE_MS);
			}, GIT_COMMAND_KILL_GRACE_MS);
		};
		const abortHandler = () => terminate(new Error(`命令 ${command} 已取消`));
		const reapDescendants = () => {
			if (!settled && !terminating && process.platform !== "win32" && child.pid && processGroupActive(child.pid) !== false) terminate();
		};
		child.stdout.on("data", (chunk: Buffer) => {
			if (terminationError) return;
			// Callers parse stdout as complete evidence (including NUL-delimited
			// Git paths), so an incomplete result must never resolve successfully.
			if (chunk.length > maxBytes - stdoutBytes) {
				terminate(new Error(`命令 ${command} stdout 超出上限（${maxBytes} bytes）`));
				return;
			}
			stdout.push(chunk);
			stdoutBytes += chunk.length;
		});
		child.stderr.on("data", (chunk: Buffer) => {
			const length = Math.min(chunk.length, Math.max(0, maxBytes - stderrBytes));
			if (length > 0) stderr.push(chunk.subarray(0, length));
			stderrBytes += length;
		});
		child.on("error", (error: Error) => {
			if (child.pid) terminate(error);
			else { terminationError = error; finish(); }
		});
		child.on("exit", reapDescendants);
		child.on("close", (code: number | null) => {
			if (settled) { commandChildren.delete(child); return; }
			closedCode = code ?? 1;
			reapDescendants();
			checkClosedGroup();
		});
		options.signal?.addEventListener("abort", abortHandler, { once: true });
		timeout = setTimeout(() => terminate(new Error(`命令 ${command} 超时（${timeoutMs}ms）`)), timeoutMs);
		if (options.signal?.aborted) abortHandler();
	});
}

export function nulPaths(buffer: Buffer): string[] {
	return buffer.toString("utf8").split("\0").filter(Boolean);
}

function gitRecords(command: string, { code, stdout, stderr }: CommandResult): string[] {
	if (code !== 0) throw new Error(`git ${command} 失败（${code}）：${stderr.toString("utf8").slice(-2048)}`);
	if (stdout.length && stdout.at(-1) !== 0) throw new Error(`git ${command} 输出不完整`);
	return nulPaths(stdout);
}

export async function gitChangedPaths(gitRoot: string, signal?: AbortSignal): Promise<Set<string>> {
	const commands: string[][] = [
		["diff", "--name-only", "-z"],
		["diff", "--cached", "--name-only", "-z"],
		["ls-files", "--others", "--exclude-standard", "-z"],
	];
	// Do not release the task while a sibling command is still cleaning up.
	const results = await Promise.allSettled(commands.map((args) => runCommand("git", args, gitRoot, { signal })));
	const paths = new Set<string>();
	for (const [index, result] of results.entries()) {
		if (result.status === "rejected") throw result.reason;
		for (const file of gitRecords(commands[index].join(" "), result.value)) paths.add(file);
	}
	return paths;
}

export function fileHash(filePath: string): string | null {
	try {
		const stat = fs.lstatSync(filePath);
		// Git stores the link text, not its target's content, and only the owner
		// executable bit is meaningful for regular-file modes.
		if (stat.isSymbolicLink()) return `120000:${createHash("sha256").update(fs.readlinkSync(filePath, { encoding: "buffer" })).digest("hex")}`;
		if (!stat.isFile()) return stat.isDirectory() ? "040000" : "special";
		return `${stat.mode & 0o100 ? "100755" : "100644"}:${createHash("sha256").update(fs.readFileSync(filePath)).digest("hex")}`;
	} catch (error) {
		// A deleted path may now have a regular file in place of a parent directory.
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
}

// ls-files has no --pathspec-from-file. Leave room for quoting and Git's
// fixed arguments even on Windows, and never query an empty (all-index) batch.
function* indexBatches(paths: Set<string>) {
	const limit = 24 * 1024;
	let batch: string[] = [];
	let bytes = 0;
	for (const file of paths) {
		const size = Buffer.byteLength(file) + 3;
		if (size > limit) throw new Error(`git ls-files 路径超出参数上限（${limit} bytes）`);
		if (bytes + size > limit) {
			yield batch;
			batch = [];
			bytes = 0;
		}
		batch.push(file);
		bytes += size;
	}
	if (batch.length) yield batch;
}

async function readIndex(gitRoot: string, paths: string[], signal?: AbortSignal) {
	const perPath = 16 * 1024;
	const maxBytes = Math.min(DEFAULT_MAX_COMMAND_BYTES, paths.length * perPath);
	const result = await runCommand("git", ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths], gitRoot, { maxBytes, signal });
	const index = new Map(paths.map(file => [file, { hash: "", bytes: 0 }]));
	for (const entry of gitRecords("ls-files --stage", result)) {
		// Keep mode, blob and every conflict stage. Only the first tab separates
		// metadata from the path, which can itself contain tabs or newlines.
		const tab = entry.indexOf("\t");
		if (tab < 1 || tab === entry.length - 1) throw new Error("git ls-files --stage 输出无效");
		const file = entry.slice(tab + 1);
		const stage = entry.slice(0, tab);
		// A literal pathspec also matches descendants when a file becomes a
		// directory. Preserve the original fingerprint and byte limit per path.
		for (let end = file.length; end > 0; end = file.lastIndexOf("/", end - 1)) {
			const match = index.get(file.slice(0, end));
			if (!match) continue;
			match.bytes += Buffer.byteLength(entry) + 1;
			if (match.bytes > perPath) throw new Error(`git ls-files --stage 单路径输出超出上限（${perPath} bytes）`);
			match.hash = match.hash ? `${match.hash}\0${stage}` : stage;
		}
	}
	return index;
}

export async function snapshotWorkspace(
	cwd: string,
	includePaths: Set<string> = new Set(),
	signal?: AbortSignal,
	expectedGitRoot?: string,
): Promise<WorkspaceSnapshot> {
	throwIfAborted(signal, "工作区快照");
	const rootResult = await runCommand("git", ["rev-parse", "--show-toplevel"], cwd, { maxBytes: 4096, signal });
	if (rootResult.code !== 0) throw new Error("Worker 需要 Git 工作区以记录变更");
	// On POSIX even a CR immediately before Git's final LF belongs to the path.
	const terminator = process.platform === "win32" ? /\r?\n$/ : /\n$/;
	const gitRoot = fs.realpathSync(rootResult.stdout.toString("utf8").replace(terminator, ""));
	if (expectedGitRoot !== undefined && gitRoot !== expectedGitRoot) throw new Error("Git 工作区根目录已改变，无法验证变更");
	const statusPaths = await gitChangedPaths(gitRoot, signal);
	const paths = new Set(statusPaths);
	for (const file of includePaths) paths.add(file);
	const files: WorkspaceSnapshot["files"] = new Map();
	for (const batch of indexBatches(paths)) {
		const index = await readIndex(gitRoot, batch, signal);
		for (const [file, { hash }] of index) {
			throwIfAborted(signal, "工作区快照");
			files.set(file, { worktree: fileHash(path.join(gitRoot, file)), index: hash || null });
		}
	}
	return { gitRoot, cwd, statusPaths, files };
}

export async function changedSince(before: WorkspaceSnapshot, signal?: AbortSignal): Promise<{ changed: string[]; after: WorkspaceSnapshot }> {
	throwIfAborted(signal, "工作区变更校验");
	// Capture newly dirty paths and recheck previously dirty paths, including
	// those now clean, against the same status enumeration.
	const after = await snapshotWorkspace(before.cwd, before.statusPaths, signal, before.gitRoot);
	const changed = new Set<string>();
	for (const [relativePath, now] of after.files) {
		throwIfAborted(signal, "工作区变更校验");
		const old = before.files.get(relativePath);
		if (!old || old.worktree !== now.worktree || old.index !== now.index || before.statusPaths.has(relativePath) !== after.statusPaths.has(relativePath)) {
			changed.add(path.relative(before.cwd, path.join(before.gitRoot, relativePath)).replaceAll("\\", "/"));
		}
	}
	return { changed: [...changed].sort(), after };
}
