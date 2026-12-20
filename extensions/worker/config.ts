import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { LEGACY_MODES, MODES, PRESETS, SESSION_MODES, SETTING_LIMITS, THINKING_LEVELS, expandSettings, invalidOverride, migrateLegacySettings, modeEnabled, validRouteModel } from "./api.ts";
import type { PresetConfig, Route, RoutingConfig, Thinking, WorkerMode, WorkerTask } from "./types";

export { MODES, SESSION_MODES };
export const WRITE_MODES = new Set<WorkerMode>(["executor"]);

export const DEFAULT_OPTIONS = {
	version: 2,
	maxConcurrentWorkers: 3,
	defaultTimeoutMs: 900_000,
	maxOutputBytes: 65_536,
};

export function agentDir(): string {
	return path.resolve(process.env.PI_CODING_AGENT_DIR || getAgentDir());
}

/** Keep explicit overrides and alias references, even when identical to the current default. */
export function serializeSettings(config: RoutingConfig) {
	const { version: _version, aliases, normal, deep, overrides, ...options } = config;
	const compact = (route: PresetConfig) => route.ref ?? `${route.model}:${route.thinking}`;
	const modes = Object.entries(overrides ?? {}).map(([mode, entry]) => {
		const routes: Record<string, string | boolean> = {};
		if (entry.enabled !== undefined) routes.enabled = entry.enabled;
		if (entry.allowBackground !== undefined) routes.allowBackground = entry.allowBackground;
		for (const preset of PRESETS) {
			const route = entry[preset];
			if (route) routes[preset] = compact(route);
		}
		return [mode, routes];
	});
	return {
		...(aliases && { aliases }),
		preset: { normal: compact(normal), deep: compact(deep) },
		...(overrides && { overrides: Object.fromEntries(modes) }),
		...options,
	};
}

export function writeRoutingConfig(filePath: string, config: RoutingConfig): void {
	const value = serializeSettings(config);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const temp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
	fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	fs.renameSync(temp, filePath);
}

/** Clean the removed fast preset only in known modes. Former external CLI
 * routes must still be rejected, including in otherwise invalid overrides. */
function migrateRoutes(config: Record<string, unknown>): boolean {
	let droppedFast = "fast" in config;
	delete config.fast;
	let droppedBackend = false;
	function stripBackend(field: string, route: unknown) {
		if (!route || typeof route !== "object" || !("backend" in route)) return;
		if (route.backend !== "pi") throw new Error(`worker-settings.json: ${field}.backend is ${String(route.backend)}. Worker only supports pi. Select a provider/model available in pi and remove backend.`);
		delete route.backend;
		droppedBackend = true;
	}
	for (const preset of PRESETS) stripBackend(preset, config[preset]);
	const overrides = config.overrides;
	if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
		for (const [mode, routes] of Object.entries(overrides as Record<string, unknown>)) {
			if (!routes || typeof routes !== "object") continue;
			if (((MODES as readonly string[]).includes(mode) || Object.hasOwn(LEGACY_MODES, mode)) && "fast" in routes) {
				delete routes.fast;
				droppedFast = true;
				if (!Object.keys(routes).length) Reflect.deleteProperty(overrides, mode);
			}
			if (Array.isArray(routes)) continue;
			for (const [preset, route] of Object.entries(routes)) stripBackend(`overrides.${mode}.${preset}`, route);
		}
		if (droppedFast && !Object.keys(overrides).length) delete config.overrides;
	}
	return droppedFast || droppedBackend;
}

const optionFields = Object.keys(SETTING_LIMITS) as (keyof typeof SETTING_LIMITS)[];

export function normalizeConfig(raw: unknown) {
	const expanded = expandSettings(raw);
	// version belongs to the expanded settings contract, not the file defaults.
	let migrate = optionFields.some((key) => !Object.hasOwn(expanded, key));
	for (const field of ["maxAutomaticRetries", "automaticDelegationEnabled", "max"]) {
		if (!Object.hasOwn(expanded, field)) continue;
		delete expanded[field];
		migrate = true;
	}
	if (migrateRoutes(expanded)) migrate = true;
	const override = invalidOverride(expanded.overrides);
	if (override) throw new Error(`worker-settings.json 无效的 ${override}`);
	if (migrateLegacySettings(expanded)) migrate = true;
	const config = { ...DEFAULT_OPTIONS, ...expanded } as RoutingConfig;
	for (const field of optionFields) {
		const [min, max] = SETTING_LIMITS[field];
		const value = config[field];
		config[field] = Math.max(min, Math.min(max, Number(value) || DEFAULT_OPTIONS[field]));
	}
	for (const preset of PRESETS) {
		const item = config[preset];
		if (!item || !validRouteModel(item)) throw new Error(`worker-settings.json 缺少有效的 ${preset}.model`);
		if (!THINKING_LEVELS.includes(item.thinking)) throw new Error(`worker-settings.json 无效的 ${preset}.thinking: ${String(item.thinking)}`);
		if ("maxOutputBytes" in item) {
			delete item.maxOutputBytes;
			migrate = true;
		}
	}
	return { config, migrate };
}

export function supportedThinking(model: Model<any>): Thinking[] {
	if (!model.reasoning) return ["off"];
	const map = model.thinkingLevelMap;
	return THINKING_LEVELS.filter(level => level === "xhigh" || level === "max"
		? typeof map?.[level] === "string"
		: map?.[level] !== null);
}

