/** Frontend-neutral result safety, bounded activity data and usage accounting. */
import type { WorkerUiActivity, WorkerUiDetails, WorkerUsage } from "./types";

export const UI_ACTIVITY_LIMIT = 20;
export const UI_DETAIL_CAP = 160;
export const UI_SENSITIVE_KEY = /password|passwd|secret|api[-_]?key|private[-_]?key|wallet[-_]?key|mnemonic|authorization|cookie|credential|auth|token/i;

function isSensitiveUiField(key: string, value: unknown): boolean {
	// Only explicit numeric counters are exempt; similarly named strings may be credentials.
	if ((key === "contextTokens" || key === "tokenCount") && typeof value === "number" && Number.isFinite(value) && value >= 0) return false;
	return UI_SENSITIVE_KEY.test(key);
}

// A label ends at the first dash; check its keyword once, independently of the footer.
const PEM_LABEL = String.raw`(?=[^-\r\n]*?(?:PRIVATE KEY|SECRET))[^-\r\n]*-----`;
// Any sensitive footer closes the block. If none remains, no later header can close either.
const PEM_BLOCK = new RegExp(String.raw`-----BEGIN ${PEM_LABEL}(?:[\s\S]*?(-----END ${PEM_LABEL})|[\s\S]*)`, "gi");

export function sanitizeUiText(value: string): string {
	const stripped = value
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ")
		.replace(PEM_BLOCK, (block, footer) => footer ? "[PEM 已隐藏]" : block)
		.replace(/\b((?:authorization|cookie|x-auth)\s*:\s*)[^'"\r\n]+/gi, "$1[已隐藏]")
		// A dash starts a new word, unlike "_". Consume the whole key chain even without a value.
		.replace(/\b((?:[a-z0-9]+_)*(?:token|secret|password|passwd|api[-_]?key|private[-_]?key|mnemonic|credential|auth|authorization|cookie)(?![a-z0-9])(?:[_-][a-z0-9]+)*)(?:(\s*[:=]\s*)[^\s,;&]+)?/gi,
			(match, key, separator) => separator ? `${key}${separator}[已隐藏]` : match)
		.replace(/\b(?:[a-f0-9]{64,}|[A-Za-z0-9+/_=-]{64,})\b/g, "[高熵内容已隐藏]");
	const words = stripped.trim().split(/\s+/, 25);
	if ([12, 15, 18, 21, 24].includes(words.length) && words.every((word) => /^[a-z]{3,10}$/.test(word))) return "[疑似助记词已隐藏]";
	return stripped;
}

function sanitizeStructuredRecord(value: object, depth = 0): Record<string, unknown> {
	return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, sanitizeStructuredValue(nested, key, depth)]));
}

/** Typed protocol metadata is copied, while arbitrary/display content is sanitized. */
export function sanitizeUiDetails(details: WorkerUiDetails): WorkerUiDetails {
	// Reuse repeated labels and phases only inside this snapshot. Objects
	// must still be detached independently, even when the input is shared.
	const seen = new Map<string, string>();
	const clean = (value: string) => {
		const known = seen.get(value);
		if (known !== undefined) return known;
		const safe = truncateUtf8Text(sanitizeUiText(value), 16 * 1024);
		if (typeof value === "string") seen.set(value, safe);
		return safe;
	};
	return {
		...details,
		controlErrors: details.controlErrors?.map((error) => ({ ...error, message: clean(error.message) })),
		payload: details.payload ? sanitizeStructuredRecord(details.payload) : undefined,
		tasks: details.tasks.map((task) => ({
			...task,
			title: task.title === undefined ? undefined : clean(task.title),
			objective: clean(task.objective), phase: clean(task.phase),
			modelId: task.modelId === undefined ? undefined : clean(task.modelId),
			usage: { ...task.usage },
			transcript: task.transcript ? { ...task.transcript } : undefined,
			result: task.result ? sanitizeStructuredRecord(task.result) : undefined,
			activities: task.activities.map((activity) => ({ ...activity, label: clean(activity.label), detail: activity.detail === undefined ? undefined : clean(activity.detail) })),
		})),
	};
}

export function sanitizeStructuredValue(value: unknown, key = "", depth = 0): unknown {
	if (isSensitiveUiField(key, value)) return "[已隐藏]";
	if (typeof value === "string") return truncateUtf8Text(sanitizeUiText(value), 16 * 1024);
	if (value === null || typeof value !== "object") return value;
	if (depth >= 12) return "[内容层级过深]";
	if (Array.isArray(value)) return value.map((item) => sanitizeStructuredValue(item, "", depth + 1));
	return sanitizeStructuredRecord(value, depth + 1);
}

