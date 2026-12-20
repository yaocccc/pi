import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelAliases, PresetConfig, RoutingConfig, Thinking, WorkerMode, WorkerUiDetails } from "./types.ts";

export const WORKER_CAPABILITY = "worker:v1";

// Pure settings and wire contracts; no persistence, model registry, or UI implementation.
export const PRESETS = ["normal", "deep"] as const;
export const MODES = ["planner", "executor", "reviewer"] as const;
export const SESSION_MODES = ["new", "fork"] as const;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const SETTING_LIMITS = {
	maxConcurrentWorkers: [1, 16],
	defaultTimeoutMs: [1_000, 3_600_000],
	maxOutputBytes: [8_192, 1_048_576],
} as const;

export interface SettingsErrorData {
	code: "invalid-config" | "invalid-number" | "model-unavailable" | "thinking-unsupported" | "save-failed";
	field?: string;
	model?: string;
	thinking?: string;
	message?: string;
}

export class SettingsError extends Error {
	constructor(readonly data: SettingsErrorData) { super(JSON.stringify(data)); }
}
const fail = (data: SettingsErrorData): never => { throw new SettingsError(data); };
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

/** Routes name a pi registry model as provider/id. */
export const validRouteModel = (route: { model?: unknown }): boolean =>
	typeof route.model === "string" && /^[^/\s]+\/\S+$/.test(route.model);

const validRoute = (item: unknown): item is PresetConfig =>
	object(item) && Object.keys(item).every((key) => ["model", "thinking", "ref"].includes(key))
	&& (!("ref" in item) || typeof item.ref === "string")
	&& validRouteModel(item) && THINKING_LEVELS.includes(item.thinking as Thinking);

/** Only a known final suffix is Thinking. Other colons belong to the model ID. */
function splitRoute(text: string): { model: string; thinking?: Thinking } {
	const colon = text.lastIndexOf(":");
	const suffix = text.slice(colon + 1) as Thinking;
	return colon >= 0 && THINKING_LEVELS.includes(suffix)
		? { model: text.slice(0, colon), thinking: suffix } : { model: text };
}

function aliasTarget(value: ModelAliases[string]) {
	return typeof value === "string" ? splitRoute(value) : value;
}

function readAliases(value: unknown) {
	if (value === undefined) return;
	if (!object(value)) return fail({ code: "invalid-config", field: "aliases" });
	const aliases = new Map<string, PresetConfig>();
	for (const [key, entry] of Object.entries(value)) {
		const target = typeof entry === "string" ? splitRoute(entry) : entry;
		if (!/^[a-zA-Z0-9_-]+$/.test(key) || !validRoute(target) || "ref" in target) {
			return fail({ code: "invalid-config", field: `aliases.${key}`, message: "别名必须同时指定模型和 Thinking，例如 provider/model:medium" });
		}
		aliases.set(key, target);
	}
	return aliases;
}

function expandRoute(value: unknown, aliases: ReturnType<typeof readAliases>, field: string): unknown {
	// A ref on an expanded UI route preserves the selected alias even if two aliases have the same target.
	const ref = object(value) ? value.ref : value;
	if (typeof ref !== "string") {
		if (object(value) && "ref" in value) fail({ code: "invalid-config", field });
		return value;
	}
	const alias = aliases?.get(ref);
	if (alias && typeof value === "string") return { ...alias, ref };
	const route = alias ?? splitRoute(ref);
	if (!validRouteModel(route)) {
		if (aliases?.has(route.model)) {
			return fail({ code: "invalid-config", field, message: `别名不能附加 Thinking：${ref}。请为不同强度分别定义别名。` });
		}
		return fail({ code: "invalid-config", field, message: `未知别名或无效模型：${ref}` });
	}
	if (!route.thinking) return fail({ code: "invalid-config", field, message: `缺少 Thinking：${ref}` });
	if (object(value)) {
		if (!alias || !validRoute(value) || value.model !== route.model || value.thinking !== route.thinking) {
			fail({ code: "invalid-config", field, message: "别名与展开的路由不一致" });
		}
		return value;
	}
	return route;
}

