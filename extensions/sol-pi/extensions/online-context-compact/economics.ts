/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */

export type CompactionEconomics = {
	readonly remainingRequestScale: number;
	readonly remainingRequestStddevK: number;
	readonly windowReserveTokens: number;
	readonly firstCompactionRequestScale: number;
	readonly subsequentCompactionMargin: number;
	/** Minimum main-agent requests since compaction before another economic compaction. */
	readonly minimumRequestsSinceCompaction: number;
};

export const DEFAULT_COMPACTION_ECONOMICS: CompactionEconomics = Object.freeze({
	remainingRequestScale: 1,
	remainingRequestStddevK: 0,
	windowReserveTokens: 16_384,
	firstCompactionRequestScale: 2,
	subsequentCompactionMargin: 1.5,
	minimumRequestsSinceCompaction: 2,
});

export type CompactionReason =
	| "economic"
	| "window_protection"
	| "deferred_economic"
	| "deferred_subsequent_margin"
	| "deferred_carried_debt"
	| "deferred_post_compaction_cooldown"
	| "horizon_unavailable"
	| "cache_ratio_unavailable"
	| "native_not_compactable"
	| "non_positive_saving";

export type RequestHorizonEstimate = {
	readonly completedBoundaryRequestCounts: readonly number[];
	readonly requestsPerBoundaryMean: number;
	readonly requestsPerBoundaryLowerBound: number;
	readonly unboundedExpectedRemainingRequests: number;
	readonly averageContextTokenIncrement: number | null;
	readonly windowRequestUpperBound: number | null;
	readonly expectedRemainingRequests: number;
};

export type CompactionDecision = {
	readonly writeTokens: number;
	readonly archiveTokens: number;
	readonly memoTokens: number;
	/** Estimated context written after compaction, including the replacement memo. */
	readonly postCompactionTokens: number;
	readonly contextTokens: number;
	readonly completedBoundaryRequestCounts: readonly number[] | null;
	readonly requestsPerBoundaryMean: number | null;
	readonly requestsPerBoundaryLowerBound: number | null;
	readonly unboundedExpectedRemainingRequests: number | null;
	readonly averageContextTokenIncrement: number | null;
	readonly windowRequestUpperBound: number | null;
	readonly expectedRemainingRequests: number | null;
	readonly breakevenRequests: number | null;
	readonly combinedBreakevenRequests: number | null;
	readonly effectiveHorizonRequests: number | null;
	readonly cacheWriteReadRatio: number | null;
	readonly incrementalCacheCostRatio: number | null;
	readonly priorCompactionCount: number;
	readonly requestsSinceLastCompaction: number | null;
	readonly carriedDebtTokens: number;
	readonly cacheDebtRepaymentTokens: number;
	readonly compact: boolean;
	readonly reason: CompactionReason;
};

const MINIMUM_VARIANCE_SAMPLES = 3;
const SMALL_SAMPLE_SCALE = 0.5;

export function estimateRemainingRequests(input: {
	readonly completedBoundaryRequestCounts: readonly number[];
	readonly remainingBoundaries: number;
	readonly scale: number;
	readonly standardDeviationK: number;
	readonly contextTokens: number;
	readonly contextWindowTokens: number | null;
	readonly averageContextTokenIncrement: number | null;
}): RequestHorizonEstimate {
	const { completedBoundaryRequestCounts: counts, averageContextTokenIncrement, contextWindowTokens } = input;
	const mean = counts.reduce((total, count) => total + count, 0) / Math.max(1, counts.length);
	let lowerBound = mean;
	if (input.standardDeviationK !== 0) {
		if (counts.length < MINIMUM_VARIANCE_SAMPLES) {
			lowerBound *= SMALL_SAMPLE_SCALE;
		} else {
			const variance = counts.reduce((total, count) => total + (count - mean) ** 2, 0);
			const deviation = Math.sqrt(variance / (counts.length - 1));
			lowerBound = Math.max(0, mean - input.standardDeviationK * deviation);
		}
	}

	const unboundedExpectedRemainingRequests =
		1 + Math.floor(lowerBound * Math.max(0, input.remainingBoundaries) * input.scale);
	const windowRequestUpperBound =
		contextWindowTokens === null || averageContextTokenIncrement === null || averageContextTokenIncrement <= 0
			? null
			: Math.max(0, Math.floor((contextWindowTokens - input.contextTokens) / averageContextTokenIncrement));

	return {
		completedBoundaryRequestCounts: [...counts],
		requestsPerBoundaryMean: mean,
		requestsPerBoundaryLowerBound: lowerBound,
		unboundedExpectedRemainingRequests,
		averageContextTokenIncrement,
		windowRequestUpperBound,
		expectedRemainingRequests:
			windowRequestUpperBound === null
				? unboundedExpectedRemainingRequests
				: Math.min(unboundedExpectedRemainingRequests, windowRequestUpperBound),
	};
}

