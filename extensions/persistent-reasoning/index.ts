import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { capture, isObject, persistentRequest, type Item } from "./protocol.ts";

function enabled({ model, thinkingLevel }: ExtensionContext) {
	return thinkingLevel === "max" && model?.id === "gpt-6.3-astra" && model.reasoning &&
		typeof model.thinkingLevelMap?.max === "string" && (
			(model.provider === "openai" && model.api === "openai-responses") ||
			(model.provider === "openai-codex" && model.api === "openai-codex-responses")
		);
}

export default function persistentReasoning(pi: ExtensionAPI) {
	// Only the foreground agent runs context_with_system. Summaries (including
	// SoL-Pi's concurrent streamSimple calls) must never acquire a deadline.
	let foreground = false;
	let request: { session: string; provider: string; responseId?: string; output: Item[] } | undefined;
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
		if (!foreground || !ctx.model || !isObject(payload) || payload.model !== ctx.model.id || !Array.isArray(payload.input)) return;
		foreground = false;
		const session = ctx.sessionManager.getSessionId();
		const { provider } = ctx.model;
		const body = persistentRequest(payload, ctx.sessionManager.getBranch(), provider, session);
		request = { session, provider, output: [] };
		return body;
	});
	pi.on("provider_stream_event", ({ provider, model, data }) => {
		if (!request || provider !== request.provider || model !== "gpt-6.3-astra" || !isObject(data)) return;
		if (data.type === "response.created") {
			// Codex can retry a stale WebSocket continuation over a new connection.
			request.output = [];
			request.responseId = data.response?.id;
		} else if (data.type === "response.output_item.done" && isObject(data.item)) {
			request.output[data.output_index ?? request.output.length] = data.item;
		} else if (["response.completed", "response.done", "response.incomplete"].includes(data.type)) {
			const response = data.response;
			if (response?.id) request.responseId = response.id;
			// The terminal event can supply encrypted_content omitted from item.done.
			if (Array.isArray(response?.output) && response.output.length) request.output = response.output;
		}
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant" || !request) return;
		const { session, provider, responseId, output } = request;
		reset();
		if (session !== ctx.sessionManager.getSessionId() || provider !== message.provider || message.model !== "gpt-6.3-astra" ||
			(responseId && message.responseId && responseId !== message.responseId)) return;
		// Pi persists the replacement atomically with the assistant message, even
		// on a dropped stream. No extra leaf, synthetic user turn or visible text.
		const persistentReasoning = { session, items: capture(output, message) };
		return { message: { ...message, persistentReasoning } };
	});
}
