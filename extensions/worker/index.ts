import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { MODES, SESSION_MODES, agentDir, loadRoutingConfig, supportedThinking, validateTask } from "./config.ts";
import { WORKER_USAGE_EVENT, type WorkerUsageSnapshot } from "./events.ts";
import { registerWorkerWriteGuard, validateNestedMode, WORKER_DELEGATION_ENV, WORKER_MODE_ENV, WORKER_PRESET_ENV } from "./guard.ts";
import { registerForkCache } from "./fork-cache.ts";
import { delegationPrompt } from "./prompt.ts";
import { captureWorkerSession, type WorkerSessionSnapshot } from "./session.ts";
import { beginWorkerShutdown, createWorkerOwner, currentWorkerDepth, executeTask } from "./process.ts";
import { workerTaskScopesConflict } from "./security.ts";
import { saveWorkerSettings } from "./settings.ts";
import { getCapability, registerCapability, registerSessionActivity } from "./capabilities.ts";
import { WorkerTranscriptReader } from "./transcript-reader.ts";
import { notifyFrontendEvent } from "./frontend.ts";
import { PRESETS, WORKER_CAPABILITY, modeEnabled, type WorkerCapability, type WorkerSessionView, type WorkerStateChange } from "./api.ts";
import type { WorkerToolInput, WorkerUiDetails } from "./types";
import { compactWorkerResult, emptyWorkerUsage, modelVisibleResult, sanitizeStructuredValue, sanitizeUiDetails, sanitizeUiText, serializePayload, truncateUtf8Text } from "./data.ts";
import { WorkerRuntime, type Batch } from "./runtime.ts";
import { present } from "./callbacks.ts";
import { workerBranchSnapshots, WORKER_SNAPSHOT_ENTRY } from "./history.ts";

/** Shared by nested sessions, which run without skills. */
export const NESTED_TOOL_DESCRIPTION = `Delegate bounded, verifiable tasks. Preset: normal for ordinary work, deep for difficult work. Every task requires explicit preset and sessionMode. Choose each task's sessionMode yourself: new if self-contained, fork if history matters; do not ask the user. Bundle tiny same-scope checks.
ONE unfinished batch per session. Start: {tasks:[...]}, all parallel tasks in one array. Continue: {batchId}. Cancel: {batchId,cancel:true}. Never mix these forms.
Omit allowDelegation unless that Worker may itself delegate within maxDepth.`;
export const TOOL_DESCRIPTION = `${NESTED_TOOL_DESCRIPTION}
Read the worker-orchestration skill for non-trivial delegation.`;

