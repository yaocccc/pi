/**
 * Preparation-only port of Pi 0.87.1 core/compaction/{compaction,utils}.ts,
 * reviewed and updated against Pi 1.0.2 (including nested tool file tracking).
 * Copyright (c) 2025 Mario Zechner — MIT; see LICENSE.pi.
 * Pinned pure logic; only public package imports. Summary generation stays native.
 * Local deviation: carry file tracking from our marked fromHook compactions too.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { buildSessionProjection, sessionEntryToContextMessages, estimateTokens, calculateContextTokens,
  type compact, type CompactionEntry, type ProjectedSessionEntry, type SessionEntry,
  type SessionProjection, type FileOperations, type CutPointResult,
} from "@earendil-works/pi-coding-agent";
export type CompactionPreparation = Parameters<typeof compact>[0];
export type EffectiveCompactionSettings = CompactionPreparation["settings"];
export const NATIVE_PREPARATION_VERSION = "1.0.2";
// Persisted format marker: keep reading checkpoints created by the original port.
export const OCC_FILE_TRACKING = "sol-pi-occ-native-0.87.1";
export interface ContextUsageEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
}

/** Seed file tracking from Pi-generated or explicitly marked OCC checkpoints. */
function previousFileOps(previous?: CompactionEntry): FileOperations {
	const fileOps = createFileOps();
	const details = previous?.details as (CompactionDetails & { preparation?: string }) | undefined;
	// fromHook is retained for compatibility with existing session files.
	if (!details || (previous?.fromHook && details.preparation !== OCC_FILE_TRACKING)) return fileOps;
	if (Array.isArray(details.readFiles)) {
		for (const path of details.readFiles) fileOps.read.add(path);
	}
	if (Array.isArray(details.modifiedFiles)) {
		for (const path of details.modifiedFiles) fileOps.edited.add(path);
	}
	return fileOps;
}

export function createFileOps(): FileOperations {
	return {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
}

/**
 * Extract file operations from assistant calls and Pi's bounded nested-call records.
 * Like native preparation, track attempted operations even if a call failed.
 */
export function extractFileOpsFromMessage(message: AgentMessage, fileOps: FileOperations): void {
	if (message.role === "toolResult") {
		for (const call of message.nestedCalls?.calls ?? []) addFileOp(call.name, call.arguments, fileOps);
		return;
	}
	if (message.role !== "assistant" || !Array.isArray(message.content)) return;
	for (const block of message.content) {
		if (typeof block !== "object" || block?.type !== "toolCall") continue;
		if ("name" in block && "arguments" in block) addFileOp(block.name, block.arguments, fileOps);
	}
}

function addFileOp(toolName: string, args: Record<string, unknown> | undefined, fileOps: FileOperations): void {
	const path = args?.path;
	if (typeof path !== "string" || !path) return;
	if (toolName === "read") fileOps.read.add(path);
	else if (toolName === "write") fileOps.written.add(path);
	else if (toolName === "edit") fileOps.edited.add(path);
}

/** Use the last successful assistant usage and estimate only its trailing messages. */
function estimateFromUsage(messages: AgentMessage[]) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") continue;
		const usageTokens = message.usage && calculateContextTokens(message.usage);
		if (!(usageTokens > 0)) continue;
		let trailingTokens = 0;
		for (let j = i + 1; j < messages.length; j++) trailingTokens += estimateTokens(messages[j]);
		return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: i };
	}
}

function estimateFromMessages(messages: AgentMessage[], projected: boolean): ContextUsageEstimate {
	// In a projection, only the current system prompt, not its historical deltas, is visible.
	const system = projected && getCurrentSystemMessage(messages);
	let tokens = system ? estimateTokens(system) : 0;
	for (const message of messages) {
		if (!projected || message.role !== "system") tokens += estimateTokens(message);
	}
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	return estimateFromUsage(messages) ?? estimateFromMessages(messages, false);
}

// Pi walks the path twice (settings and context). Share the ID index only
// within this projection, never between turns or across branch snapshots.
export function projectBranch(entries: SessionEntry[]) {
	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) byId.set(entry.id, entry);
	return buildSessionProjection(entries, undefined, byId);
}

export function projectContext(branch: SessionEntry[]) {
	const projected = projectBranch(branch);
	return { branch, projected, usage: estimateProjectedContextTokens(projected, branch) };
}

/** Estimate projected context without trusting usage captured before a later edit or compaction. */
export function estimateProjectedContextTokens(
	projection: SessionProjection,
	branchEntries: SessionEntry[],
): ContextUsageEstimate {
	const estimate = estimateFromUsage(projection.messages);
	if (estimate) {
		let end = 0;
		const id = projection.entries.find(({ messages }) => {
			end += messages.length;
			return estimate.lastUsageIndex < end;
		})?.sourceEntry.id;
		const index = id ? branchEntries.findIndex((entry) => entry.id === id) : -1;
		if (index >= 0) {
			for (let i = branchEntries.length - 1; i >= index; i--) {
				const { type } = branchEntries[i];
				if (type === "context_edit" || type === "compaction") return estimateFromMessages(projection.messages, true);
			}
			return estimate;
		}
	}
	return estimateFromMessages(projection.messages, true);
}

