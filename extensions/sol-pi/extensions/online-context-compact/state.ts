/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { parsePlanSteps, type PlanStep } from "./plan.ts";

export const ONLINE_STATE_ENTRY = "sol-pi-online-context-state-v1";

export type ProgressSummary = {
	readonly stepId: string;
	readonly goal: string;
	readonly filesChanged: readonly string[];
	readonly verification: readonly string[];
	readonly decisions: readonly string[];
	readonly nextWork: readonly string[];
};

export type OnlineState = {
	readonly version: 1;
	readonly epoch: number;
	readonly plan: readonly PlanStep[];
	readonly pendingProgress: readonly ProgressSummary[];
	readonly requestCount: number;
	/** Main-agent request count at the last compaction; null when unknown or never compacted. */
	readonly lastCompactionRequestCount: number | null;
	readonly lastBoundaryRequestCount: number;
	readonly completedBoundaryRequestCounts: readonly number[];
	readonly lastContextTokens: number | null;
	readonly positiveContextDeltaTotal: number;
	readonly positiveContextDeltaCount: number;
	readonly nativeCompactionCount: number;
	readonly cacheDebtTokens: number;
	readonly cacheDebtRepaymentTokens: number;
};

export function initialOnlineState(): OnlineState {
	return {
		version: 1,
		epoch: 0,
		plan: [],
		pendingProgress: [],
		requestCount: 0,
		lastCompactionRequestCount: null,
		lastBoundaryRequestCount: 0,
		completedBoundaryRequestCounts: [],
		lastContextTokens: null,
		positiveContextDeltaTotal: 0,
		positiveContextDeltaCount: 0,
		nativeCompactionCount: 0,
		cacheDebtTokens: 0,
		cacheDebtRepaymentTokens: 0,
	};
}

function nonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function finiteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function stringArray(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return;
	return [...value];
}

function progressSummary(value: unknown): ProgressSummary | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return;
	const record = value as Record<string, unknown>;
	const { stepId, goal } = record;
	if (typeof stepId !== "string" || typeof goal !== "string") return;
	const filesChanged = stringArray(record.filesChanged);
	const verification = stringArray(record.verification);
	const decisions = stringArray(record.decisions);
	const nextWork = stringArray(record.nextWork);
	if (!filesChanged || !verification || !decisions || !nextWork) return;
	return { stepId, goal, filesChanged, verification, decisions, nextWork };
}

function parseOnlineState(value: unknown): OnlineState | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return;
	const record = value as Record<string, unknown>;
	const {
		version, epoch, requestCount, lastBoundaryRequestCount, completedBoundaryRequestCounts,
		lastContextTokens, positiveContextDeltaTotal, positiveContextDeltaCount,
		nativeCompactionCount, cacheDebtTokens, cacheDebtRepaymentTokens,
	} = record;
	const lastCompactionRequestCount = record.lastCompactionRequestCount ?? null;
	if (
		version !== 1 ||
		!nonNegativeInteger(epoch) ||
		!nonNegativeInteger(requestCount) ||
		(lastCompactionRequestCount !== null &&
			(!nonNegativeInteger(lastCompactionRequestCount) || lastCompactionRequestCount > requestCount)) ||
		!nonNegativeInteger(lastBoundaryRequestCount) || lastBoundaryRequestCount > requestCount ||
		!Array.isArray(completedBoundaryRequestCounts) || !completedBoundaryRequestCounts.every(nonNegativeInteger) ||
		!(lastContextTokens === null || nonNegativeInteger(lastContextTokens)) ||
		!finiteNonNegative(positiveContextDeltaTotal) ||
		!nonNegativeInteger(positiveContextDeltaCount) ||
		!nonNegativeInteger(nativeCompactionCount) ||
		!finiteNonNegative(cacheDebtTokens) ||
		!finiteNonNegative(cacheDebtRepaymentTokens)
	) return;
	const plan = parsePlanSteps(record.plan);
	if (!plan || !Array.isArray(record.pendingProgress)) return;
	const pendingProgress = record.pendingProgress.map(progressSummary);
	if (!pendingProgress.every(item => item !== undefined)) return;
	return {
		version, epoch, plan, pendingProgress, requestCount, lastCompactionRequestCount,
		lastBoundaryRequestCount, completedBoundaryRequestCounts, lastContextTokens,
		positiveContextDeltaTotal, positiveContextDeltaCount, nativeCompactionCount,
		cacheDebtTokens, cacheDebtRepaymentTokens,
	};
}

