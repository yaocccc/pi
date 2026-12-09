import type { Route, WorkerTask } from "./types.ts";

// External CLI backends. Each one is launched non-interactively and its JSONL
// output is translated into the pi event shapes that progress, usage and the
// transcript already consume, so nothing downstream knows which CLI ran.

type PiEvent = Record<string, any>;
type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };
const NO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

export interface BackendAdapter {
	/** One line of the CLI's output; unknown records translate to nothing. */
	translate(record: any): PiEvent[];
	/** Whatever is still buffered when the process ends without a terminal record. */
	flush(): PiEvent[];
}

/** Every mode but executor stays read-only. executor is deliberately unrestricted:
 * these CLIs have no hook for allowedPaths, and the host still reports the Git delta. */
export function backendInvocation(route: Route, task: WorkerTask, systemPrompt: string, systemPath: string, prompt: string): { command: string; args: string[] } {
	const readOnly = task.mode !== "executor";
	if (route.backend === "codex") {
		// codex exec has no system prompt option; the role prompt leads the task instead.
		return { command: "codex", args: ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", readOnly ? "read-only" : "danger-full-access", "-m", route.modelId, "-c", `model_reasoning_effort="${route.thinking}"`, "--", `${systemPrompt}\n\n${prompt}`] };
	}
	if (route.backend === "claude") {
		return { command: "claude", args: ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--no-session-persistence", "--model", route.modelId, "--effort", route.thinking, "--permission-mode", "bypassPermissions", ...(readOnly ? ["--disallowedTools", "Edit", "Write", "NotebookEdit"] : []), "--append-system-prompt-file", systemPath, "--", prompt] };
	}
	throw new Error(`无外部调用的 backend: ${route.backend}`);
}

export function createBackendAdapter(route: Route): BackendAdapter | undefined {
	return route.backend === "codex" ? codexAdapter(route) : route.backend === "claude" ? claudeAdapter() : undefined;
}

function assistant(provider: string, model: string | undefined, content: any[], usage: Usage, error?: string): PiEvent[] {
	const stopReason = error ? "error" : content.some((part) => part.type === "toolCall") ? "toolUse" : "stop";
	const message = { role: "assistant", provider, model, content, usage, stopReason, ...(error ? { errorMessage: error } : {}), timestamp: Date.now() };
	return [{ type: "message_start", message: { ...message, content: [] } }, { type: "message_end", message }];
}

const toolStart = (id: string, name: string, args: unknown): PiEvent => ({ type: "tool_execution_start", toolCallId: id, toolName: name, args });

function toolEnd(id: string, name: string, text: string, isError: boolean): PiEvent[] {
	const content = [{ type: "text", text }];
	return [
		{ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content }, isError },
		{ type: "message_end", message: { role: "toolResult", toolCallId: id, toolName: name, content, isError, timestamp: Date.now() } },
	];
}

// `claude -p --output-format stream-json --include-partial-messages`
// One API message arrives as an `assistant` record per content block, and a tool
// can finish before its message does. Only message_delta carries the message's
// final usage, so a message is emitted at message_stop, followed by its tools.
function claudeAdapter(): BackendAdapter {
	let model: string | undefined;
	let pending: { id: string; content: any[]; usage: any } | undefined;
	let results: PiEvent[] = [];
	const toolNames = new Map<string, string>();
	const flush = (error?: string): PiEvent[] => {
		if (!pending) return results.splice(0);
		const { content } = pending;
		// usage may be absent, null or malformed in the stream: count it as empty.
		const raw: Record<string, unknown> = pending.usage && typeof pending.usage === "object" ? pending.usage : {};
		pending = undefined;
		const usage = { input: Number(raw.input_tokens) || 0, output: Number(raw.output_tokens) || 0, cacheRead: Number(raw.cache_read_input_tokens) || 0, cacheWrite: Number(raw.cache_creation_input_tokens) || 0 };
		return [
			...assistant("claude", model, content, { ...usage, totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite }, error),
			...content.filter((part) => part.type === "toolCall").map((part) => toolStart(part.id, part.name, part.arguments)),
			...results.splice(0),
		];
	};
	return {
		flush: () => flush(),
		translate(record) {
			// Subagent traffic belongs to the Task tool call that spawned it.
			if (!record || typeof record !== "object" || record.parent_tool_use_id) return [];
			if (record.type === "system" && record.subtype === "init") model = record.model;
			if (record.type === "stream_event") {
				// A delta may carry only output_tokens: merge, never drop known input/cache counts.
				if (record.event?.type === "message_delta" && pending && record.event.usage && typeof record.event.usage === "object") {
					pending.usage = { ...(pending.usage && typeof pending.usage === "object" ? pending.usage : {}), ...record.event.usage };
				}
				return record.event?.type === "message_stop" ? flush() : [];
			}
			if (record.type === "assistant" && record.message) {
				const out = pending && pending.id !== record.message.id ? flush() : [];
				pending ??= { id: record.message.id, content: [], usage: record.message.usage };
				for (const block of record.message.content ?? []) {
					if (block?.type === "text") pending.content.push({ type: "text", text: block.text });
					else if (block?.type === "thinking" && block.thinking) pending.content.push({ type: "thinking", thinking: block.thinking });
					else if (block?.type === "tool_use") {
						toolNames.set(block.id, block.name);
						pending.content.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.input });
					}
				}
				return out;
			}
			if (record.type === "user" && Array.isArray(record.message?.content)) {
				for (const block of record.message.content) {
					if (block?.type !== "tool_result") continue;
					const text = typeof block.content === "string" ? block.content : (block.content ?? []).map((part: any) => part?.text ?? "").join("\n");
					results.push(...toolEnd(block.tool_use_id, toolNames.get(block.tool_use_id) ?? "tool", text, Boolean(block.is_error)));
				}
				return pending ? [] : results.splice(0);
			}
			if (record.type === "result") {
				if (!record.is_error && record.subtype === "success") return flush();
				const detail = String(record.result || (record.errors ?? []).join("; ") || "");
				pending ??= { id: "result", content: detail ? [{ type: "text", text: detail }] : [], usage: undefined };
				return flush(`Claude ${record.subtype ?? "error"}${detail ? `: ${detail}` : ""}`);
			}
			return [];
		},
	};
}

