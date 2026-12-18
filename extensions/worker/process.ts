import { createWorkerEventProgress } from "./event-progress.ts";
import { WorkerEventLines } from "./event-lines.ts";
import { WorkerTranscriptWriter } from "./transcript.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { present } from "./callbacks.ts";
import { FORK_CACHE_ENV } from "./fork-cache.ts";
import { captureWorkerSession, workerSessionArgs, type WorkerSessionSnapshot } from "./session.ts";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildTaskPrompt, workerPromptBody } from "./prompt.ts";
import { DEFAULT_OPTIONS, resolveRoute, resolveTaskCwd } from "./config.ts";
import { ancestorPolicyEnv, WORKER_ALLOWED_PATHS_ENV, WORKER_CWD_ENV, WORKER_DELEGATION_ENV, WORKER_FORBIDDEN_PATHS_ENV, WORKER_MODE_ENV, WORKER_PRESET_ENV } from "./guard.ts";
import { attributeChangedFiles, changedSince, concurrentAttributionRisk, killProcessTree, processGroupActive, snapshotWorkspace } from "./security.ts";
import type { ChildProgress, ChildResult, Route, RoutingConfig, WorkerPhaseCode, WorkerTask, WorkerUiActivity, WorkerUiActivityStatus, WorkerUiTask, WorkspaceSnapshot } from "./types";
import { appendUiActivity, sanitizeUiText } from "./data.ts";

export interface WorkerOwner {
	readonly id: string;
	readonly children: Set<ChildProcess>;
	readonly stops: Map<ChildProcess, () => void>;
	readonly waiters: Array<() => void>;
	slots: number;
	closed: boolean;
	shutdown?: AbortController;
}
export function createWorkerOwner(): WorkerOwner {
	return { id: randomUUID(), children: new Set(), stops: new Map(), waiters: [], slots: 0, closed: false };
}
// Only live owners are retained. The stable registry spans loader/cache generations;
// its exit hook never closes over just the first module's children.
const exitKey = Symbol.for("pi.worker.liveOwners.v1");
const globals = globalThis as typeof globalThis & { [exitKey]?: { owners: Set<WorkerOwner> } };
if (!globals[exitKey]) {
	const registry = globals[exitKey] = { owners: new Set<WorkerOwner>() };
	process.once("exit", () => {
		for (const owner of registry.owners) for (const child of owner.children) killProcessTree(child, "SIGKILL");
	});
}
const exitOwners = globals[exitKey].owners;
const defaultOwner = createWorkerOwner();
const CANCELLED_DELTA_GRACE_MS = 2_000;
function forgetChild(owner: WorkerOwner, child: ChildProcess) {
	owner.children.delete(child);
	owner.stops.delete(child);
	if (!owner.children.size) exitOwners.delete(owner);
}
export const MAX_WORKER_EVENT_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_WORKER_STDOUT_BYTES = 64 * 1024 * 1024;
export const WORKER_TERMINATE_GRACE_MS = 3_000;
export const WORKER_FORCE_SETTLE_MS = 1_000;

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	if (currentScript && !currentScript.startsWith("/$bunfs/root/") && fs.existsSync(currentScript)) {
		const runtime = path.basename(process.execPath).toLowerCase();
		if (runtime === "node" || runtime === "node.exe" || runtime === "bun" || runtime === "bun.exe") return { command: process.execPath, args: [currentScript, ...args] };
		return { command: currentScript, args };
	}
	return { command: "pi", args };
}

function releaseSlot(owner: WorkerOwner): void {
	owner.slots = Math.max(0, owner.slots - 1);
	for (const waiter of [...owner.waiters]) waiter();
}