const RESULT_COMPACT_PROFILES = {
	standard: {
		stringBytes: 768, nestedItems: 10, objectKeys: 10,
		fields: Object.entries({ summary: 4, changed_files: 50, validation: 8, acceptance: 8, findings: 10, risks: 6, out_of_scope: 4, recommended_next_action: 8 }),
	},
	minimal: {
		stringBytes: 256, nestedItems: 5, objectKeys: 8,
		fields: Object.entries({ summary: 2, changed_files: 20, validation: 3, acceptance: 3, findings: 4, risks: 3, out_of_scope: 2, recommended_next_action: 2 }),
	},
};
type ResultCompactProfile = (typeof RESULT_COMPACT_PROFILES)[keyof typeof RESULT_COMPACT_PROFILES];

type Omissions = Record<string, number>;

function recordOmission(omitted: Omissions, field: string, count: number): void {
	if (count > 0) omitted[field] = (omitted[field] ?? 0) + count;
}

function compactResultValue(value: unknown, profile: ResultCompactProfile, omitted: Omissions, field: string, depth = 0): unknown {
	if (typeof value === "string") {
		const bytes = Buffer.byteLength(value);
		if (bytes <= profile.stringBytes) return value;
		const compact = `${truncateUtf8Text(value, profile.stringBytes - 3)}…`;
		recordOmission(omitted, `${field}.bytes`, bytes - Buffer.byteLength(compact));
		return compact;
	}
	if (value === null || typeof value !== "object") return value;
	if (depth >= 5) { recordOmission(omitted, field, 1); return "[内容已压缩]"; }
	if (Array.isArray(value)) {
		recordOmission(omitted, field, value.length - profile.nestedItems);
		return value.slice(0, profile.nestedItems).map((item) => compactResultValue(item, profile, omitted, field, depth + 1));
	}
	const entries = Object.entries(value as Record<string, unknown>);
	recordOmission(omitted, `${field}.keys`, entries.length - profile.objectKeys);
	return Object.fromEntries(entries.slice(0, profile.objectKeys).map(([key, nested]) => [key, compactResultValue(nested, profile, omitted, field, depth + 1)]));
}

// Only explicit protocol values influence priority; never infer severity from prose.
function resultPriority(value: any): number {
	if (!value || typeof value !== "object") return 0;
	if (["failed", "failure", "error", "blocked"].includes(String(value.result ?? value.status).toLowerCase())) return 3;
	const severity = String(value.severity ?? value.priority).toLowerCase();
	return ["critical", "blocker", "p0"].includes(severity) ? 3 : ["high", "p1"].includes(severity) ? 2 : ["medium", "p2"].includes(severity) ? 1 : 0;
}

function compactExecution(value: unknown, profile: ResultCompactProfile, omitted: Omissions): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const execution = value as Record<string, any>;
	const usage = execution.usage && typeof execution.usage === "object" ? execution.usage as Record<string, any> : undefined;
	// These fixed protocol fields are not subject to the arbitrary-object key cap.
	const selected: Record<string, unknown> = {
		...(execution.session_mode === undefined ? {} : { session_mode: execution.session_mode }),
		resolved_preset: execution.resolved_preset,
		actual_model_id: execution.actual_model_id ?? execution.resolved_model_id,
		actual_thinking: execution.actual_thinking ?? execution.resolved_thinking,
		attempt: execution.attempt,
		usage: usage ? {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
			turns: usage.turns,
		} : undefined,
		exit_code: execution.exit_code,
		timed_out: execution.timed_out,
		cancelled: execution.cancelled,
		termination: execution.termination,
		termination_source: execution.termination_source,
		warnings: execution.warnings,
	};
	for (const key of Object.keys(selected)) {
		selected[key] = compactResultValue(selected[key], profile, omitted, `execution.${key}`, 1);
	}
	return selected;
}

export function compactWorkerResult(result: Record<string, any>, level: "standard" | "minimal" = "standard"): Record<string, any> {
	const profile = RESULT_COMPACT_PROFILES[level];
	const omitted: Omissions = Object.fromEntries(Object.entries(result.omitted ?? {}).filter(([, count]) => typeof count === "number" && Number.isFinite(count) && count > 0)) as Omissions;
	const compact: Record<string, any> = {
		status: result.status,
		execution: compactExecution(result.execution, profile, omitted),
		failure: compactResultValue(result.failure, profile, omitted, "failure"),
	};
	for (const [key, limit] of profile.fields) {
		const items = Array.isArray(result[key]) ? result[key] : [];
		recordOmission(omitted, key, items.length - limit);
		const prioritized = items.length > limit && ["findings", "validation", "acceptance"].includes(key)
			? [...items].sort((a, b) => resultPriority(b) - resultPriority(a)) : items;
		compact[key] = prioritized.slice(0, limit).map((item: unknown) => compactResultValue(item, profile, omitted, key));
	}
	const hasOmissions = Object.keys(omitted).length > 0;
	if (result.truncated || hasOmissions) compact.truncated = true;
	if (hasOmissions) compact.omitted = omitted;
	return compact;
}