/** Restore the latest valid snapshot and native/manual compactions not yet captured by it. */
export function restoreOnlineState(entries: readonly SessionEntry[]): OnlineState {
	let state: OnlineState | undefined;
	let compactions = 0;
	// Invalid snapshots must not hide compactions, even when the valid state is initial.
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type === "compaction") compactions++;
		if (entry?.type !== "custom" || entry.customType !== ONLINE_STATE_ENTRY) continue;
		state = parseOnlineState(entry.data);
		if (state) break;
	}
	state ??= initialOnlineState();
	for (let i = 0; i < compactions; i++) {
		state = recordCompaction(state, { debtTokens: 0, repaymentTokens: 0 });
	}
	return state;
}

export function appendOnlineState(pi: ExtensionAPI, state: OnlineState): void {
	pi.appendEntry(ONLINE_STATE_ENTRY, state);
}

export function recordProviderRequest(state: OnlineState, contextTokens: number): OnlineState {
	const delta = state.lastContextTokens === null ? 0 : contextTokens - state.lastContextTokens;
	const cacheDebtTokens = Math.max(0, state.cacheDebtTokens - state.cacheDebtRepaymentTokens);
	return {
		...state,
		requestCount: state.requestCount + 1,
		lastContextTokens: contextTokens,
		positiveContextDeltaTotal: state.positiveContextDeltaTotal + Math.max(0, delta),
		positiveContextDeltaCount: state.positiveContextDeltaCount + (delta > 0 ? 1 : 0),
		cacheDebtTokens,
		cacheDebtRepaymentTokens: cacheDebtTokens === 0 ? 0 : state.cacheDebtRepaymentTokens,
	};
}

export function recordBoundary(
	state: OnlineState,
	plan: readonly PlanStep[],
	progress: ProgressSummary | undefined,
): OnlineState {
	const interval = Math.max(0, state.requestCount - state.lastBoundaryRequestCount);
	return {
		...state,
		plan: [...plan],
		pendingProgress: progress ? [...state.pendingProgress, progress] : state.pendingProgress,
		lastBoundaryRequestCount: state.requestCount,
		completedBoundaryRequestCounts: [...state.completedBoundaryRequestCounts, interval],
	};
}

export function recordCompaction(
	state: OnlineState,
	debt: { readonly debtTokens: number; readonly repaymentTokens: number },
): OnlineState {
	return {
		...state,
		epoch: state.epoch + 1,
		// Compaction changes the context representation, not the plan or its prediction history.
		plan: [...state.plan],
		lastCompactionRequestCount: state.requestCount,
		pendingProgress: [],
		// Do not compare context sizes across the replacement summary.
		lastContextTokens: null,
		nativeCompactionCount: state.nativeCompactionCount + 1,
		cacheDebtTokens: state.cacheDebtTokens + Math.max(0, debt.debtTokens),
		cacheDebtRepaymentTokens: state.cacheDebtRepaymentTokens + Math.max(0, debt.repaymentTokens),
	};
}

function resetPlan(state: OnlineState, clearDebt: boolean): OnlineState {
	return {
		...state,
		epoch: state.epoch + 1,
		plan: [],
		pendingProgress: [],
		lastBoundaryRequestCount: state.requestCount,
		completedBoundaryRequestCounts: [],
		lastContextTokens: null,
		positiveContextDeltaTotal: 0,
		positiveContextDeltaCount: 0,
		cacheDebtTokens: clearDebt ? 0 : state.cacheDebtTokens,
		cacheDebtRepaymentTokens: clearDebt ? 0 : state.cacheDebtRepaymentTokens,
	};
}

/** A new user task resets its horizon, but does not forgive outstanding cache investment. */
export function recordCompletedPlanHandoff(state: OnlineState): OnlineState {
	if (state.plan.length === 0 || state.plan.some((step) => step.status !== "completed")) return state;
	return resetPlan(state, false);
}

export function recordCorrection(state: OnlineState): OnlineState {
	return resetPlan(state, true);
}
