import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateCost, getCurrentSystemMessage, type AnyModel, type Usage } from "@earendil-works/pi-ai";
import { buildSessionProjection, convertToLlm, estimateTokens, serializeConversation, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateProjectedContextTokens, OCC_FILE_TRACKING, type CompactionPreparation } from "./native-preparation.ts";
import { estimateNativeCompactionTokens } from "./projection.ts";

export const DEFAULT_NATIVE_SUMMARY_TOKEN_ESTIMATE = 3_000;

/** Only checkpoints committed on this branch by our own native preparation. */
export function forecastSummaryTokens(branch: readonly SessionEntry[]): number {
	let count = 0, total = 0;
	for (let i = branch.length - 1; i >= 0 && count < 5; i--) {
		const entry = branch[i];
		if (entry.type !== "compaction" || !entry.summary.trim() ||
			(entry.details as { preparation?: string } | undefined)?.preparation !== OCC_FILE_TRACKING) continue;
		total += Math.ceil(entry.summary.length / 4);
		count++;
	}
	return count ? Math.ceil(total / count) : DEFAULT_NATIVE_SUMMARY_TOKEN_ESTIMATE;
}

/** Mirror compact's serialized input (including its tool truncation), not OP's main-request placeholders. */
export function summaryInputTokens(preparation: CompactionPreparation): number[] {
	const { messagesToSummarize, turnPrefixMessages, previousSummary, isSplitTurn } = preparation;
	const split = isSplitTurn && turnPrefixMessages.length > 0;
	// Approximate the native system prompt, wrappers, instructions and additional focus per call.
	const estimate = (messages: AgentMessage[]) => 400 + Math.ceil(serializeConversation(convertToLlm(messages)).length / 4);
	const history = split && !messagesToSummarize.length ? 0
		: estimate(messagesToSummarize) + Math.ceil((previousSummary?.length ?? 0) / 4);
	const inputs = history ? [history] : [];
	if (split) inputs.push(estimate(turnPrefixMessages));
	return inputs;
}