// `codex exec --json`
// Items carry no enclosing model message, so each tool call becomes its own
// assistant turn. Usage is only reported once, for the whole run, at turn.completed.
function codexAdapter(route: Route): BackendAdapter {
	let thinking: any[] = [];
	let pending: any[] | undefined;
	let lastError: string | undefined;
	let turnEnded = false;
	const started = new Set<string>();
	const message = (content: any[], usage = NO_USAGE, error?: string) => assistant("codex", route.modelId, content, usage, error);
	const flush = (usage?: Usage, error?: string): PiEvent[] => {
		if (!pending && !usage && !error) return [];
		const content = pending ?? thinking.splice(0);
		pending = undefined;
		return message(content, usage, error);
	};
	const tool = (item: any): { name: string; args: unknown; text: string } | undefined => {
		switch (item.type) {
			case "command_execution": return { name: "bash", args: { command: item.command }, text: String(item.aggregated_output ?? "") };
			case "file_change": return { name: "apply_patch", args: { changes: item.changes }, text: (item.changes ?? []).map((change: any) => `${change.kind} ${change.path}`).join("\n") };
			case "mcp_tool_call": return { name: `${item.server}.${item.tool}`, args: item.arguments, text: item.error?.message ?? JSON.stringify(item.result ?? null) };
			case "web_search": return { name: "web_search", args: { query: item.query }, text: "" };
			case "collab_tool_call": return { name: String(item.tool ?? "collab"), args: { prompt: item.prompt }, text: "" };
		}
		return undefined;
	};
	return {
		// A stream that ends without a terminal turn record keeps its last reported error.
		flush: () => flush(undefined, turnEnded || !lastError ? undefined : String(lastError)),
		translate(record) {
			if (!record || typeof record !== "object") return [];
			if (record.type === "error") lastError = record.message;
			if (record.type === "turn.failed" || record.type === "turn.completed") turnEnded = true;
			if (record.type === "turn.failed") return flush(NO_USAGE, String(record.error?.message ?? lastError ?? "Codex turn failed"));
			if (record.type === "turn.completed") {
				const usage = record.usage ?? {};
				const cached = Number(usage.cached_input_tokens) || 0;
				// input_tokens includes the cached share and spans every model call: not a context size.
				return flush({ ...NO_USAGE, input: Math.max(0, (Number(usage.input_tokens) || 0) - cached), cacheRead: cached, output: Number(usage.output_tokens) || 0 });
			}
			const item = record.item;
			if (!item || typeof item.id !== "string" || !/^item\.(started|updated|completed)$/.test(record.type)) return [];
			const done = record.type === "item.completed";
			if (item.type === "error") lastError = item.message;
			if (item.type === "reasoning" && done && item.text) thinking.push({ type: "thinking", thinking: item.text });
			if (item.type === "agent_message" && done) {
				const out = flush();
				pending = [...thinking.splice(0), { type: "text", text: String(item.text ?? "") }];
				return out;
			}
			const call = tool(item);
			if (!call) return [];
			const out: PiEvent[] = [];
			if (!started.has(item.id)) {
				started.add(item.id);
				out.push(...flush(), ...message([...thinking.splice(0), { type: "toolCall", id: item.id, name: call.name, arguments: call.args }]), toolStart(item.id, call.name, call.args));
			}
			if (done) out.push(...toolEnd(item.id, call.name, call.text, item.status === "failed" || item.status === "declined" || Boolean(item.error) || (typeof item.exit_code === "number" && item.exit_code !== 0)));
			return out;
		},
	};
}