/** Expand compact file routes into the existing model/thinking settings contract. */
export function expandSettings(input: unknown): Record<string, unknown> {
	if (!object(input)) return fail({ code: "invalid-config" });
	const value = structuredClone(input);
	const aliases = readAliases(value.aliases);
	const nested = value.preset;
	if (nested !== undefined) {
		if (!object(nested)) return fail({ code: "invalid-config", field: "preset" });
		for (const [key, route] of Object.entries(nested)) {
			if (!PRESETS.includes(key as typeof PRESETS[number]) || Object.hasOwn(value, key)) {
				fail({ code: "invalid-config", field: `preset.${key}`, message: "未知或重复的预设" });
			}
			value[key] = route;
		}
		delete value.preset;
	}
	for (const key of PRESETS) {
		if (Object.hasOwn(value, key)) value[key] = expandRoute(value[key], aliases, nested && Object.hasOwn(nested, key) ? `preset.${key}` : key);
	}
	if (object(value.overrides)) {
		for (const [mode, entry] of Object.entries(value.overrides)) {
			if (!object(entry)) continue;
			for (const key of PRESETS) {
				if (Object.hasOwn(entry, key)) entry[key] = expandRoute(entry[key], aliases, `overrides.${mode}.${key}`);
			}
		}
	}
	return value;
}

// Fill gaps in this order: explicit current fields win, then advisor, then scout.
export const LEGACY_MODES = { advisor: "planner", scout: "planner", review: "reviewer" } as const;

/** Merge only after validating each source role, including fields that will be shadowed. */
export function migrateLegacySettings(value: Record<string, unknown>): boolean {
	let changed = Object.hasOwn(value, "maxDepth");
	delete value.maxDepth;
	const overrides = value.overrides;
	if (!object(overrides)) return changed;
	for (const [oldMode, mode] of Object.entries(LEGACY_MODES)) {
		const legacy = overrides[oldMode];
		if (!object(legacy)) continue;
		const current = Object.hasOwn(overrides, mode) ? overrides[mode] : {};
		if (!object(current)) continue;
		overrides[mode] = { ...legacy, ...current };
		delete overrides[oldMode];
		changed = true;
	}
	return changed;
}

/** Settings field path of the first malformed mode override, if any. */
export function invalidOverride(overrides: unknown): string | undefined {
	if (overrides === undefined) return undefined;
	if (!object(overrides)) return "overrides";
	for (const [mode, routes] of Object.entries(overrides)) {
		if (!object(routes) || (!(MODES as readonly string[]).includes(mode) && !Object.hasOwn(LEGACY_MODES, mode))) return `overrides.${mode}`;
		for (const [preset, route] of Object.entries(routes)) {
			if ((preset === "enabled" || preset === "allowBackground") && typeof route === "boolean") continue;
			if (!(PRESETS as readonly string[]).includes(preset) || !validRoute(route)) return `overrides.${mode}.${preset}`;
		}
	}
	return undefined;
}

export function modeEnabled(config: RoutingConfig, mode: WorkerMode): boolean {
	return config.overrides?.[mode]?.enabled !== false;
}

export function backgroundAllowed(config: Pick<RoutingConfig, "overrides">, mode: WorkerMode): boolean {
	return config.overrides?.[mode]?.allowBackground ?? (mode !== "executor");
}

/** Presets first, then mode overrides with their settings field paths. */
export function routeEntries(config: RoutingConfig, { enabledOnly = false } = {}): Array<[field: string, route: PresetConfig]> {
	const entries: Array<[string, PresetConfig]> = PRESETS.map((preset) => [preset, config[preset]]);
	for (const mode of MODES) {
		if (enabledOnly && !modeEnabled(config, mode)) continue;
		for (const preset of PRESETS) {
			const route = config.overrides?.[mode]?.[preset];
			if (route) entries.push([`overrides.${mode}.${preset}`, route]);
		}
	}
	return entries;
}

/** Unlike legacy config loading, interactive saves reject rather than clamp/coerce input. */
export function parseSettings(input: unknown): RoutingConfig {
	return parseSettingsValue(input, true) as RoutingConfig;
}

/** Expand a retry draft without discarding invalid numeric edits. Not for saving. */
export function parseSettingsDraft(input: unknown): Record<string, unknown> {
	return parseSettingsValue(input, false);
}