function catalogCost(model: AnyModel, counts: Omit<Usage, "cost">): Usage["cost"] {
	return calculateCost(model, { ...counts, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
}

/** Ask Pi to price one cached token within this input, keeping its tier threshold exact. */
export function cacheReadRate(model: AnyModel, tokens: number): number | undefined {
	if (!model.cost?.tiers?.length || tokens < 1) return model.cost?.cacheRead;
	return catalogCost(model, {
		input: tokens - 1, cacheRead: 1, cacheWrite: 0, output: 0, totalTokens: tokens,
	}).cacheRead * 1_000_000;
}

/** Forecast across inputs, or settle ONE successful call with its own usage.
 * The checkpoint's combined usage cannot recover per-request tiers. */
export function summaryCostTokens(
	model: AnyModel, cacheRead: number | undefined, inputs: readonly number[], output: number, usage?: Usage,
): number {
	if (!cacheRead || cacheRead <= 0 || !Number.isFinite(cacheRead)) return 0;
	let cost = usage?.cost?.total;
	if (cost === undefined || !Number.isFinite(cost) || cost < 0 || (cost === 0 && !usage?.cost?.totalFromProvider)) {
		if (!model.cost) return 0;
		if (usage && usage.input + usage.cacheRead + usage.cacheWrite + usage.output > 0) {
			cost = catalogCost(model, usage).total;
		} else {
			// Only a forecast needs to share a single output budget across calls.
			cost = inputs.reduce((sum, input, i) => {
				const share = Math.floor(output / inputs.length) + (i < output % inputs.length ? 1 : 0);
				return sum + catalogCost(model, { input, output: share, cacheRead: 0, cacheWrite: 0, totalTokens: input + share }).total;
			}, 0);
		}
	}
	const tokens = cost * 1_000_000 / cacheRead;
	return Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
}

export type PricingModel = { provider: string; id: string; api: string };
const RESPONSES_APIS = new Set(["openai-responses", "openai-codex-responses", "azure-openai-responses"]);
const sameModel = (message: AgentMessage, model: PricingModel): boolean => message.role === "assistant" &&
	message.provider === model.provider && message.model === model.id && message.api === model.api;

/** Only Responses replays opaque reasoning items; their byte length is NOT a token count. */
function reasoningExtra(message: AgentMessage, model: PricingModel): { tokens: number; ids: string[] } | undefined {
	if (message.role !== "assistant" || !sameModel(message, model) ||
		!["stop", "toolUse"].includes(message.stopReason)) return;
	const reasoning = message.usage?.reasoning;
	if (typeof reasoning !== "number" || !Number.isSafeInteger(reasoning) || reasoning <= 0 ||
		!Number.isSafeInteger(message.usage?.output) || reasoning > message.usage.output) return;
	const blocks = message.content.filter(block => block.type === "thinking");
	if (!blocks.length) return;
	const ids: string[] = [];
	let visibleChars = 0;
	for (const block of blocks) {
		if (block.type !== "thinking" || !block.thinkingSignature) return;
		try {
			const item = JSON.parse(block.thinkingSignature);
			if (item?.type !== "reasoning" || typeof item.id !== "string" || !item.id ||
				typeof item.encrypted_content !== "string" || !item.encrypted_content) return;
			ids.push(item.id);
		} catch { return; }
		visibleChars += block.thinking.length;
	}
	if (ids.length > 1 && new Set(ids).size !== ids.length) return;
	// estimateTokens already counted the visible thinking text. Usage is per
	// assistant, NOT per reasoning item; neither may be counted twice.
	return { tokens: Math.max(0, reasoning - Math.ceil(visibleChars / 4)), ids };
}

function assistantKey(message: AgentMessage): string | undefined {
	if (message.role !== "assistant") return;
	return JSON.stringify([message.provider, message.api, message.model, message.timestamp, message.content]);
}

/**
 * Keep native/provider usage as the context-size anchor, and credit the native
 * removable prefix for BOTH projected text and replayed opaque reasoning.
 * Historical reasoning usage is an estimate of replay cost, not exact billing.
 * Credit requires same-model, unique, unchanged source/projection matches and
 * fresh native usage. Unexplained usage stays in retained cost, never in savings.
 */
export function estimateCompactionPricing(input: {
	preparation: CompactionPreparation;
	branch: SessionEntry[];
	observedMessages?: readonly AgentMessage[];
	observedLeafId?: string | null;
	model: PricingModel | undefined;
}) {
	const { preparation, branch, observedMessages, model } = input;
	// Raw history may include full results already packed or omitted in provider context.
	const visibleArchiveTokens = observedMessages ? estimateNativeCompactionTokens(preparation, observedMessages) : 0;
	const projected = buildSessionProjection(branch);
	const usage = estimateProjectedContextTokens(projected, branch);
	let writeTokens = usage.tokens;
	if (usage.lastUsageIndex === null && observedMessages && input.observedLeafId) {
		// The request already contains everything through this leaf, including OP
		// placeholders. Only append the assistant/tool messages produced afterwards.
		// Find the suffix in branch order: projection moves the latest checkpoint to the front.
		const anchor = branch.findIndex(entry => entry.id === input.observedLeafId);
		if (anchor !== -1) {
			const tail: AgentMessage[] = [];
			if (anchor + 1 < branch.length) {
				const appended = new Set<string>();
				for (let i = anchor + 1; i < branch.length; i++) appended.add(branch[i].id);
				for (const entry of projected.entries) {
					if (!appended.has(entry.sourceEntry.id)) continue;
					for (const message of entry.messages) tail.push(message);
				}
			}
			const visible = tail.length ? observedMessages.concat(tail) : observedMessages;
			const system = getCurrentSystemMessage(visible);
			writeTokens = system ? estimateTokens(system) : 0;
			for (const message of visible) if (message.role !== "system") writeTokens += estimateTokens(message);
		}
	}
	const lastUsage = usage.lastUsageIndex === null ? undefined : projected.messages[usage.lastUsageIndex];
	const observedVisibleTokens = observedMessages?.reduce((sum, message) => sum + estimateTokens(message), 0) ?? null;
	// The budget prevents stale/inconsistent historical counts from claiming more
	// hidden savings than current usage allows. Retained reasoning shares it too.
	const reasoningBudgetTokens = observedVisibleTokens === null ? 0
		: Math.max(0, writeTokens - Math.max(visibleArchiveTokens, observedVisibleTokens));
	let reasoningStatus = "available";
	if (!model || !RESPONSES_APIS.has(model.api)) reasoningStatus = "unsupported_model";
	else if (!observedMessages?.length) reasoningStatus = "no_observed_projection";
	else if (!lastUsage) reasoningStatus = "no_current_usage";
	else if (!sameModel(lastUsage, model)) reasoningStatus = "usage_model_mismatch";

	let observedReasoningTokens = 0, removableReasoningTokens = 0, matchedReasoningMessages = 0;
	if (reasoningStatus === "available" && observedMessages && model) {
		// Keep a tombstone for ambiguous keys instead of collecting every duplicate.
		const sources = new Map<string, AgentMessage | undefined>();
		for (const messages of [preparation.messagesToSummarize, preparation.turnPrefixMessages]) {
			for (const message of messages) {
				const key = assistantKey(message);
				if (key !== undefined) sources.set(key, sources.has(key) ? undefined : message);
			}
		}
		const candidates = new Map<string, ReturnType<typeof reasoningExtra>>();
		const signatureCounts = new Map<string, number>();
		for (const message of observedMessages) {
			const key = assistantKey(message);
			if (key === undefined) continue;
			const extra = reasoningExtra(message, model);
			candidates.set(key, candidates.has(key) ? undefined : extra);
			if (!extra) continue;
			for (const id of extra.ids) signatureCounts.set(id, (signatureCounts.get(id) ?? 0) + 1);
		}
		for (const [key, extra] of candidates) {
			if (!extra || extra.ids.some(id => signatureCounts.get(id) !== 1)) continue;
			observedReasoningTokens += extra.tokens;
			const source = sources.get(key);
			if (!source) continue;
			const original = reasoningExtra(source, model);
			if (!original) continue;
			removableReasoningTokens += Math.min(original.tokens, extra.tokens);
			matchedReasoningMessages++;
		}
		if (!observedReasoningTokens) reasoningStatus = "no_verified_reasoning_usage";
	}
	const reasoningCreditScale = observedReasoningTokens > 0 ? Math.min(1, reasoningBudgetTokens / observedReasoningTokens) : 0;
	const reasoningArchiveTokens = Math.floor(removableReasoningTokens * reasoningCreditScale);
	return {
		writeTokens, archiveTokens: visibleArchiveTokens + reasoningArchiveTokens,
		visibleArchiveTokens, reasoningArchiveTokens, observedVisibleTokens,
		observedReasoningTokens, removableReasoningTokens, matchedReasoningMessages,
		reasoningBudgetTokens, reasoningCreditScale, reasoningStatus,
		unattributedUsageTokens: observedVisibleTokens === null ? null
			: Math.max(0, writeTokens - observedVisibleTokens - observedReasoningTokens * reasoningCreditScale),
		contextTokenSource: usage.lastUsageIndex === null ? "visible_estimate" : "provider_usage_plus_tail",
		postCompactionEstimateKind: "usage_anchored_estimate_not_measurement",
	};
}
