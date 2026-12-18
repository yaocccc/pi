/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
/**
 * ObservationPack - keep large tool results reachable without replaying them.
 *
 * A large tool result is sent in full for its first few provider requests, then
 * replaced with a short, stable placeholder for every later request. The
 * original bytes are archived by observation id outside the provider context,
 * and the agent pulls exact pages back with the registered `obs_recall` tool.
 *
 * The mechanism never edits history in place. It rewrites only at the
 * projection layer (`pi.on("context")`), so the stored session stays intact and
 * recall keeps working after native compaction or a session resume.
 *
 * Storage lives under the active Pi session directory, or a private temporary
 * root for in-memory sessions. Temporary archives are retained for parent recall.
 */

import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ContextEditEntry, ExtensionAPI, ExtensionContext, ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runtimeRoot } from "../../runtime-paths.ts";
import { createLedger, type Ledger } from "./ledger.ts";
import {
	countLines,
	createObservation,
	ensureStored,
	estimateTokens,
	fullSendsFor,
	isObservationId,
	isPureTextResult,
	type Observation,
	observationText,
	placeholderFor,
	type RecallChunk,
	readRecallChunk,
} from "./observation.ts";

const RECALL_MAX_BYTES = 16 * 1024;
const RECALL_MAX_LINES = 400;
const RECALL_HEADER_RESERVE_BYTES = 512;
const RECALL_HEADER_LINES = 2;

const RECALL_LIMITS = {
	maxBytes: RECALL_MAX_BYTES - RECALL_HEADER_RESERVE_BYTES,
	maxLines: RECALL_MAX_LINES - RECALL_HEADER_LINES,
};

function editedResult(message: ToolResultMessage, edit: ContextEditEntry): ToolResultMessage | undefined {
	if (!edit.replacement) return undefined;
	const { content } = edit.replacement;
	if (typeof content === "string") return { ...message, content: [{ type: "text", text: content }] };
	if (!content.every(block => block.type === "text")) return undefined;
	return { ...message, content };
}

type BranchResult = { message: ToolResultMessage; edit?: ContextEditEntry };

// Compaction hides results from the projection but not from recall. Resolve
// explicit edits on the active branch, including those before compaction.
function* branchResults(branch: readonly SessionEntry[]) {
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of branch) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const { message } = entry;
		// Don't materialize text for unrelated (often compacted) results.
		yield { message, edit: edits.get(entry.id) };
	}
}

function indexResults(branch: readonly SessionEntry[]) {
	const sources = new Map<string, BranchResult[]>();
	for (const source of branchResults(branch)) {
		const id = source.message.toolCallId;
		const versions = sources.get(id);
		if (versions) versions.push(source);
		else sources.set(id, [source]);
	}
	return sources;
}