function isTurnStartMessage({ role }: AgentMessage): boolean {
	return role === "user" || role === "bashExecution" || role === "custom" ||
		role === "branchSummary" || role === "compactionSummary";
}

function isCutPointMessage(message: AgentMessage): boolean {
	return message.role === "assistant" || isTurnStartMessage(message);
}

// A recovery attempt and its omission edits are context-invisible after the last
// visible input. Advance only for a closed suffix containing an omitted assistant
// attempt; arbitrary metadata must not move the cut past unsent input.
function isRecoverySuffix(entries: ProjectedSessionEntry[], start: number): boolean {
	const omitted = new Set<string>();
	let omittedAssistant = false;
	for (let i = start; i < entries.length; i++) {
		const { sourceEntry, messages } = entries[i];
		if (sourceEntry.type === "compaction") return false;
		if (sourceEntry.type === "context_edit" || !sessionEntryToContextMessages(sourceEntry).length) continue;
		if (messages.length) return false;
		omitted.add(sourceEntry.id);
		if (sourceEntry.type === "message" && sourceEntry.message.role === "assistant") omittedAssistant = true;
	}
	if (!omittedAssistant) return false;
	for (let i = start; i < entries.length; i++) {
		const { sourceEntry } = entries[i];
		if (sourceEntry.type === "context_edit" && sourceEntry.replacement !== null && !omitted.has(sourceEntry.targetId)) {
			return false;
		}
	}
	return true;
}

function findProjectedCutPoint(
	entries: ProjectedSessionEntry[],
	startIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	// Remember the nearest legal cut at or after the budget boundary. If the
	// boundary lands after the final cut, continue back to that last legal cut.
	let cutIndex = -1;
	let accumulatedTokens = 0;
	let exceededBudget = false;
	for (let i = entries.length - 1; i >= startIndex; i--) {
		const { sourceEntry, messages } = entries[i];
		if (sourceEntry.type !== "compaction" && messages.some(isCutPointMessage)) cutIndex = i;
		if (!exceededBudget) {
			let tokens = 0;
			for (const message of messages) tokens += estimateTokens(message);
			accumulatedTokens += tokens;
			exceededBudget = tokens !== 0 && accumulatedTokens >= keepRecentTokens;
		}
		if (exceededBudget && cutIndex >= 0) break;
	}
	if (cutIndex < 0) return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	if (exceededBudget && isRecoverySuffix(entries, cutIndex + 1)) cutIndex++;

	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}
	let turnStartIndex = -1;
	for (let i = cutIndex; i >= startIndex; i--) {
		const { sourceEntry, messages } = entries[i];
		if (sourceEntry.type === "compaction" || !messages.some(isTurnStartMessage)) continue;
		if (i < cutIndex) turnStartIndex = i;
		break;
	}
	return { firstKeptEntryIndex: cutIndex, turnStartIndex, isSplitTurn: turnStartIndex !== -1 };
}

export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: EffectiveCompactionSettings,
): CompactionPreparation | undefined {
	return prepareWithContext(pathEntries, settings)?.preparation;
}

export function prepareWithContext(pathEntries: SessionEntry[], settings: EffectiveCompactionSettings) {
	if (pathEntries.at(-1)?.type === "compaction") return undefined;

	const context = projectContext(pathEntries);
	const { entries } = context.projected;
	// The newest compaction is projected first. Older compaction entries can still
	// occur in its retained raw range, but their projected contribution is empty.
	const first = entries[0];
	const previous = first?.sourceEntry.type === "compaction" && first.messages.length ? first.sourceEntry : undefined;
	const start = previous ? 1 : 0;
	const { firstKeptEntryIndex, turnStartIndex, isSplitTurn } =
		findProjectedCutPoint(entries, start, settings.keepRecentTokens);
	const firstKeptEntryId = entries[firstKeptEntryIndex]?.sourceEntry.id;
	if (!firstKeptEntryId || firstKeptEntryIndex === start) return undefined;

	// The canonical projection has already selected the previous compaction's retained tail.
	// Collect file operations from both the edited history and any split turn prefix.
	const fileOps = previousFileOps(previous);
	const messagesToSummarize: AgentMessage[] = [];
	const turnPrefixMessages: AgentMessage[] = [];
	for (let i = start; i < firstKeptEntryIndex; i++) {
		const entry = entries[i];
		if (entry.sourceEntry.type === "compaction") continue;
		const target = isSplitTurn && i >= turnStartIndex ? turnPrefixMessages : messagesToSummarize;
		for (const message of entry.messages) {
			// System messages are prompt state, not conversation; the compaction entry carries their replay.
			if (message.role === "system") continue;
			target.push(message);
			extractFileOpsFromMessage(message, fileOps);
		}
	}
	if (!messagesToSummarize.length && !turnPrefixMessages.length) return undefined;

	const preparation: CompactionPreparation = {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore: context.usage.tokens,
		previousSummary: previous?.summary,
		fileOps,
		settings,
	};
	return { preparation, context };
}
