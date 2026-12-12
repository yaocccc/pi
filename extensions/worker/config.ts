import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { MODES, PRESETS, THINKING_LEVELS, expandSettings, invalidOverride, modeEnabled, validRouteModel } from "./api.ts";
import type { PresetConfig, Route, RoutingConfig, Thinking, WorkerMode, WorkerTask } from "./types";


export { MODES };
export const SESSION_MODES = ["new", "fork"] as const;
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

/** The former fast preset: removed from a legacy file rather than failing it.
 * Only valid modes are cleaned; an unknown mode is left intact for validation to reject. */
function dropLegacyFast(config: unknown): boolean {
	if (!config || typeof config !== "object") return false;
	const record = config as { fast?: unknown; overrides?: unknown };
	let dropped = "fast" in record;
	delete record.fast;
	if (record.overrides && typeof record.overrides === "object" && !Array.isArray(record.overrides)) {
		for (const [mode, routes] of Object.entries(record.overrides as Record<string, unknown>)) {
			if (!(MODES as readonly string[]).includes(mode) || !routes || typeof routes !== "object" || !("fast" in routes)) continue;
			delete (routes as { fast?: unknown }).fast;
			dropped = true;
			if (Object.keys(routes).length === 0) delete (record.overrides as Record<string, unknown>)[mode];
		}
		if (dropped && Object.keys(record.overrides).length === 0) delete record.overrides;
	}
	return dropped;
}

/** Removes the legacy explicit `backend: "pi"` from preset and override routes.
 * Former external CLI routes are rejected; their models are not pi registry ids. */
function dropLegacyBackend(config: unknown): boolean {
	if (!config || typeof config !== "object") return false;
	const record = config as Record<string, unknown>;
	const routes: Array<[string, unknown]> = PRESETS.map((preset) => [preset, record[preset]]);
	if (record.overrides && typeof record.overrides === "object" && !Array.isArray(record.overrides)) {
		for (const [mode, items] of Object.entries(record.overrides as Record<string, unknown>)) {
			if (!items || typeof items !== "object" || Array.isArray(items)) continue;
			for (const [preset, route] of Object.entries(items)) routes.push([`overrides.${mode}.${preset}`, route]);
		}
	}
	let dropped = false;
	for (const [field, route] of routes) {
		if (!route || typeof route !== "object" || !("backend" in route)) continue;
		const backend = (route as { backend?: unknown }).backend;
		if (backend !== "pi") throw new Error(`worker-settings.json 的 ${field}.backend 为 ${String(backend)}：Worker 已仅支持 pi，请改为 pi 可用的 provider/model 并删除 backend`);
		delete (route as { backend?: unknown }).backend;
		dropped = true;
	}
	return dropped;
}

function normalizeConfig(raw: unknown) {
	const expanded = expandSettings(raw);
	// version belongs to the expanded settings contract, not the file defaults.
	let migrate = Object.keys(DEFAULT_OPTIONS).some((key) => key !== "version" && !Object.hasOwn(expanded, key));
	for (const field of ["maxAutomaticRetries", "automaticDelegationEnabled", "max"]) {
		if (!Object.hasOwn(expanded, field)) continue;
		delete expanded[field];
		migrate = true;
	}
	if (dropLegacyFast(expanded)) migrate = true;
	if (dropLegacyBackend(expanded)) migrate = true;
	const config = { ...DEFAULT_OPTIONS, ...expanded } as RoutingConfig;
	config.maxConcurrentWorkers = Math.max(1, Math.min(16, Number(config.maxConcurrentWorkers) || 3));
	config.defaultTimeoutMs = Math.max(1_000, Math.min(3_600_000, Number(config.defaultTimeoutMs) || 900_000));
	config.maxOutputBytes = Math.max(8_192, Math.min(1_048_576, Number(config.maxOutputBytes) || 65_536));
	for (const preset of PRESETS) {
		const item = config[preset];
		if (!item || !validRouteModel(item)) throw new Error(`worker-settings.json 缺少有效的 ${preset}.model`);
		if (!THINKING_LEVELS.includes(item.thinking)) throw new Error(`worker-settings.json 无效的 ${preset}.thinking: ${String(item.thinking)}`);
		if ("maxOutputBytes" in item) {
			delete item.maxOutputBytes;
			migrate = true;
		}
	}
	const override = invalidOverride(config.overrides);
	if (override) throw new Error(`worker-settings.json 无效的 ${override}`);
	return { config, migrate };
}

export function validateConfig(raw: unknown): { config: RoutingConfig; warnings: string[] } {
	return { config: normalizeConfig(raw).config, warnings: [] };
}

export function splitModelId(full: string): { provider: string; id: string } | null {
	const slash = full.indexOf("/");
	if (slash <= 0 || slash === full.length - 1) return null;
	return { provider: full.slice(0, slash), id: full.slice(slash + 1) };
}