export async function acquireSlot(limit: number, signal: AbortSignal | undefined, timeoutMs: number, owner: WorkerOwner = defaultOwner): Promise<() => void> {
	const cancelled = "Worker 在等待执行槽位时已取消";
	if (signal?.aborted || owner.closed) throw new Error(cancelled);
	const take = () => {
		owner.slots++;
		let released = false;
		return () => { if (!released) { released = true; releaseSlot(owner); } };
	};
	if (owner.slots < limit) return take();
	const slotWaiters = owner.waiters;
	return await new Promise<() => void>((resolve, reject) => {
		let settled = false;
		const settle = (error?: string) => {
			if (settled || (!error && owner.slots >= limit)) return;
			settled = true;
			const index = slotWaiters.indexOf(wake);
			if (index >= 0) slotWaiters.splice(index, 1);
			signal?.removeEventListener("abort", abortHandler);
			clearTimeout(timer);
			if (error) reject(new Error(error));
			else resolve(take());
		};
		const wake = () => settle(owner.closed ? cancelled : undefined);
		const abortHandler = () => settle(cancelled);
		const timer = setTimeout(() => settle("Worker 等待执行槽位超时"), timeoutMs).unref();
		slotWaiters.push(wake);
		signal?.addEventListener("abort", abortHandler, { once: true });
	});
}

export function extractText(message: any): string {
	if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
	return message.content.filter((item: any) => item?.type === "text" && typeof item.text === "string").map((item: any) => item.text).join("\n");
}

export function currentWorkerDepth(): number {
	const depth = Number(process.env.PI_WORKER_DEPTH || "0");
	// Malformed depth must not be treated as an unrestricted primary session.
	return Number.isSafeInteger(depth) && depth >= 0 ? depth : Infinity;
}

