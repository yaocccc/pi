/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { CompactionPreparation } from "./native-preparation.ts";

/** OP preserves tool identity while replacing only its model-facing content. */
function messageKey(message: AgentMessage): string {
	if (message.role === "toolResult") {
		return `tool:${JSON.stringify([message.toolCallId, message.toolName, message.timestamp])}`;
	}
	// Pi may attach accounting/model metadata while persisting an assistant.
	// Compare its context content, not transport-only fields such as usage.
	if (message.role === "assistant" || message.role === "user") {
		return JSON.stringify([message.role, message.timestamp, message.content]);
	}
	return JSON.stringify(message);
}

/**
 * Price the actual native prefix, including a split turn and the replaced checkpoint.
 * Never infer it by subtracting keepRecentTokens: the native cut preserves tool pairs.
 * When a request projection is available, count only proven visible savings. This
 * observes OP without rerunning its stateful hooks or changing summary source data.
 */
export function estimateNativeCompactionTokens(
	preparation: CompactionPreparation,
	observedMessages?: readonly AgentMessage[],
): number {
	const { messagesToSummarize, turnPrefixMessages, previousSummary } = preparation;
	const prefix = turnPrefixMessages.length ? messagesToSummarize.concat(turnPrefixMessages) : messagesToSummarize;
	const summaryTokens = previousSummary === undefined ? 0 : estimateTokens({
		role: "compactionSummary", summary: previousSummary, tokensBefore: 0, timestamp: 0,
	});
	if (observedMessages === undefined) {
		return prefix.reduce((total, message) => total + estimateTokens(message), summaryTokens);
	}

	const sources = new Map<string, { count: number; tokens: number; seen: number; visible: number }>();
	for (const message of prefix) {
		const key = messageKey(message);
		const source = sources.get(key) ?? { count: 0, tokens: 0, seen: 0, visible: 0 };
		source.count++;
		source.tokens += estimateTokens(message);
		sources.set(key, source);
	}
	let summaries = 0;
	for (const message of observedMessages) {
		if (message.role === "compactionSummary" && message.summary === previousSummary) summaries++;
		const source = sources.get(messageKey(message));
		const visible = estimateTokens(message);
		if (!source) continue;
		source.seen++;
		source.visible += visible;
	}
	let tokens = 0;
	for (const [key, source] of sources) {
		// New, omitted, rewritten or ambiguously duplicated messages prove no saving.
		if (source.seen !== source.count || (key.startsWith("tool:") && source.count > 1)) continue;
		// A durable edit after the observed request may have shortened this result
		// again. Never claim more than either the current prefix or its projection.
		tokens += Math.min(source.tokens, source.visible);
	}
	return summaries === 1 ? tokens + summaryTokens : tokens;
}