export function supportedThinking(model: Model<any>): Thinking[] {
	if (!model.reasoning) return ["off"];
	const map = (model as Model<any> & { thinkingLevelMap?: Record<string, string | null> }).thinkingLevelMap ?? {};
	const levels: Thinking[] = ["off", "minimal", "low", "medium", "high"];
	if (typeof map.xhigh === "string") levels.push("xhigh");
	if (typeof map.max === "string") levels.push("max");
	return levels.filter((level) => map[level] !== null);
}

export function loadRoutingConfig(options: { allowMissing?: boolean } = {}): { config: RoutingConfig; warnings: string[]; path: string } {
	const configPath = path.join(agentDir(), "worker-settings.json");
	if (!fs.existsSync(configPath)) {
		if (!options.allowMissing) throw new Error(`缺少 Worker 路由配置：${configPath}；请打开 Worker 设置，为 normal/deep 选择模型后保存`);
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
	if (requested && path.isAbsolute(requested)) throw new Error(`cwd 必须是当前工作区内的相对路径: ${requested}`);
	const candidate = fs.realpathSync(path.resolve(base, requested || "."));
	if (!isPathInside(base, candidate)) throw new Error(`cwd 解析后越出当前工作区: ${requested ?? "."}`);
	return candidate;
}

export function validateTask(task: WorkerTask, baseCwd: string): string[] {
	const errors: string[] = [];
	if (!MODES.includes(task.mode)) errors.push(`无效 mode: ${String(task.mode)}`);
	if (!task.objective || !task.objective.trim()) errors.push("objective 不能为空");
	if (!PRESETS.includes(task.preset)) errors.push(`无效 preset: ${String(task.preset)}`);
	if (!SESSION_MODES.includes(task.sessionMode)) errors.push(`无效 sessionMode: ${String(task.sessionMode)}`);
	if (WRITE_MODES.has(task.mode) && (!task.allowedPaths || task.allowedPaths.length === 0)) errors.push(`${task.mode} 必须提供非空 allowedPaths`);
	for (const file of task.relevantFiles ?? []) {
		if (!file.trim()) errors.push("relevantFiles 不能包含空路径");
	}
	let cwd: string | undefined;
	try {
		cwd = resolveTaskCwd(baseCwd, task.cwd);
		if (!fs.statSync(cwd).isDirectory()) errors.push(`cwd 不是目录: ${cwd}`);
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}
	for (const [label, patterns] of [["allowedPaths", task.allowedPaths], ["forbiddenPaths", task.forbiddenPaths]] as const) {
		for (const pattern of patterns ?? []) {
			if (!pattern.trim() || path.isAbsolute(pattern) || pattern.split(/[\\/]+/).includes("..")) {
				errors.push(`${label} 只能包含 cwd 下的相对路径或 glob: ${pattern}`);
				continue;
			}
			// Literals match one path in the write guard, never the directory's children.
			// An explicit trailing slash communicates directory intent even before it exists.
			const normalized = pattern.replaceAll("\\", "/").replace(/^\.\/+/, "");
			if (/[*?]/.test(normalized)) continue;
			const literal = normalized.replace(/\/+$/, "") || ".";
			let existingDirectory = false;
			if (cwd) {
				try { existingDirectory = fs.statSync(path.resolve(cwd, literal)).isDirectory(); }
				catch { /* An absent bare path may be an exact new file. */ }
			}
			if (normalized.endsWith("/") || existingDirectory) {
				errors.push(`${label} 目录声明 ${pattern} 只匹配精确路径，不匹配子文件；如需目录后代，请改为 ${literal}/**（相对 task.cwd）`);
			}
		}
	}
	return errors;
}

export function findConfiguredModel(ctx: ExtensionContext, modelId: string): Model<any> | undefined {
	const parsed = splitModelId(modelId);
	if (!parsed) return undefined;
	return ctx.modelRegistry.getAvailable().find((model) => model.provider === parsed.provider && model.id === parsed.id);
}

export function resolveRoute(task: WorkerTask, config: RoutingConfig, ctx: ExtensionContext): Route {
	const preset = task.preset;
	if (!PRESETS.includes(preset)) throw new Error(`无效 preset: ${String(preset)}`);
	if (!modeEnabled(config, task.mode)) throw new Error(`Worker 模式 ${task.mode} 已停用`);
	const override = config.overrides?.[task.mode]?.[preset];
	const setting = override ?? config[preset];
	const field = override ? `overrides.${task.mode}.${preset}` : preset;
	const thinking = setting.thinking;
	const routeReason = [`任务显式指定 ${preset}`, ...(override ? [`${task.mode} 模式覆盖 ${preset} 路由`] : [])];
	const model = findConfiguredModel(ctx, setting.model);
	if (!model) throw new Error(`${field}.model 配置的模型不可用：${setting.model}`);
	const levels = supportedThinking(model);
	if (!levels.includes(thinking)) throw new Error(`${setting.model} 不支持 thinking ${thinking}；当前最高为 ${levels.at(-1)}`);
	return {
		requestedPreset: preset,
		resolvedPreset: preset,
		modelId: setting.model,
		provider: model.provider,
		thinking,
		routeReason,
	};
}