export function decideCompaction(input: {
	readonly writeTokens: number;
	readonly archiveTokens: number;
	readonly memoTokens: number;
	/** One-off summary spend, in equivalent main-model cache-read tokens. */
	readonly summaryCostTokens?: number;
	readonly contextTokens: number;
	readonly completedBoundaryRequestCounts: readonly number[] | null;
	readonly remainingBoundaries: number;
	readonly averageContextTokenIncrement: number | null;
	readonly contextWindowTokens: number | null;
	readonly priorCompactionCount: number;
	/** Omitted/null when no compaction timestamp is known (including legacy state). */
	readonly requestsSinceLastCompaction?: number | null;
	readonly carriedDebtTokens: number;
	readonly cacheDebtRepaymentTokens: number;
	readonly cacheWriteReadRatio: number | null;
	readonly economics: CompactionEconomics;
}): CompactionDecision {
	const { economics, contextTokens, contextWindowTokens } = input;
	const horizon =
		input.completedBoundaryRequestCounts === null
			? null
			: estimateRemainingRequests({
					completedBoundaryRequestCounts: input.completedBoundaryRequestCounts,
					remainingBoundaries: input.remainingBoundaries,
					scale: economics.remainingRequestScale,
					standardDeviationK: economics.remainingRequestStddevK,
					contextTokens,
					contextWindowTokens,
					averageContextTokenIncrement: input.averageContextTokenIncrement,
				});
	const savingTokens = input.archiveTokens - input.memoTokens;
	const postCompactionTokens = Math.max(0, input.writeTokens - savingTokens);
	const incrementalCacheCostRatio =
		input.cacheWriteReadRatio === null ? null : Math.max(0, input.cacheWriteReadRatio - 1);
	const newDebtTokens = postCompactionTokens * (incrementalCacheCostRatio ?? 0) + (input.summaryCostTokens ?? 0);
	const breakevenRequests =
		savingTokens > 0 && incrementalCacheCostRatio !== null ? newDebtTokens / savingTokens : null;
	const combinedRepaymentTokens = input.cacheDebtRepaymentTokens + savingTokens;
	const combinedBreakevenRequests =
		savingTokens > 0 && incrementalCacheCostRatio !== null && combinedRepaymentTokens > 0
			? (input.carriedDebtTokens + newDebtTokens) / combinedRepaymentTokens
			: null;
	const requestsSinceLastCompaction = input.requestsSinceLastCompaction ?? null;
	const firstCompaction = input.priorCompactionCount === 0;
	let effectiveHorizonRequests = horizon?.expectedRemainingRequests ?? null;
	if (firstCompaction && horizon) {
		effectiveHorizonRequests = Math.min(
			horizon.expectedRemainingRequests * economics.firstCompactionRequestScale,
			horizon.windowRequestUpperBound ?? Number.POSITIVE_INFINITY,
		);
	}

	// Window protection remains absolute, even during the economic cooldown.
	// Require each economic comparison to pass; NaN must never open a gate.
	let reason: CompactionReason;
	if (!(savingTokens > 0)) {
		reason = "non_positive_saving";
	} else if (contextWindowTokens !== null && contextTokens >= contextWindowTokens - economics.windowReserveTokens) {
		reason = "window_protection";
	} else if (effectiveHorizonRequests === null) {
		reason = "horizon_unavailable";
	} else if (breakevenRequests === null) {
		reason = "cache_ratio_unavailable";
	} else if (!(effectiveHorizonRequests > 0 && breakevenRequests <= effectiveHorizonRequests)) {
		reason = "deferred_economic";
	} else if (!firstCompaction && !(breakevenRequests * economics.subsequentCompactionMargin <= effectiveHorizonRequests)) {
		reason = "deferred_subsequent_margin";
	} else if (!firstCompaction &&
		(combinedBreakevenRequests === null || !(combinedBreakevenRequests <= effectiveHorizonRequests))) {
		reason = "deferred_carried_debt";
	} else if (requestsSinceLastCompaction !== null && requestsSinceLastCompaction < economics.minimumRequestsSinceCompaction) {
		reason = "deferred_post_compaction_cooldown";
	} else {
		reason = "economic";
	}

	return {
		writeTokens: input.writeTokens,
		archiveTokens: input.archiveTokens,
		memoTokens: input.memoTokens,
		postCompactionTokens,
		contextTokens,
		...(horizon ?? {
			completedBoundaryRequestCounts: null,
			requestsPerBoundaryMean: null,
			requestsPerBoundaryLowerBound: null,
			unboundedExpectedRemainingRequests: null,
			averageContextTokenIncrement: input.averageContextTokenIncrement,
			windowRequestUpperBound: null,
			expectedRemainingRequests: null,
		}),
		breakevenRequests,
		combinedBreakevenRequests,
		effectiveHorizonRequests,
		cacheWriteReadRatio: input.cacheWriteReadRatio,
		incrementalCacheCostRatio,
		priorCompactionCount: input.priorCompactionCount,
		requestsSinceLastCompaction,
		carriedDebtTokens: input.carriedDebtTokens,
		cacheDebtRepaymentTokens: input.cacheDebtRepaymentTokens,
		compact: reason === "economic" || reason === "window_protection",
		reason,
	};
}