/**
 * Model-facing copy of one task result. UI details keep the full compact result:
 * completed runs show only warnings, read-only runs list files only as evidence of
 * an unexpected change, and empty lists are dropped.
 */
export function modelVisibleResult(result: Record<string, any>, mode?: string): Record<string, any> {
	const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
	const showFiles = mode === "executor" || list(result.changed_files).length > 0;
	const visible: Record<string, any> = {};
	for (const [key, value] of Object.entries(result)) {
		if (key === "status") visible[key] = value;
		else if (value === undefined) continue;
		else if (key === "execution") {
			if (result.status !== "completed") visible[key] = value;
			else if (list(value?.warnings).length) visible[key] = { warnings: value.warnings };
		} else if (key === "changed_files") { if (showFiles) visible[key] = value; }
		else if (!(Array.isArray(value) && !value.length)) visible[key] = value;
	}
	return visible;
}

export function serializePayload(payload: Record<string, any>, maxBytes: number, visible: (result: Record<string, any>, index: number) => Record<string, any> = (result) => result): { payload: Record<string, any>; text: string } {
	function encode(candidate: Record<string, unknown>) {
		const text = JSON.stringify(candidate);
		// One UTF-16 unit costs 1–3 UTF-8 bytes. Measure only ambiguous sizes.
		if (typeof maxBytes === "number" && typeof text === "string") {
			if (text.length > maxBytes) return;
			if (text.length * 3 <= maxBytes) return { payload: candidate, text };
		}
		if (Buffer.byteLength(text) <= maxBytes) return { payload: candidate, text };
	}
	const results = Array.isArray(payload.results) ? payload.results.map((item: Record<string, any>, index: number) => visible(item, index)) : undefined;
	const full = encode(results && results.some((item: Record<string, any>) => item.truncated)
		? { ...payload, results, truncated: true } : results ? { ...payload, results } : payload);
	if (full) return full;
	const minimal = encode(Array.isArray(payload.results)
		? { status: payload.status, truncated: true, results: payload.results.map((item: Record<string, any>, index: number) => visible(compactWorkerResult(item, "minimal"), index)) }
		: { ...compactWorkerResult(payload, "minimal"), truncated: true });
	if (minimal) return minimal;
	const statusOnly = encode(Array.isArray(payload.results)
		? { status: payload.status, truncated: true, results: payload.results.map((item: Record<string, unknown>, index: number) => ({ index, status: item.status, truncated: true, omitted: "detail fields (see Worker transcript)" })) }
		: { status: payload.status, truncated: true, summary: ["Worker 结果超过输出上限，详细字段已省略"] });
	if (statusOnly) return statusOnly;
	let bounded: Record<string, unknown> = { status: payload.status, truncated: true, summary: ["Worker 结果超过输出上限；请查看 Worker transcript"] };
	let text = JSON.stringify(bounded);
	if (Buffer.byteLength(text, "utf8") > maxBytes) {
		bounded = { truncated: true };
		text = JSON.stringify(bounded);
		if (Buffer.byteLength(text, "utf8") > maxBytes) throw new RangeError("Worker output budget cannot fit a truncation marker");
	}
	return { payload: bounded, text };
}

export function truncateUtf8Text(value: string, maxBytes: number): string {
	if (value.length * 3 <= maxBytes) return value;
	// UTF-8 uses at least one byte per UTF-16 unit. Look ahead one unit to
	// distinguish a fitting string from a truncated prefix, even at a surrogate pair.
	const bytes = Buffer.from(maxBytes >= 0 ? value.slice(0, maxBytes + 1) : value);
	if (bytes.length <= maxBytes) return value;
	let end = maxBytes;
	while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
	return bytes.subarray(0, end).toString("utf8");
}

export function uiSnippet(value: string, maxLength: number): string {
	const compact = sanitizeUiText(value).replace(/\s+/g, " ").trim();
	return compact.length > maxLength ? `${compact.slice(0, Math.max(0, maxLength - 1))}…` : compact;
}

export function compactUiValue(value: unknown, maxLength = UI_DETAIL_CAP): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return uiSnippet(value, maxLength) || undefined;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	try {
		return uiSnippet(JSON.stringify(value, (key, nested) => isSensitiveUiField(key, nested) ? "[已隐藏]" : nested), maxLength) || undefined;
	} catch {
		return "[无法显示]";
	}
}

