import { createWorkerEventProgress } from "./event-progress.ts";
import { WorkerEventLines } from "./event-lines.ts";
import { backendInvocation, createBackendAdapter } from "./backends.ts";
import { WorkerTranscriptWriter } from "./transcript.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { present } from "./callbacks.ts";
import { captureWorkerSession, workerSessionArgs, type WorkerSessionSnapshot } from "./session.ts";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildTaskPrompt, workerPromptBody } from "./prompt.ts";
import { resolveRoute, resolveTaskCwd } from "./config.ts";
import { WORKER_ALLOWED_PATHS_ENV, WORKER_CWD_ENV, WORKER_FORBIDDEN_PATHS_ENV, WORKER_MODE_ENV } from "./guard.ts";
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
	if (signal?.aborted || owner.closed) throw new Error("Worker 在等待执行槽位时已取消");
	const take = () => {
		owner.slots++;
		let released = false;
		return () => { if (!released) { released = true; releaseSlot(owner); } };
	};
	if (owner.slots < limit) return take();
	const slotWaiters = owner.waiters;
	return await new Promise<() => void>((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			const index = slotWaiters.indexOf(wake);
			if (index >= 0) slotWaiters.splice(index, 1);
			signal?.removeEventListener("abort", abortHandler);
			clearTimeout(timer);
		};
		const fail = (message: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error(message));
		};
		const wake = () => {
			if (owner.closed) return fail("Worker 在等待执行槽位时已取消");
			if (settled || owner.slots >= limit) return;
			settled = true;
			cleanup();
			resolve(take());
		};
		const abortHandler = () => fail("Worker 在等待执行槽位时已取消");
		const timer = setTimeout(() => fail("Worker 等待执行槽位超时"), timeoutMs);
		timer.unref();
		slotWaiters.push(wake);
		signal?.addEventListener("abort", abortHandler, { once: true });
	});
}

