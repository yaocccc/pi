import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { InputSchema } from "./schema.ts";
import { MODES, agentDir, loadRoutingConfig, supportedThinking, validateTask } from "./config.ts";
import { WORKER_USAGE_EVENT, type WorkerUsageSnapshot } from "./events.ts";
import workerGuard from "./guard-entry.ts";
import { WORKER_MODE_ENV } from "./guard.ts";
import { registerForkCache } from "./fork-cache.ts";
import { captureWorkerSession, type WorkerSessionSnapshot } from "./session.ts";
import { beginWorkerShutdown, createWorkerOwner, executeTask } from "./process.ts";
import { workerTaskScopesConflict } from "./security.ts";
import { saveWorkerSettings } from "./settings.ts";
import { registerCapability, registerSessionActivity } from "./capabilities.ts";
import { WorkerTranscriptReader } from "./transcript-reader.ts";
import { notifyFrontendEvent } from "./frontend.ts";
import { WORKER_CAPABILITY, backgroundAllowed, modeEnabled, type WorkerCapability, type WorkerSessionView, type WorkerStateChange } from "./api.ts";
import type { WorkerToolInput, WorkerUiDetails } from "./types";
import { compactWorkerResult, emptyWorkerUsage, modelVisibleResult, sanitizeStructuredValue, sanitizeUiDetails, sanitizeUiText, serializePayload, truncateUtf8Text } from "./data.ts";
import { WorkerRuntime, type Batch } from "./runtime.ts";
import { present } from "./callbacks.ts";
import { workerBranchSnapshots, WORKER_SNAPSHOT_ENTRY } from "./history.ts";

export const TOOL_DESCRIPTION = `Main session only: planner researches, executor edits, reviewer verifies.
Each task requires explicit preset and sessionMode: normal for ordinary work, deep for difficult work. Choose each task's sessionMode yourself: new if self-contained, fork if history matters; do not ask the user. Bundle tiny same-scope checks.
ONE unfinished batch per session. Start: {tasks:[...]} waits; background:true returns now. Put all parallel tasks in one array. Continue: {batchId}. Cancel: {batchId,cancel:true}. Never mix these forms.
Read the worker-orchestration skill for non-trivial delegation.`;

export { InputSchema, TaskSchema } from "./schema.ts";