export function createObservationPackExtension(): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		const sentCounts = new Map<string, number>();
		// Only reuse metadata, never branch membership. Check all ID inputs
		// and the archive root even if a host reuses a mutable message object.
		const metadata = new WeakMap<ToolResultMessage, {
			root: string; call: string; name: string; blocks: string[]; observation?: Observation;
		}>();
		function observationFor({ message, edit }: BranchResult, root: string) {
			const result = edit ? editedResult(message, edit) : message;
			if (!result || !isPureTextResult(result)) return undefined;
			const blocks = result.content as TextContent[];
			const cached = metadata.get(message);
			// Snapshot strings, not mutable block references. Compare before joining,
			// including when the effective content comes from a context edit.
			if (cached?.root === root && cached.call === message.toolCallId && cached.name === message.toolName &&
				cached.blocks.length === blocks.length && blocks.every((block, i) => block.text === cached.blocks[i])) {
				return cached.observation;
			}
			const observation = createObservation(result, root);
			metadata.set(message, { root, call: message.toolCallId, name: message.toolName,
				blocks: blocks.map(block => block.text), observation });
			return observation;
		}
		const ledgers = new Map<string, Ledger>();
		const ledgerFor = (ctx: ExtensionContext): Ledger => {
			const root = runtimeRoot(ctx);
			let ledger = ledgers.get(root);
			if (!ledger) {
				ledger = createLedger(join(root, "observation-pack", "ledger.jsonl"));
				ledgers.set(root, ledger);
			}
			return ledger;
		};

		pi.registerTool({
			name: "obs_recall",
			label: "Recall Observation",
			description: "Read a stored large tool result by observation id and byte offset.",
			promptSnippet: "Recall a paged excerpt from a previously replaced large tool result",
			parameters: Type.Object({
				id: Type.String({ description: "Observation id from a placeholder" }),
				offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte offset, default 0" })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				if (!isObservationId(params.id)) throw new Error(`Unknown observation id: ${params.id}`);
				const offset = params.offset ?? 0;
				const root = runtimeRoot(ctx);
				let observation: Observation | undefined;
				for (const source of branchResults(ctx.sessionManager.getBranch())) {
					const candidate = observationFor(source, root);
					if (candidate?.id === params.id) {
						observation = candidate;
						break;
					}
				}
				if (!observation) throw new Error(`Unknown observation id: ${params.id}`);
				let chunk: RecallChunk;
				try {
					chunk = await readRecallChunk(observation, offset, RECALL_LIMITS);
				} catch (error) {
					if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
					// A fork gets a new archive root. Rebuild only from the active branch.
					await ensureStored(observation);
					chunk = await readRecallChunk(observation, offset, RECALL_LIMITS);
				}
				const header = [
					`[obs_recall id=${params.id} offset=${offset} next_offset=${chunk.nextOffset} eof=${chunk.eof}]`,
					`[chunk_bytes=${chunk.bytes} chunk_lines=${chunk.lines}; use next_offset to continue]`,
				].join("\n");
				const content = `${header}\n${chunk.text}`;
				if (Buffer.byteLength(content, "utf8") > RECALL_MAX_BYTES || countLines(content) > RECALL_MAX_LINES) {
					throw new Error("Recall output exceeded its hard limit");
				}
				const { bytes, lines, nextOffset, eof } = chunk;
				const details = { id: params.id, offset, bytes, lines, nextOffset, eof };
				await ledgerFor(ctx)({ event: "recall", ...details });
				return { content: [{ type: "text", text: content }], details };
			},
		});

		pi.on("context", async (event, ctx: ExtensionContext) => {
			// Preserve Pi's cloned message identities so mid-conversation system
			// deltas aren't folded into the cached prefix.
			const projected = event.messages;
			let historyResults: Set<ToolResultMessage> | undefined;
			let branch: SessionEntry[] | undefined;
			let sources: ReturnType<typeof indexResults> | undefined;
			let root: string;
			try {
				root = runtimeRoot(ctx);
			} catch (error) {
				// Temporary root creation/invalid session identity must also fail open.
				const reason = error instanceof Error ? error.message : String(error);
				console.error(`[observationpack] fail-open for runtime root: ${reason}`);
				return { messages: projected };
			}
			let requestIndex: number | undefined;
			let assistantsBefore = 0;
			for (let index = 0; index < projected.length; index += 1) {
				const message = projected[index];
				if (message?.role === "assistant") assistantsBefore += 1;
				if (!message || !isPureTextResult(message)) continue;

				try {
					const text = observationText(message);
					if (!text) continue;
					// Index once per request. Earlier context handlers may redact a
					// result; never substitute history or pack an unrecallable version.
					if (!sources) {
						branch = ctx.sessionManager.getBranch?.();
						sources = indexResults(branch ?? []);
					}
					const versions = sources.get(message.toolCallId);
					let observation: Observation | undefined;
					if (versions) {
						for (const source of versions) {
							if (source.message.toolName !== message.toolName) continue;
							const candidate = observationFor(source, root);
							if (candidate?.text === text) {
								observation = candidate;
								break;
							}
						}
					} else {
						// A pending result may arrive before persistence. With recorded
						// history, require its call, not just an unfamiliar result ID.
						const matches = (m: AgentMessage) => m.role === "assistant" && m.content.some(
							block => block.type === "toolCall" && block.id === message.toolCallId && block.name === message.toolName,
						);
						if (sources.size && !projected.some(matches) &&
							!branch?.some(entry => entry.type === "message" && matches(entry.message))) continue;
						observation = createObservation(message, root, text);
					}
					if (!observation) continue;
					// Only observations need a request number. On resume, the assistants
					// following this result count as its prior sends.
					if (requestIndex === undefined) {
						requestIndex = assistantsBefore + 1;
						for (let i = index + 1; i < projected.length; i++) {
							if (projected[i]?.role === "assistant") requestIndex += 1;
						}
					}
					await ensureStored(observation);

					const sendCountKey = `${root}\0${observation.id}`;
					const previousSends = sentCounts.get(sendCountKey) ?? requestIndex - 1 - assistantsBefore;
					const original = {
						tool: observation.toolName,
						originalBytes: observation.bytes,
						originalLines: observation.lines,
						originalTokens: observation.tokens,
					};
					if (previousSends < fullSendsFor(observation.toolName)) {
						await ledgerFor(ctx)({
							event: "full",
							id: observation.id,
							request: requestIndex,
							...original,
							contentHash: observation.contentHash,
						});
						sentCounts.set(sendCountKey, previousSends + 1);
						continue;
					}

					// Pi clones once per handler chain. An earlier extension may have
					// returned session-owned objects. Index them only on the first pack.
					if (!historyResults) {
						const entries = ctx.sessionManager.getEntries?.() ?? branch ?? [];
						historyResults = new Set();
						for (const entry of entries) {
							if (entry.type === "message" && entry.message.role === "toolResult") historyResults.add(entry.message);
						}
					}
					const placeholder = placeholderFor(observation);
					const placeholderTokens = estimateTokens(placeholder);
					const removedTokens = Math.max(0, observation.tokens - placeholderTokens);
					await ledgerFor(ctx)({
						event: "placeholder",
						id: observation.id,
						request: requestIndex,
						sendNumber: previousSends + 1,
						...original,
						placeholderBytes: Buffer.byteLength(placeholder, "utf8"),
						placeholderTokens,
						removedTokens,
					});
					const content: ToolResultMessage["content"] = [{ type: "text", text: placeholder }];
					if (historyResults.has(message)) projected[index] = { ...message, content };
					else message.content = content;
					sentCounts.set(sendCountKey, previousSends + 1);
				} catch (error) {
					// Fail open: a packing failure must never cost the agent its observation.
					const reason = error instanceof Error ? error.message : String(error);
					console.error(`[observationpack] fail-open for tool result: ${reason}`);
				}
			}

			return { messages: projected };
		});
	};
}

export {
	createObservation,
	FULL_SENDS,
	type Observation,
	PLACEHOLDER_EXCERPT_BYTES,
	placeholderFor,
	THRESHOLD_BYTES,
} from "./observation.ts";

export function registerObservationPack(pi: ExtensionAPI): void {
	createObservationPackExtension()(pi);
}

export default registerObservationPack;
