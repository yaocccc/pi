import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { codexRequest, loadPolicy, type CodexMark, type CodexPolicy } from "./codex.ts";
import { capture, isObject, key, persistentRequest, type Item } from "./protocol.ts";

function route({ model, thinkingLevel }: ExtensionContext) {
	if (thinkingLevel !== "max" || model?.id !== "gpt-6.3-astra" || !model.reasoning || typeof model.thinkingLevelMap?.max !== "string") return;
	if (model.provider === "openai" && model.api === "openai-responses") return "openai";
	if (model.provider === "openai-codex" && model.api === "openai-codex-responses" && model.baseUrl === "https://chatgpt.com/backend-api") return "codex";
}

function streamOutput() {
	// Sparse indexes must not size an array. Keep implicit appends exact even
	// after the largest safe wire index; only sort items actually received.
	const items = new Map<bigint, Item>();
	let next = 0n;
	return {
		add(index: unknown, item: Item) {
			if (index != null && (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)) return;
			const at = index == null ? next : BigInt(index);
			items.set(at, item);
			if (at >= next) next = at + 1n;
		},
		ordered: () => [...items].sort(([a], [b]) => Number(a - b)).map(([, item]) => item),
	};
}

export default function persistentReasoning(pi: ExtensionAPI) {
	// Read once per extension instance; /reload picks up a refreshed catalog.
	let policy: CodexPolicy | null | undefined;
	const enabled = (ctx: ExtensionContext) => {
		const target = route(ctx);
		if (target !== "codex") return target === "openai";
		if (policy === undefined) policy = loadPolicy() ?? null;
		return !!policy;
	};
	// Only the foreground agent runs context_with_system. Summaries (including
	// SoL-Pi's concurrent streamSimple calls) must never acquire a deadline.
	let foreground = false;
	let request: {
		session: string;
		provider: string;
		responseId?: string;
		stream: ReturnType<typeof streamOutput>;
		terminal?: Item[];
		codex?: CodexMark;
	} | undefined;
	function reset() {
		foreground = false;
		request = undefined;
	}
	pi.on("session_start", reset);
	pi.on("agent_end", reset);
	pi.on("context_with_system", (_event, ctx) => {
		reset();
		foreground = enabled(ctx);
	});
	// A cache refresh otherwise replays the agent's hooks, even mid-stream.
	pi.on("cache_warming_decision", (_event, ctx) => {
		if (enabled(ctx) || request) return { action: "stop" };
	});
	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (!foreground || !enabled(ctx) || !ctx.model || !isObject(payload) || payload.model !== ctx.model.id || !Array.isArray(payload.input)) return;
		foreground = false;
		const session = ctx.sessionManager.getSessionId();
		const { provider } = ctx.model;
		const branch = ctx.sessionManager.getBranch();
		const stream = streamOutput();
		if (provider === "openai-codex") {
			if (!policy) return;
			const { body, mark } = codexRequest(payload, branch, session, policy, Date.now());
			request = { session, provider, stream, codex: mark };
			return body;
		}
		const body = persistentRequest(payload, branch, provider, session);
		request = { session, provider, stream };
		return body;
	});
	pi.on("provider_stream_event", ({ provider, model, data }) => {
		if (!request || provider !== request.provider || model !== "gpt-6.3-astra" || !isObject(data)) return;
		if (data.type === "response.created") {
			// A new stream supersedes any partial output from a failed attempt.
			request.stream = streamOutput();
			request.terminal = undefined;
			request.responseId = data.response?.id;
		} else if (data.type === "response.output_item.done" && isObject(data.item)) {
			request.stream.add(data.output_index, data.item);
		} else if (["response.completed", "response.done", "response.incomplete"].includes(data.type)) {
			const response = data.response;
			if (response?.id) request.responseId = response.id;
			// The terminal event can supply encrypted_content omitted from item.done.
			if (Array.isArray(response?.output) && response.output.length) request.terminal = response.output;
		}
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant" || !request) return;
		const { session, provider, responseId, stream, terminal, codex } = request;
		reset();
		if (session !== ctx.sessionManager.getSessionId() || provider !== message.provider || message.model !== "gpt-6.3-astra" ||
			(responseId && message.responseId && responseId !== message.responseId)) return;
		// Pi persists the replacement atomically with the assistant message, even
		// on a dropped stream. No extra leaf, synthetic user turn or visible text.
		const output = terminal ? Object.values(terminal).filter(isObject) : stream.ordered();
		const persistentReasoning = codex
			? { session, codex: { ...codex, anchors: output.map(key).filter(Boolean) } }
			: { session, items: capture(output, message) };
		return { message: { ...message, persistentReasoning } };
	});
}