export function loadRoutingConfig(options: { allowMissing?: boolean } = {}): { config: RoutingConfig; warnings: string[]; path: string } {
	const configPath = path.join(agentDir(), "worker-settings.json");
	if (!fs.existsSync(configPath)) {
		if (!options.allowMissing) throw new Error(`Missing Worker routing config: ${configPath}. Open Worker settings, select models for normal and deep, then save.`);
		// An unsaved settings draft, never a runnable default route. Saving still
		// validates every model/thinking pair against the available registry.
		return { config: { ...DEFAULT_OPTIONS, normal: { model: "", thinking: "off" }, deep: { model: "", thinking: "off" } }, warnings: [], path: configPath };
	}
	let current: unknown;
	try {
		current = JSON.parse(fs.readFileSync(configPath, "utf8"));
	} catch (error) {
		throw new Error(`worker-settings.json 无法解析，已保留原文件：${error instanceof Error ? error.message : String(error)}`);
	}
	const { config, migrate } = normalizeConfig(current);
	if (migrate) writeRoutingConfig(configPath, config);
	return { config, warnings: [], path: configPath };
}

export function isPathInside(base: string, candidate: string): boolean {
	const relative = path.relative(base, candidate);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function resolveTaskCwd(baseCwd: string, requested?: string): string {
	const base = fs.realpathSync(baseCwd);
	if (requested && path.isAbsolute(requested)) throw new Error(`cwd must be a relative path within the current workspace: ${requested}`);
	const candidate = fs.realpathSync(path.resolve(base, requested || "."));
	if (!isPathInside(base, candidate)) throw new Error(`cwd resolves outside the current workspace: ${requested ?? "."}`);
	return candidate;
}

export function validateTask(task: WorkerTask, baseCwd: string): string[] {
	const errors: string[] = [];
	if (!MODES.includes(task.mode)) errors.push(`Invalid mode: ${String(task.mode)}`);
	if (!task.objective || !task.objective.trim()) errors.push("objective must not be empty");
	if (!PRESETS.includes(task.preset)) errors.push(`Invalid preset: ${String(task.preset)}`);
	if (!SESSION_MODES.includes(task.sessionMode)) errors.push(`Invalid sessionMode: ${String(task.sessionMode)}`);
	if (WRITE_MODES.has(task.mode) && (!task.allowedPaths || task.allowedPaths.length === 0)) errors.push(`${task.mode} requires nonempty allowedPaths`);
	for (const file of task.relevantFiles ?? []) {
		if (!file.trim()) errors.push("relevantFiles must not contain empty paths");
	}
	let cwd: string | undefined;
	try {
		cwd = resolveTaskCwd(baseCwd, task.cwd);
		if (!fs.statSync(cwd).isDirectory()) errors.push(`cwd is not a directory: ${cwd}`);
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}
	for (const [label, patterns] of [["allowedPaths", task.allowedPaths], ["forbiddenPaths", task.forbiddenPaths]] as const) {
		for (const pattern of patterns ?? []) {
			if (!pattern.trim() || path.isAbsolute(pattern) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(pattern)) {
				errors.push(`${label} must contain only relative paths or globs under cwd: ${pattern}`);
				continue;
			}
			// Literals match one path in the write guard, never the directory's children.
			// An explicit trailing slash communicates directory intent even before it exists.
			const normalized = pattern.replaceAll("\\", "/").replace(/^\.\/+/, "");
			if (/[*?]/.test(normalized)) continue;
			const literal = normalized.replace(/\/+$/, "") || ".";
			if (!normalized.endsWith("/")) {
				try {
					if (!cwd || !fs.statSync(path.resolve(cwd, literal), { throwIfNoEntry: false })?.isDirectory()) continue;
				} catch { continue; } // An absent bare path may be an exact new file.
			}
			errors.push(`${label}: ${pattern} matches only the directory itself. For descendants, use ${literal}/** relative to task.cwd.`);
		}
	}
	return errors;
}

export function configuredThinking(available: readonly Model<any>[], modelId: string): Thinking[] | undefined {
	const model = available.find((model) => `${model.provider}/${model.id}` === modelId);
	return model && supportedThinking(model);
}

export function resolveRoute(task: WorkerTask, config: RoutingConfig, ctx: ExtensionContext): Route {
	const preset = task.preset;
	if (!PRESETS.includes(preset)) throw new Error(`Invalid preset: ${String(preset)}`);
	if (!modeEnabled(config, task.mode)) throw new Error(`Worker 模式 ${task.mode} 已停用`);
	const override = config.overrides?.[task.mode]?.[preset];
	const { model: modelId, thinking } = override ?? config[preset];
	const field = override ? `overrides.${task.mode}.${preset}` : preset;
	const levels = configuredThinking(ctx.modelRegistry.getAvailable(), modelId);
	if (!levels) throw new Error(`${field}.model 配置的模型不可用：${modelId}`);
	if (!levels.includes(thinking)) throw new Error(`${modelId} 不支持 thinking ${thinking}；当前最高为 ${levels.at(-1)}`);
	const routeReason = [`任务显式指定 ${preset}`, ...(override ? [`${task.mode} 模式覆盖 ${preset} 路由`] : [])];
	return { preset, modelId, thinking, routeReason };
}
