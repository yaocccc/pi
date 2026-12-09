import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PresetConfig, RoutingConfig, Thinking, WorkerBackend, WorkerUiDetails } from "./types.ts";

export const WORKER_CAPABILITY = "worker:v1";

// Pure settings and wire contracts; no persistence, model registry, or UI implementation.
export const PRESETS = ["normal", "deep"] as const;
export const MODES = ["scout", "executor", "review", "advisor"] as const;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const BACKENDS = ["pi", "codex", "claude"] as const;
/** Effort values each external CLI accepts. Their models are not in pi's registry,
 * so a model-specific gap surfaces as that CLI's own error at run time. */
export const BACKEND_THINKING: Record<Exclude<WorkerBackend, "pi">, readonly Thinking[]> = {
	codex: ["minimal", "low", "medium", "high", "xhigh"],
	claude: ["low", "medium", "high", "xhigh", "max"],
};
/** Thinking choices of an external route; undefined for pi, whose registry is authoritative. */
export const backendThinking = (route: Pick<PresetConfig, "backend">): readonly Thinking[] | undefined =>
	route.backend && route.backend !== "pi" ? BACKEND_THINKING[route.backend] : undefined;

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

/** pi routes name a registry model as provider/id. External model names are passed to
 * the CLI as one argument: no whitespace, and never something it could read as a flag. */
export const validRouteModel = (route: { model?: unknown; backend?: unknown }): boolean =>
	typeof route.model === "string" && (route.backend === undefined || route.backend === "pi" ? /^[^/]+\/.+/ : /^[^\s-]\S*$/).test(route.model);

const validRoute = (item: unknown): boolean =>
	object(item) && Object.keys(item).every((key) => ["model", "thinking", "backend"].includes(key))
	&& (item.backend === undefined || BACKENDS.includes(item.backend as WorkerBackend))
	&& validRouteModel(item) && THINKING_LEVELS.includes(item.thinking as Thinking);

/** Settings field path of the first malformed mode override, if any. */
export function invalidOverride(overrides: unknown): string | undefined {
	if (overrides === undefined) return undefined;
	if (!object(overrides)) return "overrides";
	for (const [mode, routes] of Object.entries(overrides)) {
		if (!(MODES as readonly string[]).includes(mode) || !object(routes)) return `overrides.${mode}`;
		for (const [preset, route] of Object.entries(routes)) {
			if (!(PRESETS as readonly string[]).includes(preset) || !validRoute(route)) return `overrides.${mode}.${preset}`;
		}
	}
	return undefined;
}

/** Every configured route with its settings field path: presets first, then mode overrides. */
export function routeEntries(config: RoutingConfig): Array<[field: string, route: PresetConfig]> {
	const entries: Array<[string, PresetConfig]> = PRESETS.map((preset) => [preset, config[preset]]);
	for (const mode of MODES) {
		for (const preset of PRESETS) {
			const route = config.overrides?.[mode]?.[preset];
			if (route) entries.push([`overrides.${mode}.${preset}`, route]);
		}
	}
	return entries;
}

/** Unlike legacy config loading, interactive saves reject rather than clamp/coerce input. */
export function parseSettings(value: unknown): RoutingConfig {
	const fields = ["version", ...PRESETS, "maxConcurrentWorkers", "defaultTimeoutMs", "maxOutputBytes"];
	if (!object(value) || fields.some((field) => !Object.hasOwn(value, field)) || Object.keys(value).some((key) => key !== "overrides" && !fields.includes(key)) || value.version !== 2) {
		return fail({ code: "invalid-config" });
	}
	for (const [field, min, max] of [["maxConcurrentWorkers", 1, 16], ["defaultTimeoutMs", 1_000, 3_600_000], ["maxOutputBytes", 8_192, 1_048_576]] as const) {
		const number = value[field];
		if (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max) fail({ code: "invalid-number", field });
	}
	for (const preset of PRESETS) {
		if (!validRoute(value[preset])) fail({ code: "invalid-config", field: preset });
	}
	const override = invalidOverride(value.overrides);
	if (override) fail({ code: "invalid-config", field: override });
	return structuredClone(value) as RoutingConfig;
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
	/** Validates opaque descriptors/cursors and reads bounded recording data. */
	readTranscript(request: unknown): TranscriptReadResult;
	getSettings(): RoutingConfig;
	/** Available models and their authoritative supported Thinking choices. */
	getModels(ctx: ExtensionContext): Array<{ id: string; thinking: Thinking[] }>;
	/** Validates and persists; publishes worker.settings-saved only after a changed save succeeds. */
	saveSettings(ctx: ExtensionContext, value: unknown): RoutingConfig;
}