function parseSettingsValue(input: unknown, validateNumbers: boolean): Record<string, unknown> {
	const value: Record<string, unknown> = { version: 2, ...expandSettings(input) };
	const override = invalidOverride(value.overrides);
	if (override) fail({ code: "invalid-config", field: override });
	migrateLegacySettings(value);
	const fields = ["version", ...PRESETS, ...Object.keys(SETTING_LIMITS)];
	if (fields.some((field) => !Object.hasOwn(value, field)) || Object.keys(value).some((key) => key !== "overrides" && key !== "aliases" && !fields.includes(key)) || value.version !== 2) {
		return fail({ code: "invalid-config" });
	}
	if (validateNumbers) {
		for (const [field, [min, max]] of Object.entries(SETTING_LIMITS)) {
			const number = value[field];
			if (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max) fail({ code: "invalid-number", field });
		}
	}
	for (const preset of PRESETS) {
		if (!validRoute(value[preset])) fail({ code: "invalid-config", field: preset });
	}
	return value;
}

export interface TranscriptReadRequest {
	descriptor: { version: 1; id: string };
	/** Opaque, backend-owned continuation token. No paths or byte offsets. */
	cursor?: string;
}
export interface TranscriptReadResult {
	cursor: string;
	reset: boolean;
	records: Record<string, unknown>[];
	more: boolean;
	partial: boolean;
}
export type WorkerStateChange = Readonly<{ type: "changed" | "history" | "closed" } | { type: "batch"; batchId: string }>;

/** A session-bound, read-only view. Retain this view, not the current session,
 * when subscribing: late updates must never attach to another session. */
export interface WorkerSessionView {
	readonly awaitingHistory: boolean;
	readonly closed: boolean;
	lookup(batchId: string): WorkerUiDetails | undefined;
	history(batchId: string): WorkerUiDetails | undefined;
	subscribe(listener: (change: WorkerStateChange) => void): () => void;
}

/** Frontend-independent state and settings operations. No UI must be loaded. */
export interface WorkerCapability {
	getSession(): WorkerSessionView;
	/** Returns true if active background work was stopped. */
	stopBackground(): Promise<boolean>;
	/** Validates opaque descriptors/cursors and reads bounded recording data. */
	readTranscript(request: unknown): TranscriptReadResult;
	getSettings(): RoutingConfig;
	/** Available models and their authoritative supported Thinking choices. */
	getModels(ctx: ExtensionContext): Array<{ id: string; thinking: Thinking[] }>;
	/** Validates and persists; publishes worker.settings-saved only after a changed save succeeds. */
	saveSettings(ctx: ExtensionContext, value: unknown): RoutingConfig;
}

/** Keep a fixed alias, or switch to a unique alias for another level of the same model. */
export function syncRouteRef(route: PresetConfig, aliases: ModelAliases = {}): void {
	if (route.ref === undefined) return;
	const target = Object.hasOwn(aliases, route.ref) ? aliasTarget(aliases[route.ref]) : undefined;
	if (target?.model !== route.model) { delete route.ref; return; }
	if (target.thinking === route.thinking) return;
	const matches = Object.keys(aliases).filter((name) => {
		const candidate = aliasTarget(aliases[name]);
		return candidate.model === route.model && candidate.thinking === route.thinking;
	});
	if (matches.length === 1) route.ref = matches[0];
	else delete route.ref;
}

/** A frontend that round-trips only expanded routes must not drop aliases or unchanged refs. */
export function restoreAliasRefs(next: Record<string, unknown>, previous: RoutingConfig): void {
	const restore = (route: unknown, old: PresetConfig | undefined) => {
		if (!object(route) || !old?.ref || Object.hasOwn(route, "ref") || route.model !== old.model || !validRoute(route)) return;
		route.ref = old.ref;
		if (route.thinking !== old.thinking) syncRouteRef(route, previous.aliases);
	};
	for (const preset of PRESETS) restore(next[preset], previous[preset]);
	if (!object(next.overrides)) return;
	for (const [mode, entry] of Object.entries(next.overrides)) {
		if (!object(entry)) continue;
		const currentMode = Object.hasOwn(LEGACY_MODES, mode) ? LEGACY_MODES[mode as keyof typeof LEGACY_MODES] : mode as WorkerMode;
		for (const preset of PRESETS) restore(entry[preset], previous.overrides?.[currentMode]?.[preset]);
	}
}