export function extractText(message: any): string {
	if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
	return message.content.filter((item: any) => item?.type === "text" && typeof item.text === "string").map((item: any) => item.text).join("\n");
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
	control?: { invocation?: { command: string; args: string[] }; managedTimeout?: boolean; owner?: WorkerOwner; sessionSnapshot?: WorkerSessionSnapshot; transcriptRoot?: string },
): Promise<ChildResult> {
	const owner = control?.owner ?? defaultOwner;
	const activities: WorkerUiActivity[] = [];
	let transcript: WorkerTranscriptWriter | undefined;
	let phase = "等待执行槽位";
	let phaseCode: WorkerPhaseCode = "waiting_slot";
	let lastEmitAt = 0;
	const emit = (force = false) => {
		const now = Date.now();
		if (!force && now - lastEmitAt < 150) return;
		lastEmitAt = now;
		present(() => onProgress?.({ phase, phaseCode, activities: activities.map((item) => ({ ...item })), ...eventProgress.snapshot(), actualModel: undefined, transcript: transcript ? { ...transcript.descriptor } : undefined }));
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
			truncated: false, activities: activities.map(item => ({ ...item })), ...eventProgress.snapshot(),
		};
	}

	emit(true);
	const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-worker-"));
	let release: (() => void) | undefined;
	try {
		const systemPath = path.join(tempDir, "worker-system.md");
		await fs.promises.writeFile(systemPath, systemPrompt, { encoding: "utf8", mode: 0o600 });
		const adapter = createBackendAdapter(route);
		let invocation = control?.invocation;
		if (!adapter) {
			const sessionArgs = await workerSessionArgs(task, cwd, tempDir, control?.sessionSnapshot);
			const guardEntry = fileURLToPath(new URL("./guard-entry.ts", import.meta.url));
			invocation ??= getPiInvocation(["--mode", "json", "--print", ...sessionArgs, "-e", guardEntry, "--no-skills", "--no-context-files", "--model", route.modelId, "--thinking", route.thinking, "--append-system-prompt", systemPath, prompt]);
		} else {
			invocation ??= backendInvocation(route, task, systemPrompt, systemPath, prompt);
		}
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
			let forceKillTimer: NodeJS.Timeout | undefined;
			let forceSettleTimer: NodeJS.Timeout | undefined;
			let groupCheckTimer: NodeJS.Timeout | undefined;
			let closedCode: number | undefined;
			let timeout: NodeJS.Timeout | undefined;
			const child = spawn(invocation!.command, invocation!.args, {
				cwd,
				shell: false,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					PI_WORKER_DEPTH: "1",
					PI_SKIP_VERSION_CHECK: "1",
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
				if (forceKillTimer) clearTimeout(forceKillTimer);
				if (forceSettleTimer) clearTimeout(forceSettleTimer);
				if (groupCheckTimer) clearTimeout(groupCheckTimer);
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
				resolve({ transcript: transcript ? { ...transcript.descriptor } : undefined, exitCode, stderr: stderr.slice(-16_384), assistantText, actualProvider, actualModel, stopReason, errorMessage, termination: diagnostic, aborted, timedOut, truncated, activities: activities.map((item) => ({ ...item })), ...eventProgress.snapshot() });
			};
			const checkClosedGroup = () => {
				if (settled || closedCode === undefined) return;
				// Windows retains the existing direct-child-only termination limitation.
				if (process.platform === "win32" || !child.pid || processGroupActive(child.pid) === false) {
					finish(closedCode);
					return;
				}
				groupCheckTimer = setTimeout(checkClosedGroup, 100);
				// Keep the cleanup alive even when the group leader closed all its pipes.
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
				const reportStop = () => {
					switch (stop) {
						case "cleanup": return setPhase("cleanup", "清理子进程");
						case "cancelled": return setPhase("cancelling", "正在取消", "failed");
						case "timed_out": return setPhase("terminating_timeout", "正在终止超时任务", "failed");
						case "output": return setPhase("terminating_output", "正在终止超限输出", "failed");
					}
				};
				// A cancellation during normal cleanup changes the result, not its fixed grace.
				if (alreadyCleaning) { reportStop(); return; }
				killProcessTree(child, "SIGTERM");
				forceKillTimer = setTimeout(() => {
					if (settled) return;
					killProcessTree(child, "SIGKILL");
					forceSettleTimer = setTimeout(() => {
						if (settled) return;
						errorMessage = `${errorMessage ?? "Worker 子进程终止失败"} [cleanup=${closedCode === undefined ? "FORCE_SETTLE_NO_CLOSE" : "FORCE_SETTLE_GROUP_UNCONFIRMED"}]`;
						// SIGKILL was sent to the original PGID. Bound unknown/unreapable
						// groups by the existing force-settle window, never extend grace.
						finish(1, closedCode !== undefined);
					}, WORKER_FORCE_SETTLE_MS);
					forceSettleTimer.unref();
				}, WORKER_TERMINATE_GRACE_MS);
				forceKillTimer.unref();
				// Install cleanup before notifying presentation code (including reentrancy).
				reportStop();
			};
			const abortHandler = () => terminate("abort");
			owner.stops.set(child, () => terminate("owner_shutdown"));
			// Managed calls use the runtime's fixed total task deadline (including Git checks).
			// Standalone callers retain the independent process deadline by default.
			if (!control?.managedTimeout) timeout = setTimeout(() => terminate("timeout"), Math.max(1, deadline - Date.now()));
			if (signal?.aborted) abortHandler(); else signal?.addEventListener("abort", abortHandler, { once: true });
			const processEvent = (event: any) => {
				if (!event || typeof event !== "object" || typeof event.type !== "string") throw new Error("invalid worker event");
				transcript?.record(event);
				if (event.type === "message_end" && event.message?.role === "assistant") {
					assistantText = extractText(event.message);
					actualProvider = event.message.provider || actualProvider;
					actualModel = event.message.model || actualModel;
					stopReason = event.message.stopReason;
					attemptError = event.message.errorMessage || (stopReason === "error" || stopReason === "aborted" ? `Assistant ${stopReason}` : undefined);
				}
				eventProgress.record(event);
			};
			const processLine = (line: string) => {
				try {
					const record = JSON.parse(line);
					for (const event of adapter ? adapter.translate(record) : [record]) processEvent(event);
				} catch { errorMessage ||= "Worker 协议事件无效"; transcript?.incomplete("protocol_error"); }
			};
			child.stdout!.on("data", (chunk: Buffer) => {
				if (settled) return;
				stdoutBytes += chunk.length;
				if (stdoutBytes > MAX_WORKER_STDOUT_BYTES) {
					errorMessage = `Worker 事件流超过 ${MAX_WORKER_STDOUT_BYTES} 字节安全上限`;
					truncated = true;
					terminate("output");
					return;
				}
				if (!stdoutLines.write(chunk, processLine)) {
					errorMessage = `Worker 协议行超过 ${MAX_WORKER_EVENT_LINE_BYTES} 字节安全上限`;
					truncated = true;
					terminate("output");
				}
			});
			child.stderr!.on("data", (chunk: Buffer) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-65_536); });
			(child as any).on("error", (error: Error) => {
				forgetChild(owner, child);
				diagnostic ??= { stage: "spawn", code: (error as NodeJS.ErrnoException).code ?? "SPAWN_ERROR", source: "spawn", parentPid: process.pid, workerPid: child.pid, ownerId: owner.id };
				errorMessage ||= `Worker spawn failed [code=${diagnostic.code} parent=${process.pid} owner=${owner.id}]: ${error.message}`;
				finish(1);
			});
			const reapDescendants = () => {
				if (!settled && !stop && process.platform !== "win32" && child.pid && processGroupActive(child.pid) !== false) terminate("cleanup");
			};
			// Descendants can hold inherited output pipes open after the leader exits,
			// so waiting for "close" before starting cleanup would deadlock until timeout.
			child.on("exit", reapDescendants);
			(child as any).on("close", (code: number | null, exitSignal: NodeJS.Signals | null) => {
				if (settled) { forgetChild(owner, child); return; }
				closedCode = code ?? 1;
				if (code !== 0 && !diagnostic) {
					diagnostic = { stage: "process", code: exitSignal ?? `EXIT_${code ?? "UNKNOWN"}`, source: "child_exit", parentPid: process.pid, workerPid: child.pid, ownerId: owner.id };
					// CLIs often report e.g. expired auth only on stderr: keep a short cleaned tail.
					const stderrTail = sanitizeUiText(stderr).replace(/\s+/g, " ").trim().slice(-300);
					errorMessage ||= `Worker 子进程异常退出 [code=${diagnostic.code} source=child_exit parent=${process.pid} worker=${child.pid ?? "unknown"} owner=${owner.id}]${stderrTail ? `: ${stderrTail}` : ""}`;
				}
				stdoutLines.end(processLine);
				try {
					for (const event of adapter?.flush() ?? []) processEvent(event);
				} catch { errorMessage ||= "Worker 协议事件无效"; transcript?.incomplete("protocol_error"); }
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
	const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
	try {
		const parsed = JSON.parse(cleaned);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start >= 0 && end > start) {
			try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
		}
		return null;
	}
}