/** Validate at execution too: direct callers must not bypass schema or mode constraints. */
export function validateWorkerInput(input: unknown): asserts input is WorkerToolInput {
	if (!Check(InputSchema, input)) throw new Error("Invalid worker input: check field names, types and counts. Unknown fields are not allowed.");
	if (input.batchId !== undefined) {
		if (!input.batchId.trim() || "tasks" in input || "background" in input) throw new Error("Invalid worker input: provide a nonempty batchId without tasks or background.");
	} else {
		if (!input.tasks) throw new Error("Invalid worker input: starting a batch requires a tasks array.");
		if ("cancel" in input) throw new Error("Invalid worker input: cancel requires batchId.");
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
		kind: ui.kind, background: ui.background, batchId: id, originToolCallId: ui.originToolCallId, revision: ui.revision,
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
	return { ...sanitizeUiDetails(batch.ui), batchId: batch.id, snapshotAt: Date.now() };
}

/** Keep IDs/control state outside result compression so truncation cannot strand a batch. */
export function batchResponse(batch: Batch) {
	// The serialized payload is also exposed in UI details: never share runtime results.
	const results = batch.tasks.map(({ result }) => structuredClone(result!));
	const status = results.every((item) => item.status === "completed") ? "completed" : "partial";
	const envelope = { batchId: batch.id, status, result: null };
	// Control metadata must survive, but still counts toward the tool text budget.
	const overhead = Buffer.byteLength(JSON.stringify(envelope), "utf8") - 4;
	// UI details keep each task's full result; only the model-facing copy is pruned.
	const compressed = serializePayload({ status, results }, batch.maxOutputBytes - overhead, (result, index) => modelVisibleResult(result, batch.tasks[index]?.task.mode));
	const payload = { ...envelope, result: compressed.payload };
	const details = batchUiSnapshot(batch);
	details.payload = payload;
	return respond(JSON.stringify(payload), details);
}

export default function workerExtension(pi: ExtensionAPI, services = { executeTask, loadRoutingConfig }) {
    return;
	// Auto-discovery in a child must behave exactly like the explicit child entry.
	if (process.env[WORKER_MODE_ENV]) return workerGuard(pi);
	const forkCache = registerForkCache(pi, false);
	pi.on("resources_discover", () => ({
		skillPaths: [fileURLToPath(new URL("./SKILL.md", import.meta.url))],
	}));
	pi.on("before_agent_start", (event) => {
		// Refresh the guidance after settings changes; report config errors only when Worker is used.
		let config;
		try { config = services.loadRoutingConfig({ allowMissing: true }).config; }
		catch { return; }
		const disabled = MODES.filter((mode) => !modeEnabled(config, mode));
		const enabled = MODES.filter((mode) => modeEnabled(config, mode));
		const allowed = enabled.filter((mode) => backgroundAllowed(config, mode));
		const syncOnly = enabled.filter((mode) => !backgroundAllowed(config, mode));
		let systemPrompt = event.systemPrompt;
		if (disabled.length) systemPrompt += `\n\nDisabled Worker modes: ${disabled.join(", ")}. Do not delegate to these modes, even if project instructions recommend them. Handle their work directly.`;
		systemPrompt += `\n\nWorker background:true allowed: ${allowed.join(", ") || "none"}.`;
		if (syncOnly.length) systemPrompt += ` Synchronous only: ${syncOnly.join(", ")}.`;
		return { systemPrompt };
	});
	let stopped = false;
	const createSession = (branch?: readonly unknown[]) => {
		let history = branch && workerBranchSnapshots(branch);
		const listeners = new Set<(change: WorkerStateChange) => void>();
		let closed = false;
		const publish = (change: WorkerStateChange) => {
			if (!listeners.size) return;
			const snapshot = Object.freeze({ ...change });
			for (const listener of listeners) present(() => listener(snapshot));
		};
		const runtime = new WorkerRuntime((left, right) => workerTaskScopesConflict(left.task, left.cwd, right.task, right.cwd), (batch, change) => {
			if (closed) return;
			// Save before a subscriber can reenter and cancel. Never persist retiring-session cleanup.
			try {
				if (!stopped && change === "snapshot") pi.appendEntry?.(WORKER_SNAPSHOT_ENTRY, batchUiSnapshot(batch));
			} finally { publish({ type: "batch", batchId: batch.id }); }
		});
		const view: WorkerSessionView = {
			get awaitingHistory() { return !history; },
			get closed() { return closed; },
			lookup(id) { const batch = runtime.batches.get(id); return batch ? batchUiSnapshot(batch) : undefined; },
			history(id) { const snapshot = history?.get(id); return snapshot ? structuredClone(snapshot) : undefined; },
			subscribe(listener) { if (!closed) listeners.add(listener); return () => { listeners.delete(listener); }; },
		};
		// Until delivery, leave completions in this session, not Pi's input queue.
		// A direct wait/cancel can then take ownership even after the batch finished.
		const ready = new Set<string>();
		const notify = (ctx: ExtensionContext) => present(() => {
			if (closed || stopped || !ready.size || !ctx.isIdle() || ctx.hasPendingMessages()) return;
			const ids = [...ready].join(", ");
			ready.clear();
			pi.sendMessage({
				customType: "worker-completed", display: false,
				content: `Background Worker finished: ${ids}. Collect each result once with worker({batchId}).`,
			}, { triggerTurn: true, deliverAs: "followUp" });
		});
		const cancelBackground = (source: "batch_cancel" | "invocation_abort") => {
			// A finished batch may still be between runtime.wait() and ready.add().
			// Claim notifications, not results: explicit collection remains available.
			ready.clear();
			for (const batch of runtime.batches.values()) {
				if (batch.ui.background) batch.delivery ??= "claimed";
			}
			const active = runtime.activeBatch;
			if (!active?.ui.background) return;
			runtime.cancel(active.id, "Worker 批次已取消", source);
			return active;
		};
		let runSignal: AbortSignal | undefined;
		const abortRun = () => { cancelBackground("invocation_abort"); };
		const watchRun = (signal?: AbortSignal) => {
			runSignal?.removeEventListener("abort", abortRun);
			runSignal = signal;
			if (signal?.aborted) abortRun();
			else signal?.addEventListener("abort", abortRun, { once: true });
		};
		return { runtime, view, ready, notify, watchRun, abortRun, processes: createWorkerOwner(),
			async stopBackground() {
				const active = cancelBackground("batch_cancel");
				if (!active) return false;
				await runtime.wait(active.id);
				return true;
			},
			get runAborted() { return runSignal?.aborted; },
			bindHistory(entries: readonly unknown[]) { history = workerBranchSnapshots(entries); publish({ type: "history" }); },
			close() { closed = true; publish({ type: "closed" }); listeners.clear(); },
		};
	};
	const transcripts = new WorkerTranscriptReader(agentDir);
	let session = createSession();
	registerSessionActivity(pi, "Worker", () => session.runtime.activeBatch ? "tasks are running, queued, or cleaning up" : undefined);
	registerCapability<WorkerCapability>(pi, WORKER_CAPABILITY, {
		readTranscript: (request) => transcripts.read(request),
		getSession: () => session.view,
		stopBackground: () => session.stopBackground(),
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
		owner.watchRun();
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
		if (event?.reason === "startup" || event?.reason === "reload") {
			// Surface an unusable configuration before the first dispatch.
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
	// The main run, unlike the dispatch tool call, can outlive detachment.
	pi.on("agent_start", (_event, ctx) => session.watchRun(ctx.signal));
	pi.on("agent_settled", (event, ctx) => {
		session.watchRun();
		if (event.aborted) session.abortRun();
		else session.notify(ctx);
	});
	// Manual compaction also makes Pi busy, without a subsequent agent_settled.
	// Its success hook runs just before Pi clears the compaction flag.
	pi.on("session_compact", (event, ctx) => {
		if (event.reason === "manual") setImmediate(session.notify, ctx);
	});
	pi.on("session_compact_failed", (_event, ctx) => session.notify(ctx));
	pi.registerTool({
		name: "worker",
		label: "Worker",
		description: TOOL_DESCRIPTION,
		promptGuidelines: [
			"Wait synchronously for dependencies. Use background:true only for allowed independent work; you may end the turn. Don't write within an active Executor's scope. Collect once on notification or when needed; never poll.",
		],
		parameters: InputSchema,
		async execute(toolCallId, input: WorkerToolInput, signal, onUpdate, ctx) {
			const invocationSession = session;
			const owner = invocationSession.runtime; // Session replacement must not redirect old callbacks.
			const collect = async (batch: Batch) => {
				if (batch.ui.background) {
					batch.delivery ??= "claimed";
					invocationSession.ready.delete(batch.id);
				}
				let unsubscribe: (() => void) | undefined;
				try {
					if (input.batchId && onUpdate && batch.delivery !== "collected") {
						const update = () => present(() => {
							const details = liveBatchUiSnapshot(batch);
							details.continuation = true;
							return onUpdate(respond(`Worker 任务已完成 ${details.completed}/${details.total}`, details));
						});
						unsubscribe = invocationSession.view.subscribe((change) => {
							if (change.type === "batch" && change.batchId === batch.id) update();
						});
						update();
					}
					// wait handles invocation aborts, including pre-aborted continuations.
					if (input.cancel && !signal?.aborted) owner.cancel(batch.id);
					await owner.wait(batch.id, signal);
				} finally {
					unsubscribe?.();
				}
				// Concurrent callers all await cleanup, but only one gets a background report.
				if (batch.delivery === "collected") {
					const receipt = { batchId: batch.id, status: "already_collected" };
					return respond(JSON.stringify(receipt), receipt);
				}
				const response = batchResponse(batch);
				if (batch.ui.background) {
					if (input.batchId) response.details.continuation = true;
					batch.delivery = "collected";
				}
				return response;
			};
			try {
				validateWorkerInput(input);
				if (stopped) throw new Error("Worker 会话已关闭");
				if (input.batchId !== undefined) return await collect(owner.get(input.batchId));
			} catch (error) {
				const batch = input?.batchId && owner.batches.get(input.batchId);
				if (batch && invocationSession === session && batch.ui.originToolCallId) {
					batch.ui.controlErrors = [...(batch.ui.controlErrors ?? []), { toolCallId, message: error instanceof Error ? error.message : String(error) }].slice(-32);
					owner.changed(batch, "snapshot");
				}
				throw error; // Still a genuine model-facing tool error, never a successful result.
			}
			const activeStartError = () => {
				const active = owner.activeBatch;
				if (!active) return;
				const error = {
					status: "blocked", error: "active_batch", activeBatchId: active.id,
					summary: ["This session already has an unfinished Worker batch. Put all parallel tasks in one tasks array."],
					next_action: "Use worker({batchId: activeBatchId}) to keep waiting, or worker({batchId: activeBatchId, cancel:true}) to cancel and wait for cleanup. Wait for the active batch to finish before starting another.",
				};
				return respond(JSON.stringify(error, null, 2), error);
			};
			const blocked = activeStartError();
			if (blocked) return blocked;
			const tasks = input.tasks!;
			const taskErrors = tasks.map((task) => validateTask(task, ctx.cwd));
			if (taskErrors.some((errors) => errors.length)) {
				const details = taskErrors.map((errors, index) => ({ index, errors }));
				return respond(JSON.stringify({ status: "failed", validation_errors: details }, null, 2), details);
			}
			let loaded: ReturnType<typeof loadRoutingConfig>;
			try { loaded = services.loadRoutingConfig(); }
			catch (error) {
				return respond(JSON.stringify({ status: "blocked", summary: [error instanceof Error ? error.message : String(error)] }, null, 2), { status: "blocked" });
			}
			const modes = [...new Set(tasks.map((task) => task.mode))];
			const disabled = modes.filter((mode) => !modeEnabled(loaded.config, mode));
			if (disabled.length) {
				const error = { status: "blocked", summary: [`Disabled Worker modes: ${disabled.join(", ")}. This batch did not start. Handle tasks for the disabled modes yourself.`] };
				return respond(JSON.stringify(error), error);
			}
			if (input.background) {
				const denied = modes.filter((mode) => !backgroundAllowed(loaded.config, mode));
				if (denied.length) {
					const error = { status: "blocked", summary: [`Background execution is not allowed for Worker modes: ${denied.join(", ")}. No tasks started. Retry the entire batch synchronously without background:true.`] };
					return respond(JSON.stringify(error), error);
				}
			}
			if (signal?.aborted || stopped) return respond("Worker 已取消或会话已关闭", { status: "failed" });
			let toolActive = true;
			const uiDetails: WorkerUiDetails = {
				kind: "worker-ui", ...(input.background && { background: true }), originToolCallId: toolCallId, startedAt: Date.now(), limit: loaded.config.maxConcurrentWorkers, total: tasks.length, completed: 0,
				tasks: tasks.map((task, index) => ({ index, mode: task.mode, title: task.title, objective: task.objective, status: "queued", requestedPreset: task.preset, sessionMode: task.sessionMode, attempt: 0, phase: "等待执行", activities: [], toolCalls: 0, usage: emptyWorkerUsage() })),
			};
			const emitTaskUsage = (task: WorkerUiDetails["tasks"][number]) => {
				const snapshot: WorkerUsageSnapshot = { taskId: `${toolCallId}:${task.index}`, input: task.usage.input, output: task.usage.output };
				present(() => pi.events.emit(WORKER_USAGE_EVENT, Object.freeze(snapshot)));
			};
			let sessionSnapshot: WorkerSessionSnapshot | undefined;
			try {
				if (tasks.some((task) => task.sessionMode === "fork")) sessionSnapshot = captureWorkerSession(ctx.sessionManager, forkCache(ctx));
			} catch (error) {
				return respond(JSON.stringify({ status: "blocked", summary: [`Worker 会话快照失败：${error instanceof Error ? error.message : String(error)}`] }), { status: "blocked" });
			}
			// Configuration and fork snapshot callbacks can reenter the tool.
			const blockedAtAdmission = activeStartError();
			if (blockedAtAdmission) return blockedAtAdmission;
			if (input.background && invocationSession.runAborted) return respond("Worker cancelled: the main run was aborted.", { status: "failed" });
			const batch = owner.start({
				timeoutMs: loaded.config.defaultTimeoutMs,
				maxOutputBytes: loaded.config.maxOutputBytes, ui: uiDetails,
				execute: async (running) => {
					const uiTask = uiDetails.tasks[running.index];
					const run = () => services.executeTask(running.task, loaded.config, loaded.warnings, ctx, running.controller.signal, (patch) => {
						Object.assign(uiTask, patch);
						emitTaskUsage(uiTask);
						owner.changed(running.batch, "progress");
						if (toolActive && onUpdate) present(() => {
							const details = liveBatchUiSnapshot(running.batch);
							return onUpdate(respond(`${running.task.mode} ${details.tasks[running.index].phase}`, details));
						});
					}, () => !!input.background || running.overlappedWriter, true, invocationSession.processes, running.task.sessionMode === "fork" ? sessionSnapshot : undefined);
					let item: Record<string, any>;
					let threw = false;
					try {
						item = await run();
					} catch (error) {
						threw = true;
						item = { status: "failed", summary: [error instanceof Error ? error.message : String(error)] };
					}
					// Preserve the host-produced locator even when no progress callback ran.
					if (item.transcript) uiTask.transcript = { ...item.transcript };
					const sanitized = sanitizeStructuredValue(item) as Record<string, any>;
					const compact = compactWorkerResult(sanitized);
					if (threw) {
						// Keep the runtime fallback shape without undefined metadata keys.
						const { execution, failure, ...result } = compact;
						return result;
					}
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
				if (input.background && !signal?.aborted && !invocationSession.runAborted) {
					// Detached work belongs to the session, not this invocation's signal.
					void owner.wait(batch.id).then(() => {
						if (batch.delivery) return;
						invocationSession.ready.add(batch.id);
						setImmediate(invocationSession.notify, ctx);
					});
					const payload = { batchId: batch.id, status: "running" };
					return respond(JSON.stringify(payload), { ...batchUiSnapshot(batch), payload });
				}
				// If aborted during admission, cancel and return only after cleanup.
				return await collect(batch);
			} finally {
				// Runtime detaches the invocation's signal on return; the session owns background work.
				toolActive = false;
			}
		},
	});
}
