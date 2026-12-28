/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 * Pi 1.0.4 background generation and boundary-draft lifecycle adapter. No abort/settled-message continuation.
 */
import { createHash } from "node:crypto";
import { notifyFrontendEvent } from "../../frontend.ts";
import { registerSessionActivity } from "../../capabilities.ts";
import { stripVTControlCharacters } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import {
	compact, estimateTokens, getLatestCompactionEntry,
	type ExtensionContext, type ExtensionFactory, type BoundaryResult, type SessionBoundaryDraft, type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_COMPACTION_ECONOMICS, decideCompaction } from "./economics.ts";
import { analyzePlanTransition, formatPlanSnapshot, parsePlanSteps, type PlanStep } from "./plan.ts";
import {
	cacheReadRate, estimateCompactionPricing, forecastSummaryTokens, prepareAndPriceCompaction,
	summaryCostTokens, summaryInputTokens,
} from "./pricing.ts";
import {
	ONLINE_STATE_ENTRY, appendOnlineState, recordBoundary, recordCompaction,
	recordCompletedPlanHandoff, recordCorrection, recordProviderRequest, restoreOnlineState,
	type ProgressSummary,
} from "./state.ts";
import { OCC_FILE_TRACKING, projectBranch, projectContext } from "./native-preparation.ts";
import { resolveOnlineSettings, resolveSummarySettings, type SettingsResolver } from "./settings.ts";
import { registerOnlineTools, type PlanUpdateInput } from "./tools.ts";

export { DEFAULT_NATIVE_SUMMARY_TOKEN_ESTIMATE } from "./pricing.ts";
/** Display-only facts tied to a committed checkpoint; never added to model context. */
export const ONLINE_METRICS_ENTRY = "sol-pi-online-context-metrics-v1";
/** Heuristic, NOT a measured/model-specific cache price. */
export const DEFAULT_CACHE_WRITE_READ_RATIO = 12.5;
export const BOUNDARY_COMPACTION_INSTRUCTIONS =
	"Keep current requirements, permissions, prohibitions, blockers, pending confirmations, completed and remaining work, " +
	"decisions, evidence, check results and useful obs IDs/next_offset. Retain each uncollected Worker batchId, " +
	"pending collect/cancel actions and each active Executor's cwd and write scope.";
export const POST_COMPACTION_PLAN_REMINDER =
	"The plan is not authorization. Follow the latest instructions and permissions. Never write in active Executors' scopes. " +
	"Skip tasks that are paused, blocked or awaiting confirmation. Keep step IDs unless goals materially change.";

export type OnlineContextCompactOptions = {
	readonly cacheWriteReadRatio?: number | null;
	readonly economics?: Pick<typeof DEFAULT_COMPACTION_ECONOMICS, "minimumSavingTokens" | "minimumRequestsSinceCompaction">;
	/** SDK hosts must inject their effective SettingsManager here (including runtime overrides). */
	readonly resolveSettings?: SettingsResolver;
	readonly resolveSummarySettings?: typeof resolveSummarySettings;
};

