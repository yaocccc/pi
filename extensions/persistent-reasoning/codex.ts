import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { key, type Item } from "./protocol.ts";

// The ChatGPT Codex backend rejects the hosted clock. Like the official Codex
// client, select Persistent as effort "disabled" and supply the instructions,
// deadline and UTC reminders on the client (openai/codex reasoning_effort.rs).
export type CodexPolicy = { instructions: string; budget: string; template: string; seconds: number };
export type CodexMark = { deadline: string; now: string; anchors?: string[] };
type Saved = AssistantMessage & { persistentReasoning?: { session: string; codex?: CodexMark } };

const DEADLINE = /\{\{\s*deadline\s*\}\}/g;
const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const developer = (content: string) => ({ role: "developer", content });

/** The trusted local catalog Codex itself maintains; undefined keeps native max. */
export function loadPolicy(home = process.env.CODEX_HOME || join(homedir(), ".codex")): CodexPolicy | undefined {
	try {
		const { models } = JSON.parse(readFileSync(join(home, "models_cache.json"), "utf8"));
		const model = models.find((m: Item) => m?.slug === "gpt-6.3-astra");
		const messages = model?.model_messages;
		const budget = messages?.persistent_turn_budget;
		if (!model?.supported_reasoning_levels?.some((level: Item) => level?.effort === "persistent") ||
			!text(messages?.persistent_instructions) || !text(budget?.instructions) || !text(budget?.deadline_template) ||
			!budget.deadline_template.match(DEADLINE) || budget.budget_seconds !== 86400) return;
		return { instructions: messages.persistent_instructions, budget: budget.instructions, template: budget.deadline_template, seconds: budget.budget_seconds };
	} catch {
		return;
	}
}

function guidance(policy: CodexPolicy, deadline: string) {
	return developer(`<persistent_mode>\n${policy.instructions}\n</persistent_mode>\n\n` +
		`<developer_instructions>${policy.budget}</developer_instructions>\n\n${policy.template.replace(DEADLINE, deadline)}`);
}
const reminder = (now: string) => developer(`<current_time_reminder>It is ${now}.</current_time_reminder>`);
const persistent = (item: Item) => item.type === "configuration_update" && item.reasoning?.effort === "max"
	? { ...item, reasoning: { ...item.reasoning, effort: "disabled" } } : item;

export function codexRequest(payload: Item, branch: SessionEntry[], session: string, policy: CodexPolicy, now: number) {
	const positions = new Map<string, number>();
	payload.input.forEach((item: Item, i: number) => {
		const id = key(item);
		if (id && !positions.has(id)) positions.set(id, i);
	});
	// Each earlier request's reminder (and its turn's guidance once) is replayed
	// right before that request's first surviving output item: exactly where it
	// was appended. This keeps the prefix stable for tool continuations and
	// Codex WebSocket deltas. Summarized requests simply drop out.
	const before = new Map<number, Item[]>();
	const guided = new Set<string>();
	let current: string | undefined;
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message: Saved = entry.message;
		const mark = message.persistentReasoning?.codex;
		if (!mark || message.persistentReasoning?.session !== session || message.provider !== "openai-codex" || message.model !== "gpt-6.3-astra") {
			current = undefined;
			continue;
		}
		// The deadline belongs to the turn: tool use, errors, compaction and
		// restarts keep it; only a final answer or an abort ends the turn.
		current = message.stopReason === "stop" || message.stopReason === "aborted" ? undefined : mark.deadline;
		const at = Math.min(...(mark.anchors ?? []).map(id => positions.get(id) ?? Infinity));
		if (at === Infinity) continue;
		const items = before.get(at) ?? [];
		if (!guided.has(mark.deadline)) items.push(guidance(policy, mark.deadline));
		guided.add(mark.deadline);
		items.push(reminder(mark.now));
		before.set(at, items);
	}
	const mark = { deadline: current ?? utc(now + policy.seconds * 1000), now: utc(now) };
	const input = payload.input.flatMap((item: Item, i: number) => [...(before.get(i) ?? []), persistent(item)]);
	const reasoning = { ...payload.reasoning, effort: "disabled" };
	// Pi sends the selected effort last; never let an older level win.
	const effective = input.findLast((item: Item) => item.type === "configuration_update" && item.reasoning?.effort)?.reasoning.effort ?? reasoning.effort;
	if (effective !== "disabled") input.push({ type: "configuration_update", reasoning: { effort: "disabled" } });
	if (!guided.has(mark.deadline)) input.push(guidance(policy, mark.deadline));
	input.push(reminder(mark.now));
	return { body: { ...payload, reasoning, input }, mark };
}