export async function runPiWorker(
	task: WorkerTask,
	route: Route,
	cwd: string,
	systemPrompt: string,
	prompt: string,
	signal: AbortSignal | undefined,
	timeoutMs: number,
	concurrencyLimit: number,
	onProgress?: (progress: ChildProgress) => void,
	control?: { maxDepth?: number; invocation?: { command: string; args: string[] }; managedTimeout?: boolean; owner?: WorkerOwner; sessionSnapshot?: WorkerSessionSnapshot; transcriptRoot?: string },
): Promise<ChildResult> {
	const depth = currentWorkerDepth();
	const maxDepth = control?.maxDepth ?? DEFAULT_OPTIONS.maxDepth;
	if (depth >= maxDepth) throw new Error(`Worker 已达到 maxDepth=${maxDepth}`);
	const owner = control?.owner ?? defaultOwner;
	const activities: WorkerUiActivity[] = [];
	let transcript: WorkerTranscriptWriter | undefined;
	let phase = "等待执行槽位";
	let phaseCode: WorkerPhaseCode = "waiting_slot";
	const snapshot = () => ({ activities: activities.map(item => ({ ...item })), ...eventProgress.snapshot() });
	let lastEmitAt = 0;
	const emit = (force = false) => {
		const now = Date.now();
		if (!force && now - lastEmitAt < 150) return;
		lastEmitAt = now;
		present(() => onProgress?.({ phase, phaseCode, ...snapshot(), actualModel: undefined, transcript: transcript ? { ...transcript.descriptor } : undefined }));
	};
	const setPhase = (code: WorkerPhaseCode, value: string, status: WorkerUiActivityStatus = "running") => {
		phase = value;
		phaseCode = code;
		for (const activity of activities) {
			if (activity.type === "phase" && activity.status === "running") activity.status = "completed";
		}
		appendUiActivity(activities, { id: `phase:${code}`, type: "phase", phaseCode: code, status, label: value, at: Date.now() });
		emit(true);
	};
	const eventProgress = createWorkerEventProgress(activities, emit);

	function stoppedBeforeLaunch(stage: "slot" | "spawn", source: string, errorMessage: string): ChildResult {
		const timedOut = source === "task_timeout" || source === "slot_timeout";
		const timeoutLabel = stage === "slot" ? "等待执行槽位超时" : "已超时";
		setPhase(timedOut ? "timed_out" : "cancelled", timedOut ? timeoutLabel : "已取消", "failed");
		return {
			exitCode: 1, stderr: "", assistantText: "", errorMessage, aborted: !timedOut, timedOut,
			termination: { stage, code: source, source, parentPid: process.pid, ownerId: owner.id },
			truncated: false, ...snapshot(),
		};
	}

	emit(true);
	const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-worker-"));
	let release: (() => void) | undefined;
	try {
		const systemPath = path.join(tempDir, "worker-system.md");
		await fs.promises.writeFile(systemPath, systemPrompt, { encoding: "utf8", mode: 0o600 });
		const cacheHint = task.sessionMode === "fork" ? control?.sessionSnapshot?.cacheHint : undefined;
		const sessionArgs = await workerSessionArgs(task, cwd, tempDir, control?.sessionSnapshot);
		const entry = fileURLToPath(new URL(task.allowDelegation && depth + 1 < maxDepth ? "./index.ts" : "./guard-entry.ts", import.meta.url));
		const invocation = control?.invocation ?? getPiInvocation(["--mode", "json", "--print", ...sessionArgs, "-e", entry, "--no-skills", "--no-context-files", "--model", route.modelId, "--thinking", route.thinking, "--append-system-prompt", systemPath, prompt]);
		const deadline = Date.now() + timeoutMs;
		try {
			release = await acquireSlot(concurrencyLimit, signal, timeoutMs, owner);
		} catch (error) {
			const source = signal?.aborted ? terminationSource(signal) : owner.closed ? "owner_shutdown" : "slot_timeout";
			return stoppedBeforeLaunch("slot", source, `${error instanceof Error ? error.message : String(error)} [stage=slot source=${source} parent=${process.pid} owner=${owner.id}]`);
		}
		// Shutdown can run between slot acquisition and this continuation.
		if (owner.closed || signal?.aborted) {
			const source = signal?.aborted ? terminationSource(signal) : "owner_shutdown";
			return stoppedBeforeLaunch("spawn", source, `Worker 启动前已终止 [source=${source} parent=${process.pid} owner=${owner.id}]`);
		}
		setPhase("slot_acquired", "已获得槽位");
		transcript = new WorkerTranscriptWriter({ cwd, prompt, root: control?.transcriptRoot });
		emit(true);
		return await new Promise<ChildResult>((resolve) => {
			let diagnostic: ChildResult["termination"];
			const stdoutLines = new WorkerEventLines(MAX_WORKER_EVENT_LINE_BYTES);
			let stderr = "";
			let assistantText = "";
			let actualProvider: string | undefined;
			let actualModel: string | undefined;
			let stopReason: string | undefined;
			let attemptError: string | undefined;
			let errorMessage: string | undefined; // Terminal process/protocol errors survive later model attempts.
			let truncated = false;
			let stop: "cleanup" | "cancelled" | "timed_out" | "output" | undefined;
			let settled = false;
			let stdoutBytes = 0;
			let escalationTimer: NodeJS.Timeout | undefined;
			let groupCheckTimer: NodeJS.Timeout | undefined;
			let closedCode: number | undefined;
			let timeout: NodeJS.Timeout | undefined;
			const child = spawn(invocation.command, invocation.args, {
				cwd,
				shell: false,
				// Keep the subtree in the first Worker's process group for root cancellation.
				detached: depth === 0 && process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					...ancestorPolicyEnv(),
					[FORK_CACHE_ENV]: cacheHint?.modelId === route.modelId ? JSON.stringify(cacheHint) : undefined,
					PI_WORKER_DEPTH: String(depth + 1),
					PI_SKIP_VERSION_CHECK: "1",
					[WORKER_DELEGATION_ENV]: task.allowDelegation ? "1" : "0",
					[WORKER_PRESET_ENV]: task.preset,
					[WORKER_MODE_ENV]: task.mode,
					[WORKER_CWD_ENV]: cwd,
					[WORKER_ALLOWED_PATHS_ENV]: JSON.stringify(task.allowedPaths ?? []),
					[WORKER_FORBIDDEN_PATHS_ENV]: JSON.stringify(task.forbiddenPaths ?? []),
				},

			});
			owner.children.add(child);
			exitOwners.add(owner);
			const finish = (exitCode: number, childClosed = true) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				clearTimeout(escalationTimer);
				clearTimeout(groupCheckTimer);
				signal?.removeEventListener("abort", abortHandler);
				if (childClosed) forgetChild(owner, child);
				const aborted = stop === "cancelled", timedOut = stop === "timed_out";
				errorMessage = [errorMessage, attemptError].filter(Boolean).join(": ") || undefined;
				const outcome = aborted ? "cancelled" : timedOut ? "timed_out" : exitCode === 0 && !errorMessage ? "completed" : "failed";
				transcript?.finish(outcome);
				phaseCode = outcome;
				phase = { cancelled: "已取消", timed_out: "已超时", completed: "子进程已完成", failed: "子进程失败" }[outcome];
				for (const activity of activities) {
					if (activity.status !== "running") continue;
					activity.status = activity.type === "tool" && outcome !== "completed" ? "failed" : "completed";
				}
				appendUiActivity(activities, { id: "phase:finished", type: "phase", phaseCode, status: outcome === "completed" ? "completed" : "failed", label: phase, detail: errorMessage, at: Date.now() });
				emit(true);
				resolve({ transcript: transcript ? { ...transcript.descriptor } : undefined, exitCode, stderr: stderr.slice(-16_384), assistantText, actualProvider, actualModel, stopReason, errorMessage, termination: diagnostic, aborted, timedOut, truncated, ...snapshot() });
			};
			// Windows retains the existing direct-child-only termination limitation.
			const groupMayBeActive = () => depth === 0 && process.platform !== "win32" && child.pid && processGroupActive(child.pid) !== false;
			const checkClosedGroup = () => {
				if (settled || closedCode === undefined) return;
				if (!groupMayBeActive()) return finish(closedCode);
				// Keep the cleanup alive even when the group leader closed all its pipes.
				groupCheckTimer = setTimeout(checkClosedGroup, 100);
			};
			const startCleanup = () => {
				killProcessTree(child, "SIGTERM");
				escalationTimer = setTimeout(() => {
					if (settled) return;
					killProcessTree(child, "SIGKILL");
					escalationTimer = setTimeout(() => {
						if (settled) return;
						errorMessage = `${errorMessage ?? "Worker 子进程终止失败"} [cleanup=${closedCode === undefined ? "FORCE_SETTLE_NO_CLOSE" : "FORCE_SETTLE_GROUP_UNCONFIRMED"}]`;
						// SIGKILL was sent to the original PGID. Bound unknown/unreapable
						// groups by the existing force-settle window, never extend grace.
						finish(1, closedCode !== undefined);
					}, WORKER_FORCE_SETTLE_MS).unref();
				}, WORKER_TERMINATE_GRACE_MS).unref();
			};
			const terminate = (reason: "abort" | "timeout" | "output" | "owner_shutdown" | "cleanup") => {
				if (settled || (stop && stop !== "cleanup")) return;
				const alreadyCleaning = stop === "cleanup";
				const source = reason === "abort" ? terminationSource(signal) : reason;
				if (reason === "cleanup") stop = "cleanup";
				else {
					stop = reason === "output" ? "output" : reason === "timeout" || source === "task_timeout" ? "timed_out" : "cancelled";
					if (reason === "output") transcript?.incomplete("protocol_error");
					diagnostic ??= { stage: "process", code: source, source, parentPid: process.pid, workerPid: child.pid, ownerId: owner.id };
					errorMessage ||= `Worker 已终止 [source=${source} parent=${process.pid} worker=${child.pid ?? "unknown"} owner=${owner.id}]`;
				}
				// A cancellation during normal cleanup changes the result, not its fixed grace.
				// Install cleanup before notifying presentation code (including reentrancy).
				if (!alreadyCleaning) startCleanup();
				switch (stop) {
					case "cleanup": return setPhase("cleanup", "清理子进程");
					case "cancelled": return setPhase("cancelling", "正在取消", "failed");
					case "timed_out": return setPhase("terminating_timeout", "正在终止超时任务", "failed");
					case "output": return setPhase("terminating_output", "正在终止超限输出", "failed");
				}
			};
			const abortHandler = () => terminate("abort");
			owner.stops.set(child, () => terminate("owner_shutdown"));
			// The runtime deadline cancels managed work; final Git evidence gets a separate grace period.
			// Standalone callers retain the independent process deadline by default.
			if (!control?.managedTimeout) timeout = setTimeout(() => terminate("timeout"), Math.max(1, deadline - Date.now()));
			if (signal?.aborted) abortHandler(); else signal?.addEventListener("abort", abortHandler, { once: true });
			const processLine = (line: string) => {
				try {
					const event = JSON.parse(line);
					if (!event || typeof event !== "object" || typeof event.type !== "string") throw new Error("invalid worker event");
					transcript?.record(event);
					if (event.type === "message_end" && event.message?.role === "assistant") {
						const message = event.message;
						assistantText = extractText(message);
						actualProvider = message.provider || actualProvider;
						actualModel = message.model || actualModel;
						stopReason = message.stopReason;
						attemptError = message.errorMessage || (stopReason === "error" || stopReason === "aborted" ? `Assistant ${stopReason}` : undefined);
					}
					eventProgress.record(event);
				} catch { errorMessage ||= "Worker 协议事件无效"; transcript?.incomplete("protocol_error"); }
			};
			child.stdout.on("data", (chunk: Buffer) => {
				if (settled) return;
				stdoutBytes += chunk.length;
				if (stdoutBytes > MAX_WORKER_STDOUT_BYTES) errorMessage = `Worker 事件流超过 ${MAX_WORKER_STDOUT_BYTES} 字节安全上限`;
				else if (!stdoutLines.write(chunk, processLine)) errorMessage = `Worker 协议行超过 ${MAX_WORKER_EVENT_LINE_BYTES} 字节安全上限`;
				else return;
				truncated = true;
				terminate("output");
			});
			child.stderr.on("data", (chunk: Buffer) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-65_536); });
			child.on("error", (error: NodeJS.ErrnoException) => {
				if (settled) return forgetChild(owner, child);
				diagnostic ??= { stage: "spawn", code: error.code ?? "SPAWN_ERROR", source: "spawn", parentPid: process.pid, workerPid: child.pid, ownerId: owner.id };
				errorMessage ||= `Worker spawn failed [code=${diagnostic.code} parent=${process.pid} owner=${owner.id}]: ${error.message}`;
				finish(1);
			});
			const reapDescendants = () => {
				if (!settled && !stop && groupMayBeActive()) terminate("cleanup");
			};
			// Descendants can hold inherited output pipes open after the leader exits,
			// so waiting for "close" before starting cleanup would deadlock until timeout.
			child.on("exit", reapDescendants);
			child.on("close", (code, exitSignal) => {
				if (settled) { forgetChild(owner, child); return; }
				closedCode = code ?? 1;
				if (code !== 0 && !diagnostic) {
					diagnostic = { stage: "process", code: exitSignal ?? `EXIT_${code ?? "UNKNOWN"}`, source: "child_exit", parentPid: process.pid, workerPid: child.pid, ownerId: owner.id };
					// CLIs often report e.g. expired auth only on stderr: keep a short cleaned tail.
					const stderrTail = sanitizeUiText(stderr).replace(/\s+/g, " ").trim().slice(-300);
					errorMessage ||= `Worker 子进程异常退出 [code=${diagnostic.code} source=child_exit parent=${process.pid} worker=${child.pid ?? "unknown"} owner=${owner.id}]${stderrTail ? `: ${stderrTail}` : ""}`;
				}
				stdoutLines.end(processLine);
				reapDescendants();
				if (stop) checkClosedGroup();
				else finish(closedCode);
			});
		});
	} finally {
		transcript?.finish("failed");
		release?.();
		await fs.promises.rm(tempDir, { recursive: true, force: true });
	}
}