/** UI-only, best-effort redaction. Never serialize request/response objects or error stacks. */
function summaryFailureReason(error: unknown): string {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "未知错误";
	const reason = stripVTControlCharacters(raw)
		.replace(/https?:\/\/[^\s"'<>]+/gi, "[URL]")
		.replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [REDACTED]")
		.replace(/(["']?(?:authorization|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|token|secret|password|cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, "$1[REDACTED]")
		.replace(/\bsk-[\w-]+/g, "[REDACTED]")
		.replace(/\beyJ[\w-]*\.[\w-]+\.[\w-]+/g, "[REDACTED]")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
	return reason.length > 300 ? `${reason.slice(0, 300)}…` : reason || "未知错误";
}

function reminderFor(remaining: readonly PlanStep[]): string {
	return remaining.length ? `${POST_COMPACTION_PLAN_REMINDER}\nRemaining work: ${JSON.stringify(remaining)}` : "";
}

function progressSummary(input: PlanUpdateInput, step: PlanStep): ProgressSummary | undefined {
	if (!input.progress) return;
	return {
		stepId: step.id, goal: step.goal,
		filesChanged: [...input.progress.files_changed], verification: [...input.progress.verification],
		decisions: [...input.progress.decisions],
		nextWork: input.steps.filter((item) => item.status !== "completed").map((item) => item.goal),
	};
}

/** Match only an update we executed this turn to Pi's finalized, successful result. */
function hasSuccessfulPlanResult(result: ToolResultMessage, id: string): boolean {
	if (result.isError) return false;
	if (result.toolCallId === id) return result.toolName === "update_plan";
	// Pi 1.0.2 records ctx.executeTool calls on the outer result, not as transcript
	// results of their own. Ignore text/details and incomplete or truncated records.
	const nested = result.nestedCalls;
	if (!nested?.complete || !id.startsWith(`${result.toolCallId}/`)) return false;
	const call = nested.calls.find((item) => item.id === id);
	if (call?.name !== "update_plan" || call.status !== "ok") return false;
	// A successful inner plan cannot authorize a failed intermediate parent, even
	// when the outer script catches that failure and returns successfully.
	let parentId = id.slice(0, id.lastIndexOf("/"));
	while (parentId !== result.toolCallId) {
		if (nested.calls.find((item) => item.id === parentId)?.status !== "ok") return false;
		parentId = parentId.slice(0, parentId.lastIndexOf("/"));
	}
	return true;
}

export function createOnlineContextCompactExtension(options: OnlineContextCompactOptions = {}): ExtensionFactory {
	const ratio = options.cacheWriteReadRatio === undefined ? DEFAULT_CACHE_WRITE_READ_RATIO : options.cacheWriteReadRatio;
	if (ratio !== null && (!Number.isFinite(ratio) || ratio < 0)) throw new Error("Invalid cacheWriteReadRatio");
	const resolveSettings = options.resolveSettings ?? resolveOnlineSettings;
	return (pi) => {
		if (process.env.PI_WORKER_MODE) return;
		let generation = 0;
		let activeJobs = 0;
		registerSessionActivity(pi, "Online compaction", () => activeJobs > 0 ? "a background summary is still running" : undefined);
		let controller: AbortController | undefined;
		let takeReady: ((ctx: ExtensionContext, entries: SessionBoundaryDraft[]) => BoundaryResult | undefined) | undefined;
		let submittedSummary: { summary: string; leafId: string | null; startedAt: number; generationMs: number } | undefined;
		const notifyApplied = (ctx: ExtensionContext): void => {
			if (!submittedSummary) return;
			const branch = ctx.sessionManager.getBranch();
			const anchor = branch.findIndex(entry => entry.id === submittedSummary?.leafId);
			for (let index = anchor + 1; anchor >= 0 && index < branch.length; index++) {
				const checkpoint = branch[index];
				if (checkpoint.type !== "compaction" || checkpoint.summary !== submittedSummary.summary) continue;
				// Compare the same committed history on both sides, not an old snapshot
				// against a newer conversation. Include our continuation reminder, but no later messages.
				let end = index + 1;
				while (end < branch.length) {
					const entry = branch[end];
					if (entry.type !== "custom" && !(entry.type === "custom_message" && entry.customType === "sol-pi-online-context-compact")) break;
					end++;
				}
				// Use one content estimator on both sides; provider usage can be stale after compaction.
				const estimate = (entries: typeof branch) => projectBranch(entries).messages.reduce((sum, message) => sum + estimateTokens(message), 0);
				const before = estimate(branch.slice(0, index)), after = estimate(branch.slice(0, end));
				const metrics = {
					version: 1, compactionId: checkpoint.id, estimated: true,
					beforeTokens: before, afterTokens: after, generationMs: submittedSummary.generationMs,
					durationMs: performance.now() - submittedSummary.startedAt,
				};
				// Persist only after the native boundary really committed. This also
				// makes historical RPC views independent of ephemeral UI notifications.
				submittedSummary = undefined;
				pi.appendEntry(ONLINE_METRICS_ENTRY, metrics);
				return notifyFrontendEvent(pi, ctx, { name: "context.applied", data: metrics });
			}
			submittedSummary = undefined;
		};
		const consumeReady = (ctx: ExtensionContext, entries: SessionBoundaryDraft[], outcome: string): BoundaryResult | undefined => {
			notifyApplied(ctx);
			if (outcome !== "completed" || ctx.signal?.aborted || entries.some(entry => entry.type !== "custom")) {
				cancel();
				return;
			}
			return takeReady?.(ctx, entries);
		};
		let observed: { observedMessages: readonly AgentMessage[]; observedLeafId: string | null } | undefined;
		let pending: { id: string; generation: number; session: string }[] = [];
		let disabledByUs = false;
		// Pi 1.0.2 emits input at enqueue time, but no input/source/id at delivery.
		// Bridge only unique, unchanged queued inputs; ambiguity loses an optional
		// prediction reset, never authorizes one. Mixed-source queues are excluded:
		// another input handler could transform an injected prompt into the same
		// text as a user prompt. Keep only bounded, run-local hashes/tombstones.
		const queuedInputs = new Map<string, { session: string; anchor: string } | null>();
		let queueUncertain = false;
		const inputKey = (content: unknown): string => createHash("sha256").update(JSON.stringify(content)).digest("hex");
		const forgetQueuedInputs = (): void => { queuedInputs.clear(); queueUncertain = false; };
		const identity = (ctx: ExtensionContext): string =>
			`${ctx.sessionManager.getSessionFile()}\n${ctx.sessionManager.getSessionId()}`;
		const clearTurn = (): void => { pending.length = 0; observed = undefined; };
		const cancel = (): void => {
			generation++;
			clearTurn();
			controller?.abort();
			controller = undefined;
			takeReady = undefined;
			submittedSummary = undefined;
		};
		const reset = (): void => { cancel(); forgetQueuedInputs(); };
		const eligible = (ctx: ExtensionContext): boolean => {
			if (!ctx.sessionManager.getSessionFile()) return false;
			try { return resolveSettings(ctx).compaction.enabled === true; }
			catch { return false; } // Invalid/unreadable settings must never authorize spend.
		};
		const syncTool = (ctx: ExtensionContext): void => {
			const active = pi.getActiveTools();
			if (!eligible(ctx)) {
				if (active.includes("update_plan")) {
					pi.setActiveTools(active.filter((name) => name !== "update_plan"));
					disabledByUs = true;
				}
			} else if (disabledByUs) {
				pi.setActiveTools([...active, "update_plan"]);
				disabledByUs = false;
			}
		};
		const handoff = (branch: readonly SessionEntry[]): void => {
			const state = restoreOnlineState(branch);
			const next = recordCompletedPlanHandoff(state);
			if (next !== state) { cancel(); appendOnlineState(pi, next); }
		};

		registerOnlineTools(pi, {
			updatePlan: async (input) => {
				if (!eligible(input.context)) throw new Error("Online Context Compact requires an enabled, persistent main session");
				if (input.signal?.aborted || input.context.signal?.aborted) throw new Error("Plan update was aborted");
				const steps = parsePlanSteps(input.steps);
				if (!steps?.length) throw new Error("Plan must contain at least one valid step");
				// Never trust a proposed draft: restore from the committed branch.
				let state = restoreOnlineState(input.context.sessionManager.getBranch());
				const { completedSteps, advice } = analyzePlanTransition(state.plan, steps);
				const boundary = completedSteps.length > 0;
				if (boundary) {
					state = recordBoundary(state, steps, progressSummary(input, completedSteps[0]));
					pending.push({ id: input.toolCallId, generation, session: identity(input.context) });
				} else state = { ...state, plan: [...steps] };
				appendOnlineState(pi, state);
				return {
					content: [{ type: "text", text: [formatPlanSnapshot(steps), ...advice].join("\n") }],
					details: { boundary, completed_step_ids: completedSteps.map(step => step.id),
						progress_recorded: boundary && input.progress !== undefined,
						task_status: "active", plan: steps },
				};
			},
		});
		pi.on("session_start", (_event, ctx) => { reset(); syncTool(ctx); });
		pi.on("session_tree", (_event, ctx) => { reset(); syncTool(ctx); });
		pi.on("session_before_tree", reset);
		pi.on("session_before_switch", reset);
		pi.on("session_before_fork", reset);
		pi.on("session_shutdown", reset);
		pi.on("model_select", (_event, ctx) => {
			// A model change doesn't drain the SDK queues; don't re-authorize a
			// later same-text input while an earlier injected message may remain.
			reset(); queueUncertain = true; syncTool(ctx);
		});
		pi.on("before_agent_start", (_event, ctx) => {
			clearTurn(); forgetQueuedInputs(); syncTool(ctx);
		});
		// Queues drain inside the agent loop, before agent_end. Aborts also reach
		// agent_end; never let an undelivered ticket survive into another run.
		pi.on("agent_end", forgetQueuedInputs);
		pi.on("agent_settled", (event, ctx) => {
			// An abort after turn_end can skip agent_before_settle. Pi owns drafts
			// already returned to it; acknowledge committed ones before invalidation.
			notifyApplied(ctx);
			if (event.aborted) cancel();
			forgetQueuedInputs();
		});
		pi.on("agent_before_settle", (event, ctx) => consumeReady(ctx, event.entries, event.outcome));
		pi.on("context_with_system", (event, ctx) => {
			// Runs after all OP/context hooks; a read-only snapshot, never a replay.
			if (eligible(ctx)) observed = {
				observedMessages: structuredClone(event.messages), observedLeafId: ctx.sessionManager.getLeafId(),
			};
		});
		pi.on("turn_start", (_event, ctx) => {
			notifyApplied(ctx);
			clearTurn();
			// Count main-agent turns as the request-horizon proxy, not transport attempts.
			// CacheWarmer replays onPayload/before_provider_request even while streaming
			// or awaiting our summary; only the agent lifecycle may repay OCC debt.
			if (!eligible(ctx)) return;
			const branch = ctx.sessionManager.getBranch();
			const state = restoreOnlineState(branch);
			appendOnlineState(pi, recordProviderRequest(state, projectContext(branch).usage.tokens));
		});
		pi.on("input", (event, ctx) => {
			const correction = event.text.startsWith("CORRECTION:");
			if (event.streamingBehavior && !queueUncertain && eligible(ctx)) {
				if (event.source === "extension" || event.streamingBehavior === "steer" ||
					correction || queuedInputs.size >= 128) {
					forgetQueuedInputs(); queueUncertain = true;
				} else {
					const key = inputKey([{ type: "text", text: event.text }, ...(event.images ?? [])]);
					const anchor = ctx.sessionManager.getLeafId();
					queuedInputs.set(key, !queuedInputs.has(key) && anchor ? { session: identity(ctx), anchor } : null);
				}
			}
			if (event.streamingBehavior === "steer" || correction) {
				// Steering invalidates a pending summary, not the plan it describes.
				cancel();
				if (correction && eligible(ctx)) appendOnlineState(pi, recordCorrection(restoreOnlineState(ctx.sessionManager.getBranch())));
			} else if (event.source !== "extension" && eligible(ctx)) {
				// Only external user input can hand off a completed task. Tool results,
				// boundary continuations and extension-injected prompts are not new tasks.
				handoff(ctx.sessionManager.getBranch());
			}
			return { action: "continue" as const };
		});
		pi.on("message_start", (event, ctx) => {
			if (event.message.role !== "user" || queueUncertain || !queuedInputs.size || !eligible(ctx)) return;
			const content = typeof event.message.content === "string"
				? [{ type: "text", text: event.message.content }] : event.message.content;
			const key = inputKey(content);
			const queued = queuedInputs.get(key);
			if (!queued) return;
			queuedInputs.set(key, null);
			if (ctx.signal?.aborted || queued.session !== identity(ctx)) return;
			const branch = ctx.sessionManager.getBranch();
			if (branch.some(entry => entry.id === queued.anchor)) handoff(branch);
		});
		pi.on("session_before_compact", (event) => {
			cancel();
			// Native preparation ignores fromHook details. Carry only our native-shaped, marked lists.
			const previous = getLatestCompactionEntry(event.branchEntries);
			const details = previous?.details as { preparation?: string; readFiles?: string[]; modifiedFiles?: string[] } | undefined;
			if (details?.preparation !== OCC_FILE_TRACKING) return;
			for (const path of details.readFiles ?? []) event.preparation.fileOps.read.add(path);
			for (const path of details.modifiedFiles ?? []) event.preparation.fileOps.edited.add(path);
		});
		pi.on("session_compact", (_event, ctx) => {
			cancel();
			if (ctx.sessionManager.getSessionFile()) appendOnlineState(pi, restoreOnlineState(ctx.sessionManager.getBranch()));
		});

		pi.on("turn_end", (event, ctx) => {
			const ready = consumeReady(ctx, event.entries, event.outcome);
			if (!pending.length) return ready;
			const boundaries = pending;
			pending = []; // Consume once, even on failure or a later extension dropping the drafts.
			if (ready) return ready;
			if (!eligible(ctx) || !ctx.model || controller || ctx.signal?.aborted || event.outcome !== "completed" ||
				event.message.role !== "assistant" || !["stop", "toolUse"].includes(event.message.stopReason)) return;
			const session = identity(ctx);
			if (!boundaries.some((boundary) => boundary.generation === generation && boundary.session === session &&
				event.toolResults.some((item) => hasSuccessfulPlanResult(item, boundary.id)))) return;
			// The native preparation MUST see real IDs, never a speculative preview tree.
			if (event.entries.some((entry) => entry.type !== "custom")) return;
			const branch = ctx.sessionManager.getBranch();
			const state = restoreOnlineState(branch);
			const remaining = state.plan.filter((step) => step.status !== "completed");
			if (!remaining.length) return;
			const local = new AbortController();
			controller = local;
			// Independent of a single agent run: a finished turn is not a cancelled job.
			const modelKey = (current: ExtensionContext): string => JSON.stringify([current.model?.provider, current.model?.id, current.model?.api]);
			let captured;
			try {
				captured = { generation, session, prefix: JSON.stringify(branch), length: branch.length,
					model: ctx.model, modelKey: modelKey(ctx), startedAt: performance.now() };
			} catch {
				// No detached job yet: release only our reservation, even on reentrant cancellation.
				if (controller === local) controller = undefined;
				return;
			}
			const { startedAt } = captured;
			const valid = (current = ctx): boolean => {
				// Pi can revoke ctx getters on reload/replacement. Cancellation must be
				// checked BEFORE any captured-context access, including in error handling.
				if (local.signal.aborted || generation !== captured.generation) return false;
				try {
					const branch = current.sessionManager.getBranch();
					const sameLength = branch.length === captured.length;
					return identity(current) === captured.session && current.model === captured.model &&
						modelKey(current) === captured.modelKey &&
						JSON.stringify(sameLength ? branch : branch.slice(0, captured.length)) === captured.prefix &&
						(sameLength || !branch.slice(captured.length).some(entry =>
							entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "context_edit"));
				} catch {
					// SDK disposal/reload may invalidate ctx without a cancellation hook.
					// Latch invalidity so a late rejection never reads that ctx again.
					local.abort();
					return false;
				}
			};
			// Deliberately detached: only a later native boundary may consume its result.
			activeJobs++;
			void (async () => {
				try {
					if (!valid()) return;
					const settings = structuredClone(resolveSettings(ctx));
					if (!settings.compaction.enabled) return;
					const candidate = prepareAndPriceCompaction({
						branch: structuredClone(branch), ...observed, model: captured.model,
					}, settings.compaction);
					if (!candidate) return;
					const { preparation, pricing: { writeTokens, archiveTokens } } = candidate;
					const forecast = forecastSummaryTokens(branch);
					const memoTokens = forecast + Math.ceil(reminderFor(remaining).length / 4);
					if (archiveTokens <= memoTokens) return;
					const summarySettings = (options.resolveSummarySettings ?? resolveSummarySettings)(ctx);
					const cacheRead = cacheReadRate(captured.model, writeTokens);
					const inputTokens = (cacheRead || captured.model.cost?.tiers?.length) && summarySettings.model.cost
						? summaryInputTokens(preparation) : [];
					const decision = decideCompaction({
						writeTokens, archiveTokens, memoTokens,
						summaryCostTokens: summaryCostTokens(summarySettings.model, cacheRead, inputTokens, forecast),
						contextTokens: writeTokens, completedBoundaryRequestCounts: state.completedBoundaryRequestCounts,
						remainingBoundaries: remaining.length,
						averageContextTokenIncrement: state.positiveContextDeltaCount ? state.positiveContextDeltaTotal / state.positiveContextDeltaCount : null,
						contextWindowTokens: captured.model.contextWindow > 0 ? captured.model.contextWindow : null,
						priorCompactionCount: state.nativeCompactionCount, carriedDebtTokens: state.cacheDebtTokens,
						requestsSinceLastCompaction: state.lastCompactionRequestCount === null
							? null : state.requestCount - state.lastCompactionRequestCount,
						cacheDebtRepaymentTokens: state.cacheDebtRepaymentTokens, cacheWriteReadRatio: ratio,
						economics: { ...DEFAULT_COMPACTION_ECONOMICS, ...options.economics, windowReserveTokens: settings.compaction.reserveTokens },
					});
					if (!decision.compact) return;
					const serviceTier = summarySettings.service_tier ?? "auto";
					const summaryCalls: { input: number; output: number; usage: Usage }[] = [];
					const stream: NonNullable<Parameters<typeof compact>[7]> = (model, context, requestOptions) => {
						if (!valid()) throw new Error("Stale OCC summary");
						// Direct registry calls bypass Pi's buildRequestOptions. Match its transport
						// precedence (including disabled idle timeout), not main-session hooks.
						const { providerRetry, httpIdleTimeoutMs } = settings;
						const idleTimeout = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
						const response = ctx.modelRegistry.streamSimple(model, context, {
							...requestOptions, signal: local.signal,
							timeoutMs: requestOptions?.timeoutMs ?? providerRetry?.timeoutMs ?? idleTimeout,
							websocketConnectTimeoutMs: requestOptions?.websocketConnectTimeoutMs ?? settings.websocketConnectTimeoutMs,
							maxRetries: requestOptions?.maxRetries ?? providerRetry?.maxRetries,
							maxRetryDelayMs: requestOptions?.maxRetryDelayMs ?? providerRetry?.maxRetryDelayMs,
							...(serviceTier === "auto" ? {} : {
								onPayload: async (payload, requestModel) => {
									const body = await requestOptions?.onPayload?.(payload, requestModel) ?? payload;
									if (!body || typeof body !== "object" || Array.isArray(body)) return body;
									return { ...body as Record<string, unknown>, service_tier: serviceTier };
								},
							}),
						});
						const result = response.result.bind(response);
						response.result = async () => {
							const message = await result();
							if (!valid()) throw new Error("Cancelled OCC summary");
							// Leave error responses intact for native retryAssistantCall classification/retry.
							if (message.stopReason === "error") return message;
							if (message.stopReason === "aborted" || message.stopReason === "deferred" ||
								!message.content.some((part) => part.type === "text" && part.text.trim())) {
								throw new Error("OCC summary was aborted, deferred, or empty");
							}
							// Pi may copy the prior checkpoint and append file lists locally.
							// Keep each successful request separate before compact merges usage.
							summaryCalls.push({
								input: context.messages.reduce((sum, item) => sum + estimateTokens(item), 0),
								output: estimateTokens(message), usage: message.usage,
							});
							return message;
						};
						return response;
					};
					const result = await compact(preparation, summarySettings.model, undefined, undefined,
						BOUNDARY_COMPACTION_INSTRUCTIONS, local.signal, summarySettings.thinking, stream, undefined, settings.retry);
					if (!valid() || !result.summary.trim() || !eligible(ctx)) return;
					const outputTokens = Math.ceil(result.summary.length / 4);
					if (outputTokens >= archiveTokens) return;
					const generationMs = performance.now() - startedAt;
					takeReady = (current, entries) => {
						takeReady = undefined;
						if (controller === local) controller = undefined;
						if (!valid(current) || !eligible(current)) return;
						// A later request can pack more of the prefix while the model is working.
						// Reprice on the latest projection, including retained messages appended since capture.
						const latest = current.sessionManager.getBranch();
						const state = restoreOnlineState(latest);
						const remaining = state.plan.filter(step => step.status !== "completed");
						const reminder = reminderFor(remaining);
						const actual = estimateCompactionPricing({ preparation, branch: latest, ...observed, model: captured.model });
						const saving = Math.min(archiveTokens, actual.archiveTokens) - outputTokens - Math.ceil(reminder.length / 4);
						if (saving <= 0) return;
						// Generation is sunk: include it in future debt, not a second admission gate.
						const rate = cacheReadRate(captured.model, actual.writeTokens);
						const paid = summaryCalls.reduce((sum, call) => sum +
							summaryCostTokens(summarySettings.model, rate, [call.input], call.output, call.usage), 0);
						const next = recordCompaction(state, {
							debtTokens: Math.max(0, actual.writeTokens - saving) * (decision.incrementalCacheCostRatio ?? 0) + paid,
							repaymentTokens: saving,
						});
						submittedSummary = { summary: result.summary, leafId: current.sessionManager.getLeafId(), startedAt, generationMs };
						return {
							entries: [...entries,
								{ type: "compaction" as const, summary: result.summary, firstKeptEntryId: result.firstKeptEntryId,
									usage: result.usage, details: { ...result.details as object, preparation: OCC_FILE_TRACKING } },
								{ type: "custom" as const, customType: ONLINE_STATE_ENTRY, data: next },
								...(remaining.length ? [{ type: "custom_message" as const, customType: "sol-pi-online-context-compact", display: false,
									content: reminder }] : []),
							],
							continue: remaining.length > 0,
						};
					};
					notifyFrontendEvent(pi, ctx, { name: "context.ready", data: { generationMs } });
				} catch (error) {
					// Optional optimization: no ghost turn and no notification for obsolete jobs.
					if (valid()) notifyFrontendEvent(pi, ctx, { name: "context.failed", data: { durationMs: performance.now() - startedAt, reason: summaryFailureReason(error) } });
				} finally {
					if (controller === local && !takeReady) controller = undefined;
					activeJobs--;
				}
			})().catch(() => {
				// Last-resort sink for this detached optimization (e.g. a revoked UI
				// throwing while reporting failure). Never touch ctx/pi here, or erase
				// a newer job that started after this one was cancelled.
				local.abort();
				if (controller === local) { controller = undefined; takeReady = undefined; }
			});
		});
	};
}