export const TaskSchema = Type.Object({
	mode: StringEnum(MODES),
	title: Type.Optional(Type.String({ description: "Short UI label (10–30 chars), written yourself, not a truncated objective." })),
	objective: Type.String({ minLength: 1 }),
	preset: StringEnum(PRESETS),
	sessionMode: StringEnum(SESSION_MODES, { description: "fork snapshots the current branch at batch start; new starts fresh." }),
	context: Type.Optional(Type.String()),
	relevantFiles: Type.Optional(Type.Array(Type.String({ description: "Read-only hints; may be absolute or outside cwd." }))),
	allowedPaths: Type.Optional(Type.Array(Type.String({ description: "Required for executor. Relative to cwd: exact (or new) files or globs; directory contents as dir/**, not dir or dir/." }))),
	forbiddenPaths: Type.Optional(Type.Array(Type.String({ description: "Write exclusions; same syntax as allowedPaths." }))),
	acceptanceCriteria: Type.Optional(Type.Array(Type.String())),
	cwd: Type.Optional(Type.String({ description: "Existing subdirectory relative to main agent cwd; no absolute paths or escapes." })),
	allowDelegation: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export const InputSchema = Type.Object({
	tasks: Type.Optional(Type.Array(TaskSchema, { minItems: 1, maxItems: 12 })),
	batchId: Type.Optional(Type.String({ minLength: 1 })),
	cancel: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });

/** Validate at execution too: direct callers must not bypass schema or mode constraints. */
export function validateWorkerInput(input: unknown): asserts input is WorkerToolInput {
	if (!Check(InputSchema, input)) throw new Error("worker 参数错误：字段、类型或数量无效（不接受未知字段）");
	if (input.batchId !== undefined) {
		if (!input.batchId.trim() || "tasks" in input) throw new Error("worker 参数错误：batchId 不能与 tasks 混用");
	} else {
		if (!input.tasks) throw new Error("worker 参数错误：启动必须提供 tasks 数组");
		if ("cancel" in input) throw new Error("worker 参数错误：cancel 必须提供 batchId");
	}
}

const respond = <T>(text: string, details: T) => ({ content: [{ type: "text" as const, text }], details });

function livePreview(value: string): string {
	// Redact before either cut: a secret may cross a newline or the byte limit.
	return truncateUtf8Text(sanitizeUiText(value).split(/[\r\n\u2028\u2029]/, 1)[0]!, 384);
}

/** Project only card fields for onUpdate. Never walk reports, objectives or activity history. */
function liveBatchUiSnapshot({ id, ui }: Batch): WorkerUiDetails {
	return {
		kind: ui.kind, batchId: id, originToolCallId: ui.originToolCallId, revision: ui.revision,
		snapshotAt: Date.now(), startedAt: ui.startedAt, finishedAt: ui.finishedAt,
		limit: ui.limit, total: ui.total, completed: ui.completed,
		tasks: ui.tasks.map((task) => {
			const latest = task.activities.at(-1);
			return {
				index: task.index, mode: task.mode, title: task.title === undefined ? undefined : livePreview(task.title), objective: "",
				status: task.status, phase: livePreview(task.phase), phaseCode: task.phaseCode,
				startedAt: task.startedAt, finishedAt: task.finishedAt, sessionMode: task.sessionMode,
				requestedPreset: task.requestedPreset, resolvedPreset: task.resolvedPreset, attempt: task.attempt,
				modelId: task.modelId === undefined ? undefined : truncateUtf8Text(sanitizeUiText(task.modelId), 16 * 1024), thinking: task.thinking,
				toolCalls: task.toolCalls, usage: { ...task.usage }, transcript: task.transcript && { ...task.transcript },
				activities: latest ? [{
					id: latest.id, type: latest.type, phaseCode: latest.phaseCode, status: latest.status,
					at: latest.at, contextSizeEstimate: latest.contextSizeEstimate, label: livePreview(latest.label),
					detail: latest.detail === undefined ? undefined : livePreview(latest.detail),
				}] : [],
			};
		}),
	};
}

/** Full sanitized, detached view for lookup, persistence and serialized tool results. */
export function batchUiSnapshot(batch: Batch): WorkerUiDetails {
	const details = sanitizeUiDetails(batch.ui);
	details.batchId = batch.id;
	// sanitizeUiDetails already detaches transcripts and preserves opaque Pi routing IDs.
	details.originToolCallId = batch.ui.originToolCallId;
	details.controlErrors = details.controlErrors?.map(({ toolCallId, message }) => ({ toolCallId, message }));
	details.snapshotAt = Date.now();
	return details;
}

/** Keep IDs/control state outside result compression so truncation cannot strand a batch. */
export function batchResponse(batch: Batch) {
	// The serialized payload is also exposed in UI details: never share runtime results.
	const results = batch.tasks.map(({ result, state }) => result == null ? { status: state } : structuredClone(result));
	const resultPayload = { status: results.every((item) => item.status === "completed") ? "completed" : "partial", results };
	// A finished batch is completed/partial, never running/cancelling: status alone marks it done.
	const envelope = batch.finished ? { batchId: batch.id, status: resultPayload.status, result: null } : {
		batchId: batch.id,
		status: batch.cancelled ? "cancelling" : "running",
		finished: false,
		tasks: batch.tasks.map((task) => ({ taskId: task.id, status: task.state === "finished" ? task.result?.status : task.state })),
		result: null,
		next_action: "Call worker({batchId}) to await completion, or worker({batchId, cancel:true}) to cancel and clean up. Active tasks retain path locks.",
	};
	// Control metadata must survive, but still counts toward the tool text budget.
	const overhead = Buffer.byteLength(JSON.stringify(envelope), "utf8") - 4;
	// UI details keep each task's full result; only the model-facing copy is pruned.
	const compressed = serializePayload(resultPayload, batch.maxOutputBytes - overhead, (result, index) => modelVisibleResult(result, batch.tasks[index]?.task.mode));
	const payload = { ...envelope, result: compressed.payload };
	const details = batchUiSnapshot(batch);
	details.payload = payload;
	return respond(JSON.stringify(payload), details);
}

export default function workerExtension(pi: ExtensionAPI, services = { executeTask, loadRoutingConfig }) {
	const depth = currentWorkerDepth();
	if (depth > 0) registerWorkerWriteGuard(pi);
	const forkCache = registerForkCache(pi, depth > 0);
	if (depth > 0) {
		// Explicit and auto-discovered copies must share a single scheduler.
		if (getCapability(pi, WORKER_CAPABILITY)) return;
		if (process.env[WORKER_DELEGATION_ENV] !== "1") return;
		try {
			if (depth >= services.loadRoutingConfig().config.maxDepth) return;
		} catch { return; } // Invalid child configuration never enables delegation.
	}
	// Nested Workers run with --no-skills; resources_discover would bypass that.
	if (depth === 0) pi.on("resources_discover", () => ({
		skillPaths: [fileURLToPath(new URL("./SKILL.md", import.meta.url))],
	}));
	pi.on("before_agent_start", (event) => {
		// Refresh the guidance after settings changes; report config errors only when Worker is used.
		let config;
		try { config = services.loadRoutingConfig({ allowMissing: true }).config; }
		catch { return; }
		const disabled = MODES.filter((mode) => !modeEnabled(config, mode));
		let systemPrompt = event.systemPrompt;
		if (depth > 0 && depth < config.maxDepth) systemPrompt += `\n\n${delegationPrompt(depth, config.maxDepth, process.env[WORKER_MODE_ENV], process.env[WORKER_PRESET_ENV])}`;
		if (disabled.length) systemPrompt += `\n\nDisabled Worker modes: ${disabled.join(", ")}. Do not delegate to these modes, even if project instructions recommend them. Handle their work directly.`;
		if (systemPrompt !== event.systemPrompt) return { systemPrompt };
	});
	let stopped = false;
	const createSession = (branch?: readonly unknown[]) => {
		let history = branch && workerBranchSnapshots(branch);
		const persisted = new Map<Batch, { fingerprint: string; finished: boolean; errors: WorkerUiDetails["controlErrors"] }>();
		const listeners = new Set<(change: WorkerStateChange) => void>();
		let closed = false;
		const publish = (change: WorkerStateChange) => {
			if (!listeners.size) return;
			const snapshot = Object.freeze({ ...change });
			for (const listener of listeners) present(() => listener(snapshot));
		};
		const runtime = new WorkerRuntime((left, right) => workerTaskScopesConflict(left.task, left.cwd, right.task, right.cwd), () => {
			publish({ type: "changed" });
			if (stopped) return; // Never append old-session cleanup into a newly selected branch.
			for (const batch of runtime.batches.values()) {
				const previous = persisted.get(batch);
				const errors = batch.ui.controlErrors;
				// Finished tasks are immutable; only a control error can replace their snapshot.
				if (previous?.finished && previous.errors === errors) continue;
				const fingerprint = JSON.stringify([batch.tasks.map((t) => [t.state, t.result?.status]), errors]);
				if (previous?.fingerprint === fingerprint) {
					previous.errors = errors;
					continue;
				}
				persisted.set(batch, { fingerprint, finished: batch.finished, errors });
				pi.appendEntry?.(WORKER_SNAPSHOT_ENTRY, batchUiSnapshot(batch));
			}
		});
		const view: WorkerSessionView = {
			get awaitingHistory() { return !history; },
			get closed() { return closed; },
			lookup(id) { const batch = runtime.batches.get(id); return batch ? batchUiSnapshot(batch) : undefined; },
			history(id) { const snapshot = history?.get(id); return snapshot ? structuredClone(snapshot) : undefined; },
			subscribe(listener) { if (!closed) listeners.add(listener); return () => { listeners.delete(listener); }; },
		};
		return { runtime, view, publish, processes: createWorkerOwner(),
			bindHistory(entries: readonly unknown[]) { history = workerBranchSnapshots(entries); publish({ type: "history" }); },
			close() { closed = true; publish({ type: "closed" }); listeners.clear(); },
		};
	};
	const transcripts = new WorkerTranscriptReader(agentDir);
	let session = createSession();
	registerSessionActivity(pi, "Worker", () => session.runtime.busy ? "tasks are running, queued, or cleaning up" : undefined);
	registerCapability<WorkerCapability>(pi, WORKER_CAPABILITY, {
		readTranscript: (request) => transcripts.read(request),
		getSession: () => session.view,
		getSettings: () => structuredClone(services.loadRoutingConfig({ allowMissing: true }).config),
		getModels: (ctx) => ctx.modelRegistry.getAvailable().map((model) => ({ id: `${model.provider}/${model.id}`, thinking: supportedThinking(model) })),
		saveSettings: (ctx, value) => {
			const current = services.loadRoutingConfig({ allowMissing: true });
			const saved = saveWorkerSettings(ctx, value, current.path);
			if (!isDeepStrictEqual(current.config, saved)) {
				notifyFrontendEvent(pi, ctx, { name: "worker.settings-saved", data: {} });
			}
			return saved;
		},
	});
	let initialized = false;
	const shutdown = async () => {
		stopped = true;
		const owner = session;
		// Abort task controllers first so execution retains the session shutdown source.
		const disposal = owner.runtime.dispose();
		beginWorkerShutdown(owner.processes);
		try { await disposal; }
		finally { owner.close(); }
	};
	const restart = async (_event: unknown, ctx: any) => {
		initialized = true;
		await shutdown();
		session = createSession(ctx?.sessionManager?.getBranch() ?? []);
		stopped = false;
	};
	pi.on("session_shutdown", async () => { transcripts.clear(); await shutdown(); });
	pi.on("session_start", async (event, ctx) => {
		if (depth === 0 && (event?.reason === "startup" || event?.reason === "reload")) {
			// Surface an unusable configuration (e.g. maxDepth > 3) before the first dispatch.
			try { services.loadRoutingConfig({ allowMissing: true }); }
			catch (error) { notifyFrontendEvent(pi, ctx, { name: "worker.settings-invalid", data: { message: error instanceof Error ? error.message : String(error) } }); }
		}
		if (initialized || stopped) return restart(event, ctx);
		// beforeSessionStart may already have built/rendered the original cards.
		// Hydrate that initial owner only; real session replacements still freeze it.
		initialized = true;
		session.bindHistory(ctx.sessionManager.getBranch());
	});
	pi.on("session_tree", restart);
	pi.registerTool({
		name: "worker",
		label: "Worker",
		description: depth === 0 ? TOOL_DESCRIPTION : NESTED_TOOL_DESCRIPTION,
		parameters: InputSchema,
		async execute(toolCallId, input: WorkerToolInput, signal, onUpdate, ctx) {
			const invocationSession = session;
			const owner = invocationSession.runtime; // Session replacement must not redirect old callbacks.
			try {
				validateWorkerInput(input);
				if (stopped) throw new Error("Worker 会话已关闭");
				if (input.batchId !== undefined) {
					const batch = owner.get(input.batchId);
					// A pre-aborted continuation must not leave orphan work.
					if (signal?.aborted) owner.cancel(batch.id, "Worker 调用已取消", "invocation_abort");
					else if (input.cancel) owner.cancel(batch.id);
					await owner.wait(batch.id, signal);
					return batchResponse(batch);
				}
			} catch (error) {
				const batch = input?.batchId && owner.batches.get(input.batchId);
				if (batch && invocationSession === session && batch.ui.originToolCallId) {
					batch.ui.controlErrors = [...(batch.ui.controlErrors ?? []), { toolCallId, message: error instanceof Error ? error.message : String(error) }].slice(-32);
					owner.changed();
					invocationSession.publish({ type: "batch", batchId: batch.id });
				}
				throw error; // Still a genuine model-facing tool error, never a successful result.
			}
			const activeStartError = () => {
				if (!owner.busy) return;
				const active = [...owner.batches.values()].find((batch) => !batch.finished);
				if (!active) return undefined;
				const error = {
					status: "blocked", error: "active_batch", activeBatchId: active.id,
					summary: ["本会话已有未完成的 Worker 批次；不能启动第二批次。并行任务须放在同一次 tasks 数组中。"],
					next_action: "使用 worker({batchId: activeBatchId}) 继续等待，或 worker({batchId: activeBatchId, cancel:true}) 取消并等待清理；完成后再启动新批次。",
				};
				return respond(JSON.stringify(error, null, 2), error);
			};
			const blocked = activeStartError();
			if (blocked) return blocked;
			const tasks = input.tasks!;
			const taskErrors = tasks.map((task) => {
				const errors = validateTask(task, ctx.cwd);
				const reason = validateNestedMode(task.mode);
				if (reason) errors.push(reason);
				// PRESETS is ordered weakest first; an unknown own preset permits nothing.
				const own = process.env[WORKER_PRESET_ENV];
				if (depth > 0 && PRESETS.indexOf(task.preset) > PRESETS.indexOf(own as typeof PRESETS[number])) errors.push(`preset ${task.preset} 高于当前 Worker 的 ${own ?? "未知"}，不能派发`);
				return errors;
			});
			if (taskErrors.some((errors) => errors.length)) {
				const details = taskErrors.map((errors, index) => ({ index, errors }));
				return respond(JSON.stringify({ status: "failed", validation_errors: details }, null, 2), details);
			}
			let loaded: ReturnType<typeof loadRoutingConfig>;
			try { loaded = services.loadRoutingConfig(); }
			catch (error) {
				return respond(JSON.stringify({ status: "blocked", summary: [error instanceof Error ? error.message : String(error)] }, null, 2), { status: "blocked" });
			}
			if (depth >= loaded.config.maxDepth) {
				const error = { status: "blocked", summary: [`Worker 当前层级 ${depth} 已达到 maxDepth=${loaded.config.maxDepth}，本批次未启动。`] };
				return respond(JSON.stringify(error), error);
			}
			if (depth + 1 >= loaded.config.maxDepth && tasks.some((task) => task.allowDelegation)) {
				const error = { status: "blocked", summary: [`allowDelegation 需要 maxDepth ≥ ${depth + 2}（当前 ${loaded.config.maxDepth}），本批次未启动。请去掉该字段或调整 worker-settings.json。`] };
				return respond(JSON.stringify(error), error);
			}
			const disabled = [...new Set(tasks.map((task) => task.mode))].filter((mode) => !modeEnabled(loaded.config, mode));
			if (disabled.length) {
				const error = { status: "blocked", summary: [`Worker 模式 ${disabled.join(", ")} 已停用，本批次未启动。请直接处理停用类型的任务。`] };
				return respond(JSON.stringify(error), error);
			}
			if (signal?.aborted || stopped) return respond("Worker 已取消或会话已关闭", { status: "failed" });
			let toolActive = true;
			const uiDetails: WorkerUiDetails = {
				kind: "worker-ui", originToolCallId: toolCallId, startedAt: Date.now(), limit: loaded.config.maxConcurrentWorkers, total: tasks.length, completed: 0,
				tasks: tasks.map((task, index) => ({ index, mode: task.mode, title: task.title, objective: task.objective, status: "queued", requestedPreset: task.preset, sessionMode: task.sessionMode, attempt: 0, phase: "等待执行", activities: [], toolCalls: 0, usage: emptyWorkerUsage() })),
			};
			const emitTaskUsage = (task: WorkerUiDetails["tasks"][number]) => {
				const snapshot: WorkerUsageSnapshot = { taskId: `${toolCallId}:${task.index}`, input: task.usage.input, output: task.usage.output };
				present(() => pi.events.emit(WORKER_USAGE_EVENT, Object.freeze(snapshot)));
			};
			// Admission and start are synchronous: no second invocation can slip between this
			// check and start, including reentrant calls from configuration/UI callbacks.
			const blockedAtAdmission = activeStartError();
			if (blockedAtAdmission) return blockedAtAdmission;
			let sessionSnapshot: WorkerSessionSnapshot | undefined;
			try {
				if (tasks.some((task) => task.sessionMode === "fork")) sessionSnapshot = captureWorkerSession(ctx.sessionManager, forkCache(ctx));
			} catch (error) {
				return respond(JSON.stringify({ status: "blocked", summary: [`Worker 会话快照失败：${error instanceof Error ? error.message : String(error)}`] }), { status: "blocked" });
			}
			const batch = owner.start({
				limit: loaded.config.maxConcurrentWorkers, timeoutMs: loaded.config.defaultTimeoutMs,
				maxOutputBytes: loaded.config.maxOutputBytes, ui: uiDetails,
				execute: async (running) => {
					const uiTask = uiDetails.tasks[running.index];
					uiTask.startedAt = Date.now();
					const item = await services.executeTask(running.task, loaded.config, loaded.warnings, ctx, running.controller.signal, (patch) => {
						Object.assign(uiTask, patch);
						emitTaskUsage(uiTask);
						owner.changed();
						if (toolActive && onUpdate) present(() => {
							const details = liveBatchUiSnapshot(running.batch);
							return onUpdate(respond(`${running.task.mode} ${details.tasks[running.index].phase}`, details));
						});
					}, () => running.overlappedWriter, true, invocationSession.processes, running.task.sessionMode === "fork" ? sessionSnapshot : undefined);
					// Preserve the host-produced locator even when no progress callback ran.
					if (item.transcript) uiTask.transcript = { ...item.transcript };
					const sanitized = sanitizeStructuredValue(item) as Record<string, any>;
					const compact = compactWorkerResult(sanitized);
					// Fill UI metadata from the unpruned execution, never from a model-facing copy.
					const { execution } = sanitized;
					if (execution && typeof execution === "object") {
						uiTask.resolvedPreset = execution.resolved_preset ?? uiTask.resolvedPreset;
						uiTask.modelId = execution.actual_model_id ?? execution.resolved_model_id ?? uiTask.modelId;
						uiTask.thinking = execution.actual_thinking ?? execution.resolved_thinking ?? uiTask.thinking;
						uiTask.attempt = execution.attempt ?? uiTask.attempt;
					}
					if (item.execution?.usage) uiTask.usage = { ...item.execution.usage };
					emitTaskUsage(uiTask);
					return compact;
				},
			}, tasks, ctx.cwd);
			try {
				// Attach the original card even when every task is queued or emits no progress.
				// Presentation failures must not orphan the newly admitted batch.
				present(() => onUpdate?.(respond(`准备执行 ${tasks.length} 个 Worker 任务`, liveBatchUiSnapshot(batch))));
				await owner.wait(batch.id, signal);
				return batchResponse(batch);
			} finally {
				// Runtime detaches the invocation's signal on return; the session owns background work.
				toolActive = false;
			}
		},
	});
}