export function parseStructuredResult(text: string): Record<string, any> | null {
	let cleaned = text.trim().replace(/^```(?:json)?\s*/i, "");
	// Check the fence first: an unanchored whitespace prefix can rescan a long run quadratically.
	if (cleaned.endsWith("```")) cleaned = cleaned.slice(0, -3).trimEnd();
	try {
		const parsed = JSON.parse(cleaned);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start < 0 || end <= start || (start === 0 && end === cleaned.length - 1)) return null;
		try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
	}
}

export function isBlockedFailure(child: ChildResult): boolean {
	const blocked = /permission denied|unauthorized|authentication|not found|no such file|command not found|missing dependency|external service|network is unreachable|allowedpaths|git 工作区|权限|认证|不存在|缺少依赖/i;
	return blocked.test(child.stderr) || blocked.test(child.errorMessage ?? "") || blocked.test(child.assistantText);
}

export function baseExecution(task: WorkerTask, route: Route | null, attempt: number, warnings: string[]) {
	return {
		session_mode: task.sessionMode,
		requested_preset: task.preset,
		resolved_preset: route?.resolvedPreset ?? null,
		resolved_model_id: route?.modelId ?? null,
		resolved_thinking: route?.thinking ?? null,
		attempt,
		route_reason: route?.routeReason ?? [],
		warnings,
	};
}

