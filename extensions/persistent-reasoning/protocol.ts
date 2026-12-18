import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

// Responses beta items are not yet in Pi's provider types.
export type Item = Record<string, any>;
export function isObject(value: unknown): value is Item {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

const timing = new Set(["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"]);
type SavedItem = Item | { thinkingBlock: number; id: string };
type SavedMessage = AssistantMessage & { persistentReasoning?: { session: string; items: SavedItem[] } };

// Reference Pi's signed thinking blocks rather than doubling the encrypted
// payload in session files. Other items include fields Pi does not serialize
// (e.g. the exact function arguments string, hosted tools and annotations).
export function capture(output: Item[], message: AssistantMessage): SavedItem[] {
	const signatures = new Map<string, number>();
	message.content.forEach((block, index) => {
		if (block.type === "thinking" && block.thinkingSignature) signatures.set(block.thinkingSignature, index);
	});
	return output.filter(isObject).map(item => {
		const thinkingBlock = item.type === "reasoning" ? signatures.get(JSON.stringify(item)) : undefined;
		return thinkingBlock === undefined ? item : { thinkingBlock, id: item.id };
	});
}

function expand(message: AssistantMessage, item: SavedItem): Item | undefined {
	if (!("thinkingBlock" in item)) return item;
	const block = message.content[item.thinkingBlock];
	if (block?.type !== "thinking" || !block.thinkingSignature) return;
	return JSON.parse(block.thinkingSignature);
}

// A function_call_output shares the tool's call_id but is never an anchor:
// its content must come from Pi (including SoL-Pi's packed observations).
export function key(item: Item) {
	if (item.type === "function_call" || item.type === "custom_tool_call") return `call:${item.call_id}`;
	return item.id;
}

function replay(input: Item[], branch: SessionEntry[], provider: string, session: string) {
	const positions = new Map<string, number>();
	input.forEach((item, i) => {
		const id = key(item);
		if (id) positions.set(id, i);
	});
	const replace = new Map<number, Item[]>();
	const missing: { before: number; items: Item[] }[] = [];
	let next = input.length;
	let unfinished = true;
	// getBranch includes summarized entries even after several rolling compactions.
	// Only carry missing state from the unfinished turn, never from a fork or
	// another model. Retained output is spliced at its original wire position.
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message: SavedMessage = entry.message;
		const saved = message.persistentReasoning;
		if (saved?.session !== session || message.provider !== provider || message.model !== "gpt-6.3-astra") {
			unfinished = false;
			continue;
		}
		if (message.stopReason === "stop" || message.stopReason === "aborted") unfinished = false;
		const indexes = saved.items.map(item => positions.get(key(item))).filter(i => i !== undefined);
		if (!unfinished && !indexes.length) continue;
		const output = saved.items.map(item => expand(message, item)).filter(isObject);
		if (indexes.length) {
			next = indexes[0];
			for (const index of indexes) replace.set(index, []);
			replace.set(next, output);
		} else {
			// Never resurrect summarized text, calls, or a failed stream's pending tools.
			const items = output.filter(item => timing.has(item.type) || item.type === "reasoning");
			missing.push({ before: next, items });
		}
	}
	const result: Item[] = [];
	for (let i = 0; i <= input.length; i++) {
		while (missing.at(-1)?.before === i) result.push(...missing.pop()!.items);
		if (i < input.length) result.push(...(replace.get(i) ?? [input[i]]));
	}
	return result;
}

export function persistentRequest(payload: Item, branch: SessionEntry[], provider: string, session: string) {
	const { effort: _, ...reasoning } = payload.reasoning ?? {};
	// Pi 1.10 can also encode the selected effort in the transcript. Do not
	// replace it with a persistent configuration_update: that renews the timer.
	const input = payload.input.flatMap((item: Item) => {
		if (item.type !== "configuration_update" || !item.reasoning?.effort) return [item];
		const { reasoning: { effort, ...rest }, ...update } = item;
		if (Object.keys(rest).length) return [{ ...update, reasoning: rest }];
		return Object.keys(update).length > 1 ? [update] : [];
	});
	return {
		...payload,
		store: false,
		include: [...new Set([...(payload.include ?? []), "reasoning.encrypted_content"])],
		reasoning: { ...reasoning, experimental: { ...reasoning.experimental, persistent: { deadline: "24h" } } },
		tools: [...(payload.tools ?? []).filter((tool: Item) => tool.type !== "clock"), { type: "clock" }],
		input: replay(input, branch, provider, session),
	};
}
