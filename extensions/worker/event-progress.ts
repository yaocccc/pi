import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { estimateToolTokens } from "./token-estimate.ts";
import { addWorkerUsage, appendUiActivity, emptyWorkerUsage, estimateMessageTokens, messageUsage, summarizeToolArgs, summarizeToolResult, uiSnippet, createThinkingActivityRecorder } from "./data.ts";
import type { WorkerUiActivity, WorkerUiActivityStatus } from "./types";

// Project child protocol events into display activities and token counts.
// Process completion, transcript recording and error handling stay with the caller.
export function createWorkerEventProgress(activities: WorkerUiActivity[], emit: (force?: boolean) => void) {
	// One entry per seen call, even when the first event is a result.
	// Keep only counts, not potentially large or sensitive raw arguments.
	const toolArgumentTokens = new Map<string, number>();
	let settledUsage = emptyWorkerUsage();
	let streamUsage = emptyWorkerUsage();
	let streamChars = 0;
	let lastInput: number | undefined;
	let currentTurn = 1;
	let activeTurn = true;
	const snapshot = () => {
		const usage = addWorkerUsage(settledUsage, streamUsage);
		usage.turns = Math.max(settledUsage.turns, activeTurn ? currentTurn : 0);
		if (lastInput !== undefined) usage.lastInput = lastInput;
		return { toolCalls: toolArgumentTokens.size, usage };
	};
	const upsertTool = (id: string, name: string, status: WorkerUiActivityStatus, detail?: string, contextSizeEstimate?: number) => {
		if (!toolArgumentTokens.has(id)) toolArgumentTokens.set(id, 0);
		const activityId = `tool:${id}`;
		const previous = activities.find((item) => item.id === activityId);
		appendUiActivity(activities, {
			id: activityId,
			type: "tool",
			status,
			label: uiSnippet(name, 32) || "未知工具",
			detail: detail || previous?.detail,
			contextSizeEstimate: contextSizeEstimate ?? previous?.contextSizeEstimate,
			at: Date.now(),
		});
		emit(status !== "running");
	};
	const startTool = (id: string, name: string, args: unknown) => {
		if (args !== undefined) toolArgumentTokens.set(id, estimateToolTokens(args, { content: [] }));
		upsertTool(id, name, "running", summarizeToolArgs(args));
	};
	const finishTool = (id: string, name: string, isError: unknown, result: any) => {
		const detail = summarizeToolResult(result);
		const tokens = Array.isArray(result?.content)
			? (toolArgumentTokens.get(id) ?? 0) + estimateTokens({ ...result, role: "toolResult" })
			: undefined;
		upsertTool(id, name, isError ? "failed" : "completed", detail, tokens);
	};
	const recordThinking = createThinkingActivityRecorder(activities, emit);
	function record(event: any) {
		recordThinking(event);
		if (event.type === "turn_start") {
			currentTurn = Math.max(currentTurn, Number(event.turnIndex) + 1 || settledUsage.turns + 1);
			activeTurn = true;
			emit(true);
			return;
		}
		if (event.type === "message_update") {
			// JSON mode strips the partial message and sends cumulative usage beside the delta.
			const source = event.usage != null ? event : event.message;
			const delta = event.assistantMessageEvent?.delta;
			const partialTokens = estimateMessageTokens(event.message);
			if (typeof delta === "string") streamChars += delta.length;
			if (source?.usage) streamUsage = messageUsage(source);
			streamUsage.output = Math.max(streamUsage.output, partialTokens, Math.ceil(streamChars / 4));
			activeTurn = true;
			emit();
			return;
		}
		if (event.type === "message_end" && event.message?.role === "assistant") {
			// Explicit usage (even zero) replaces provisional counts for this attempt.
			const reported = event.message.usage != null ? messageUsage(event.message, 1) : {
				...streamUsage, turns: 1, output: Math.max(streamUsage.output, estimateMessageTokens(event.message)),
			};
			// Only a per-call total proves the usage belongs to this call; Codex reports run totals.
			const raw = event.message.usage;
			lastInput = Number(raw?.totalTokens) > 0 ? reported.input + reported.cacheRead + reported.cacheWrite : undefined;
			streamChars = 0;
			settledUsage = addWorkerUsage(settledUsage, reported);
			currentTurn = Math.max(currentTurn, settledUsage.turns);
			streamUsage = emptyWorkerUsage();
			activeTurn = false;
			for (const part of event.message.content ?? []) {
				if (part?.type === "toolCall") startTool(part.id, part.name, part.arguments);
			}
			return;
		}
		if ((event.type === "message_end" || event.type === "tool_result_end") && event.message?.role === "toolResult") {
			const result = event.message;
			finishTool(result.toolCallId, result.toolName, result.isError, result);
			return;
		}
		const { toolCallId: id, toolName: name } = event;
		if (!id || !name) return;
		if (event.type === "tool_execution_start") startTool(id, name, event.args);
		else if (event.type === "tool_execution_update") {
			upsertTool(id, name, "running", summarizeToolResult(event.partialResult) ?? summarizeToolArgs(event.args));
		} else if (event.type === "tool_execution_end") finishTool(id, name, event.isError, event.result);
	}
	return { record, snapshot };
}