export function summarizeToolArgs(args: unknown): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return compactUiValue(args, 120);
	const record = args as Record<string, unknown>;
	const preferred = ["command", "path", "pattern", "query", "url", "task", "offset", "limit"];
	const keys = [...preferred.filter((key) => key in record), ...Object.keys(record).filter((key) => !preferred.includes(key) && !["content", "oldText", "newText", "edits"].includes(key))].slice(0, 3);
	const text = keys.map((key) => `${key}=${isSensitiveUiField(key, record[key]) ? "[已隐藏]" : compactUiValue(record[key], 80) ?? ""}`).join(" · ");
	return text ? uiSnippet(text, 140) : undefined;
}

export function summarizeToolResult(value: unknown): string | undefined {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const content = (value as Record<string, unknown>).content;
		if (Array.isArray(content)) {
			const text = content.map((part) => part && typeof part === "object" && (part as Record<string, unknown>).type === "text" ? String((part as Record<string, unknown>).text ?? "") : "").filter(Boolean).join(" ");
			if (text) return uiSnippet(text, UI_DETAIL_CAP);
		}
	}
	return compactUiValue(value, UI_DETAIL_CAP);
}

export function appendUiActivity(activities: WorkerUiActivity[], activity: WorkerUiActivity): void {
	const existing = activities.findIndex((item) => item.id === activity.id);
	if (existing >= 0) activities[existing] = activity;
	else activities.push(activity);
	if (activities.length > UI_ACTIVITY_LIMIT) activities.splice(0, activities.length - UI_ACTIVITY_LIMIT);
}

/** JSON mode sends deltas without message snapshots; keep raw whitespace until display. */
export function createThinkingActivityRecorder(activities: WorkerUiActivity[], emit: () => void) {
	let messageIndex = 0;
	let latest = "";
	let detail = "";
	const snapshot = (message: any): string | undefined => {
		if (!Array.isArray(message?.content)) return undefined;
		const parts = message.content.filter((part: any) => part?.type === "thinking" && typeof part.thinking === "string");
		return parts.length ? parts.map((part: any) => part.thinking).join("\n") : undefined;
	};
	const record = (raw: string) => {
		// Text and tool deltas often repeat the same thinking snapshot. An
		// unchanged snippet can still need reinsertion after activity eviction.
		if (raw !== latest) {
			latest = raw;
			detail = uiSnippet(raw, UI_DETAIL_CAP);
		}
		if (!detail) return;
		const id = `thinking:${messageIndex}`;
		if (activities.some((item) => item.id === id && item.detail === detail)) return;
		appendUiActivity(activities, { id, type: "thinking", status: "running", label: "思考", detail, at: Date.now() });
		emit();
	};
	return (event: { type: string; message?: any; assistantMessageEvent?: { type: string; delta?: string } }) => {
		if (event.type === "message_start" && event.message?.role === "assistant") {
			messageIndex++;
			latest = detail = "";
			return;
		}
		if ((event.type !== "message_update" && event.type !== "message_end") || (event.message?.role && event.message.role !== "assistant")) return;
		const part = event.assistantMessageEvent;
		const current = snapshot(event.message) ?? (part?.type === "thinking_delta" ? latest + (part.delta ?? "") : latest);
		record(current.slice(0, 16 * 1024));
		if (event.type === "message_end") {
			const activity = activities.find((item) => item.id === `thinking:${messageIndex}`);
			if (activity) activity.status = "completed";
			latest = detail = "";
		}
	};
}

export function emptyWorkerUsage(): WorkerUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextTokens: 0, turns: 0 };
}

export function addWorkerUsage(left: WorkerUsage, right: WorkerUsage): WorkerUsage {
	return {
		input: left.input + right.input,
		output: left.output + right.output,
		cacheRead: left.cacheRead + right.cacheRead,
		cacheWrite: left.cacheWrite + right.cacheWrite,
		contextTokens: Math.max(left.contextTokens, right.contextTokens),
		turns: left.turns + right.turns,
	};
}

export function messageUsage(message: any, turns = 0): WorkerUsage {
	const usage = message?.usage ?? {};
	return {
		input: Number(usage.input) || 0,
		output: Number(usage.output) || 0,
		cacheRead: Number(usage.cacheRead) || 0,
		cacheWrite: Number(usage.cacheWrite) || 0,
		contextTokens: Number(usage.totalTokens) || 0,
		turns,
	};
}

export function estimateMessageTokens(message: any): number {
	if (!Array.isArray(message?.content)) return 0;
	let chars = 0;
	for (const part of message.content) {
		if (part?.type === "text" && typeof part.text === "string") chars += part.text.length;
		else if (part?.type === "thinking" && typeof part.thinking === "string") chars += part.thinking.length;
		else if (part?.type === "toolCall") chars += (typeof part.name === "string" ? part.name.length : 0) + JSON.stringify(part.arguments ?? {}).length;
	}
	return Math.ceil(chars / 4);
}