export function isBlockedFailure(child: ChildResult): boolean {
	const text = `${child.stderr}\n${child.errorMessage ?? ""}\n${child.assistantText}`;
	return /(permission denied|unauthorized|authentication|not found|no such file|command not found|missing dependency|external service|network is unreachable|allowedpaths|git 工作区|权限|认证|不存在|缺少依赖)/i.test(text);
}

/** pi model ids already read provider/id; external routes get their backend as the provider. */
const routeModel = (route: Route): string => route.backend === "pi" ? route.modelId : `${route.backend}/${route.modelId}`;

export function baseExecution(task: WorkerTask, route: Route | null, attempt: number, warnings: string[]) {
	return {
		session_mode: task.sessionMode,
		requested_preset: task.preset,
		resolved_preset: route?.resolvedPreset ?? null,
		resolved_model_id: route ? routeModel(route) : null,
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

export async function executeTask(task: WorkerTask, config: RoutingConfig, warnings: string[], ctx: ExtensionContext, signal: AbortSignal | undefined, onProgress?: (patch: Partial<WorkerUiTask>) => void, hadConcurrentWriter: () => boolean = () => false, managedTimeout = false, owner: WorkerOwner = defaultOwner, sessionSnapshot?: WorkerSessionSnapshot): Promise<Record<string, any>> {
	const cwd = resolveTaskCwd(ctx.cwd, task.cwd);
	const report = (patch: Partial<WorkerUiTask>) => present(() => onProgress?.(patch));
	let route: Route | null = null;
	let before: WorkspaceSnapshot;
	let stage = "route_or_contract";
	let forkUnsupported: string | undefined;
	report({ status: "running", phase: "解析模型路由", phaseCode: "routing" });
	try {
		if (task.sessionMode !== "new" && task.sessionMode !== "fork") throw new Error(`无效 sessionMode: ${String(task.sessionMode)}`);
		route = resolveRoute(task, config, ctx);
		if (route.backend !== "pi" && task.sessionMode === "fork") {
			// Only pi can load the parent branch. Run as new, and say so in the contract and result.
			// The parent session is then never read.
			forkUnsupported = `${route.backend} 后端不支持 fork：本任务已按 new 执行，未继承主会话上下文`;
			task = { ...task, sessionMode: "new" };
			sessionSnapshot = undefined;
			route.routeReason.push(forkUnsupported);
			report({ sessionMode: "new" });
		}
		if (task.sessionMode === "fork" && !sessionSnapshot) {
			stage = "session_snapshot";
			sessionSnapshot = captureWorkerSession(ctx.sessionManager);
		}
		report({ resolvedPreset: route.resolvedPreset, modelId: routeModel(route), thinking: route.thinking, phase: "记录 Git 状态", phaseCode: "snapshot_workspace" });
		stage = "workspace_snapshot";
		before = await snapshotWorkspace(cwd, new Set(), signal);
		report({ phase: "Git 状态记录完成", phaseCode: "workspace_snapshotted" });
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const failure = failureDetails(stage, reason);
		return { status: "blocked", execution: baseExecution(task, route, 0, warnings), failure, summary: [reason], changed_files: [], validation: [], acceptance: [], findings: [], risks: [], out_of_scope: [], recommended_next_action: [] };
	}
	const systemPrompt = workerPromptBody(task.mode);
	report({ status: "running", resolvedPreset: route.resolvedPreset, modelId: routeModel(route), thinking: route.thinking, attempt: 1, phase: "启动 Worker", phaseCode: "starting" });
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
		{ managedTimeout, owner, sessionSnapshot },
	);
	report({ phase: "校验结果与修改范围", phaseCode: "validating", activities: child.activities, toolCalls: child.toolCalls, usage: child.usage, transcript: child.transcript });
	const parsed = parseStructuredResult(child.assistantText);
	let delta = { changed: [] as string[] };
	let deltaError: string | undefined;
	try { delta = await changedSince(before, signal); }
	catch (error) { deltaError = `未能校验最终 Git delta：${error instanceof Error ? error.message : String(error)}`; }
	// Evaluate overlap after the snapshot delta: the scheduler mutates this
	// execution context when a sibling starts after this task.
	const attribution = attributeChangedFiles(task, ctx.cwd, delta.changed, hadConcurrentWriter());
	// An external CLI resolves its own aliases (e.g. opus); only pi's registry id is comparable.
	const actualMismatch = route.backend === "pi" && Boolean(child.actualProvider && child.actualModel && `${child.actualProvider}/${child.actualModel}` !== route.modelId);
	let status: "completed" | "blocked" | "failed" = parsed?.status === "completed" || parsed?.status === "blocked" || parsed?.status === "failed" ? parsed.status : "failed";
	const risks = Array.isArray(parsed?.risks) ? [...parsed.risks] : [];
	if (route.backend === "claude" && task.mode !== "executor") risks.unshift("claude 后端只读模式仅禁用了编辑工具，Bash 未受限，只读仅靠提示词约束。");
	if (route.backend !== "pi" && task.mode === "executor") risks.unshift(`${route.backend} 后端未强制 allowedPaths/forbiddenPaths，实际修改以 changed_files 为准。`);
	if (forkUnsupported) risks.unshift(forkUnsupported);
	if (deltaError) { risks.push(deltaError); status = "failed"; }
	const overlapRisk = concurrentAttributionRisk(attribution);
	if (overlapRisk) risks.unshift(overlapRisk);
	if (child.aborted || child.timedOut || child.exitCode !== 0 || child.errorMessage || !parsed || actualMismatch) status = isBlockedFailure(child) ? "blocked" : "failed";
	if (actualMismatch) risks.push(`实际模型 ${child.actualProvider}/${child.actualModel} 与请求 ${route.modelId} 不一致`);
	if (child.truncated) risks.push("Worker 事件输出超过上限，已截断");
	const summary = Array.isArray(parsed?.summary) ? parsed.summary : [child.aborted ? "Worker 已取消" : child.timedOut ? "Worker 超时" : child.errorMessage || child.stderr || "Worker 未返回可解析 JSON"];
	let failure: ReturnType<typeof failureDetails> | undefined;
	if (status !== "completed") {
		const category = child.aborted ? "cancelled"
			: child.timedOut ? "timeout"
				: actualMismatch ? "model_mismatch"
					: status === "blocked" ? "worker_blocked"
						: child.truncated ? "protocol_output_limit"
							: child.exitCode !== 0 ? "process_exit"
								: child.errorMessage ? "runtime_error"
									: !parsed ? "invalid_result" : deltaError ? "workspace_delta" : "worker_failed";
		const reason = category === "model_mismatch" ? `实际模型与请求不一致: ${child.actualProvider}/${child.actualModel}`
			: category === "cancelled" ? child.errorMessage ?? "Worker 已取消"
				: category === "timeout" ? child.errorMessage ?? "Worker 超时"
					: category === "workspace_delta" ? deltaError!
					: String(child.errorMessage ?? summary[0] ?? child.stderr ?? "Worker 执行失败");
		failure = failureDetails(category, reason);
	}
	return {
		status,
		transcript: child.transcript,
		execution: { ...baseExecution(task, route, 1, warnings), actual_model_id: child.actualProvider && child.actualModel ? `${child.actualProvider}/${child.actualModel}` : routeModel(route), actual_thinking: route.thinking, usage: child.usage, exit_code: child.exitCode, timed_out: child.timedOut, cancelled: child.aborted, termination: child.termination },
		failure,
		summary,
		changed_files: attribution.changedFiles,
		validation: Array.isArray(parsed?.validation) ? parsed.validation : [],
		acceptance: Array.isArray(parsed?.acceptance) ? parsed.acceptance : [],
		findings: Array.isArray(parsed?.findings) ? parsed.findings : [],
		risks,
		out_of_scope: Array.isArray(parsed?.out_of_scope) ? parsed.out_of_scope : [],
		// No host placeholder; failure.next_action already carries the failure guidance.
		recommended_next_action: Array.isArray(parsed?.recommended_next_action) ? parsed.recommended_next_action : [],
	};
}
export function beginWorkerShutdown(owner: WorkerOwner = defaultOwner): void {
	if (owner.closed) return;
	owner.closed = true;
	for (const waiter of [...owner.waiters]) waiter();
	for (const stop of owner.stops.values()) stop();
}

function terminationSource(signal?: AbortSignal): string {
	const source = signal?.reason?.source;
	return ["task_timeout", "session_shutdown", "batch_cancel", "invocation_abort"].includes(source) ? source : "abort_signal";
}