export function failureDetails(category: string, reason: string) {
	return {
		category,
		reason,
		retryable: false,
		next_action: "由主 Agent 直接检查并处理失败原因；不要自动重复调用 Worker。",
	};
}

async function finalDelta(before: WorkspaceSnapshot, owner: WorkerOwner, signal: AbortSignal | undefined, child: ChildResult) {
	if (owner.closed) throw new Error("Worker 会话已关闭");
	const shutdown = owner.shutdown ??= new AbortController();
	// Normal checks retain only the per-command Git timeouts. Cancellation starts
	// one grace period for the whole delta, but shutdown interrupts it immediately.
	const grace = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	const onCancel = () => { timer = setTimeout(() => grace.abort(), CANCELLED_DELTA_GRACE_MS).unref(); };
	if (signal?.aborted || child.aborted || child.timedOut) onCancel();
	else signal?.addEventListener("abort", onCancel, { once: true });
	try {
		return await changedSince(before, AbortSignal.any([shutdown.signal, grace.signal]));
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onCancel);
	}
}

export async function executeTask(task: WorkerTask, config: RoutingConfig, warnings: string[], ctx: ExtensionContext, signal: AbortSignal | undefined, onProgress?: (patch: Partial<WorkerUiTask>) => void, hadConcurrentWriter: () => boolean = () => false, managedTimeout = false, owner: WorkerOwner = defaultOwner, sessionSnapshot?: WorkerSessionSnapshot): Promise<Record<string, any>> {
	const cwd = resolveTaskCwd(ctx.cwd, task.cwd);
	const report = (patch: Partial<WorkerUiTask>) => present(() => onProgress?.(patch));
	let route: Route | null = null;
	let before: WorkspaceSnapshot;
	let stage = "route_or_contract";
	report({ status: "running", phase: "解析模型路由", phaseCode: "routing" });
	try {
		if (task.sessionMode !== "new" && task.sessionMode !== "fork") throw new Error(`无效 sessionMode: ${String(task.sessionMode)}`);
		route = resolveRoute(task, config, ctx);
		if (task.sessionMode === "fork" && !sessionSnapshot) {
			stage = "session_snapshot";
			sessionSnapshot = captureWorkerSession(ctx.sessionManager);
		}
		report({ resolvedPreset: route.resolvedPreset, modelId: route.modelId, thinking: route.thinking, phase: "记录 Git 状态", phaseCode: "snapshot_workspace" });
		stage = "workspace_snapshot";
		before = await snapshotWorkspace(cwd, new Set(), signal);
		report({ phase: "Git 状态记录完成", phaseCode: "workspace_snapshotted" });
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const failure = failureDetails(stage, reason);
		return { status: "blocked", execution: baseExecution(task, route, 0, warnings), failure, summary: [reason], changed_files: [], validation: [], acceptance: [], findings: [], risks: [], out_of_scope: [], recommended_next_action: [] };
	}
	const systemPrompt = workerPromptBody(task.mode);
	report({ status: "running", resolvedPreset: route.resolvedPreset, modelId: route.modelId, thinking: route.thinking, attempt: 1, phase: "启动 Worker", phaseCode: "starting" });
	const child = await runPiWorker(
		task,
		route,
		cwd,
		systemPrompt,
		buildTaskPrompt(task, before),
		signal,
		config.defaultTimeoutMs,
		config.maxConcurrentWorkers,
		(progress) => report({ phase: progress.phase, phaseCode: progress.phaseCode, activities: progress.activities, toolCalls: progress.toolCalls, usage: progress.usage, transcript: progress.transcript }),
		{ managedTimeout, owner, sessionSnapshot, maxDepth: config.maxDepth },
	);
	report({ phase: "校验结果与修改范围", phaseCode: "validating", activities: child.activities, toolCalls: child.toolCalls, usage: child.usage, transcript: child.transcript });
	const parsed = parseStructuredResult(child.assistantText);
	let delta = { changed: [] as string[] };
	let deltaError: string | undefined;
	try { delta = await finalDelta(before, owner, signal, child); }
	catch (error) { deltaError = `未能校验最终 Git delta：${error instanceof Error ? error.message : String(error)}`; }
	// Evaluate overlap after the snapshot delta: the scheduler mutates this
	// execution context when a sibling starts after this task.
	const attribution = attributeChangedFiles(task, ctx.cwd, delta.changed, hadConcurrentWriter());
	const actualModel = child.actualProvider && child.actualModel ? `${child.actualProvider}/${child.actualModel}` : route.modelId;
	const actualMismatch = actualModel !== route.modelId;
	let status: "completed" | "blocked" | "failed" = parsed?.status === "completed" || parsed?.status === "blocked" ? parsed.status : "failed";
	const list = (value: unknown) => Array.isArray(value) ? value : [];
	const risks = [...list(parsed?.risks)];
	if (deltaError) { risks.push(deltaError); status = "failed"; }
	const overlapRisk = concurrentAttributionRisk(attribution);
	if (overlapRisk) risks.unshift(overlapRisk);
	if (child.aborted || child.timedOut || child.exitCode !== 0 || child.errorMessage || !parsed || actualMismatch) status = isBlockedFailure(child) ? "blocked" : "failed";
	if (actualMismatch) risks.push(`实际模型 ${actualModel} 与请求 ${route.modelId} 不一致`);
	if (child.truncated) risks.push("Worker 事件输出超过上限，已截断");
	// Managed tasks apply late cancellation in runtime.finish. A standalone task
	// can still be cancelled during validation without terminating its child.
	let { aborted: cancelled, timedOut } = child;
	if (!managedTimeout && signal?.aborted && !child.termination && child.exitCode === 0 && !child.errorMessage) {
		status = "failed";
		timedOut = terminationSource(signal) === "task_timeout";
		cancelled = !timedOut;
	}
	const summary = Array.isArray(parsed?.summary) ? parsed.summary : [cancelled ? "Worker 已取消" : timedOut ? "Worker 超时" : child.errorMessage || child.stderr || "Worker 未返回可解析 JSON"];
	let failure: ReturnType<typeof failureDetails> | undefined;
	if (status !== "completed") {
		const failed = (category: string, reason?: string) =>
			failureDetails(category, reason ?? String(child.errorMessage ?? summary[0] ?? child.stderr ?? "Worker 执行失败"));
		if (cancelled) failure = failed("cancelled", child.errorMessage ?? "Worker 已取消");
		else if (timedOut) failure = failed("timeout", child.errorMessage ?? "Worker 超时");
		else if (actualMismatch) failure = failed("model_mismatch", `实际模型与请求不一致: ${actualModel}`);
		else if (status === "blocked") failure = failed("worker_blocked");
		else if (child.truncated) failure = failed("protocol_output_limit");
		else if (child.exitCode !== 0) failure = failed("process_exit");
		else if (child.errorMessage) failure = failed("runtime_error");
		else if (!parsed) failure = failed("invalid_result");
		else if (deltaError) failure = failed("workspace_delta", deltaError);
		else failure = failed("worker_failed");
	}
	return {
		status,
		transcript: child.transcript,
		execution: { ...baseExecution(task, route, 1, warnings), actual_model_id: actualModel, actual_thinking: route.thinking, usage: child.usage, exit_code: child.exitCode, timed_out: timedOut, cancelled, termination: child.termination },
		failure,
		summary,
		changed_files: attribution.changedFiles,
		validation: list(parsed?.validation),
		acceptance: list(parsed?.acceptance),
		findings: list(parsed?.findings),
		risks,
		out_of_scope: list(parsed?.out_of_scope),
		// No host placeholder; failure.next_action already carries the failure guidance.
		recommended_next_action: list(parsed?.recommended_next_action),
	};
}
export function beginWorkerShutdown(owner: WorkerOwner = defaultOwner): void {
	if (owner.closed) return;
	owner.closed = true;
	owner.shutdown?.abort();
	for (const waiter of [...owner.waiters]) waiter();
	for (const stop of owner.stops.values()) stop();
}

function terminationSource(signal?: AbortSignal): string {
	const source = signal?.reason?.source;
	return ["task_timeout", "session_shutdown", "batch_cancel", "invocation_abort"].includes(source) ? source : "abort_signal";
}

