import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MODES, PRESETS, SETTING_LIMITS, backgroundAllowed, modeEnabled, syncRouteRef, type WorkerCapability, type SettingsErrorData } from "../../worker/api.ts";
import type { ModelAliases, PresetConfig, WorkerMode, WorkerPreset, RoutingConfig } from "../../worker/types.ts";

type GetModels = () => ReturnType<WorkerCapability["getModels"]>;

const INPUTS = {
	maxConcurrentWorkers: { title: "并发上限", scale: 1 },
	defaultTimeoutMs: { title: "默认超时（秒）", scale: 1_000 },
	maxOutputBytes: { title: "最大输出（KiB）", scale: 1_024 },
};

const PRESET_LABELS: Record<WorkerPreset, string> = {
	normal: "Normal",
	deep: "Deep",
};

const formatDuration = (milliseconds: number): string => {
	const seconds = milliseconds / 1_000;
	return seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
};
const formatOutput = (bytes: number): string => `${Math.round(bytes / 1_024)} KiB`;

const routeLabel = (route: PresetConfig): string =>
	`${route.ref ? `${route.ref} = ` : ""}${route.model || "未配置"} · ${route.thinking}`;

/** Edits one model/thinking route in place; `clearable` adds the option to drop a mode override. */
const configureRoute = async (ctx: ExtensionContext, title: string, setting: PresetConfig, getModels: GetModels, clearable = false, aliases?: ModelAliases): Promise<"kept" | "edited" | "cleared"> => {
	let result: "kept" | "edited" = "kept";
	while (true) {
		const modelLabel = `模型 · ${setting.model || "未配置"}`;
		const thinkingLabel = `Thinking · ${setting.thinking}`;
		const selected = await ctx.ui.select(`${title} 设置`, [modelLabel, thinkingLabel, ...(clearable ? ["清除覆盖"] : []), "返回"]);
		if (!selected || selected === "返回") return result;
		if (clearable && selected === "清除覆盖") return "cleared";

		const available = getModels();
		if (selected === modelLabel) {
			const availableIds = new Set(available.map((model) => model.id));
			const modelIds = [...availableIds].sort((a, b) => a.localeCompare(b));
			if (setting.model && !availableIds.has(setting.model)) modelIds.unshift(setting.model);
			const options = modelIds.map((id) =>
				`${id === setting.model ? "●" : "○"} ${id}${availableIds.has(id) ? "" : "  · 当前不可用"}`.trimEnd());
			const chosen = await ctx.ui.select(`${title} 模型`, options);
			if (!chosen) continue;
			const modelId = modelIds[options.indexOf(chosen)];
			if (!modelId) continue;
			setting.model = modelId;
			syncRouteRef(setting, aliases);
			result = "edited";
			const model = available.find((item) => item.id === modelId);
			if (model && !model.thinking.includes(setting.thinking)) {
				ctx.ui.notify(`模型不支持当前 Thinking ${setting.thinking}；已保留原值，请显式选择支持的等级`, "warning");
			}
		} else if (selected === thinkingLabel) {
			const levels = available.find((item) => item.id === setting.model)?.thinking ?? [];
			if (!levels.length) {
				ctx.ui.notify("当前模型不支持 Worker 所需的 Thinking", "warning");
				continue;
			}
			const options = levels.map((level) => `${level === setting.thinking ? "●" : "○"} ${level}`);
			const chosen = await ctx.ui.select(`${title} Thinking`, options);
			if (!chosen) continue;
			setting.thinking = levels[options.indexOf(chosen)] ?? setting.thinking;
			syncRouteRef(setting, aliases);
			result = "edited";
		}
	}
};

const overrideCount = (config: RoutingConfig, mode: WorkerMode): number =>
	PRESETS.filter((preset) => config.overrides?.[mode]?.[preset]).length;

const clearOverride = (draft: RoutingConfig, mode: WorkerMode, key: WorkerPreset | "enabled" | "allowBackground") => {
	const overrides = draft.overrides;
	const entry = overrides?.[mode];
	if (!overrides || !entry) return;
	delete entry[key];
	if (!Object.keys(entry).length) delete overrides[mode];
	if (!Object.keys(overrides).length) delete draft.overrides;
};

const overrideSummary = (config: RoutingConfig) => {
	const count = MODES.reduce((sum, mode) => sum + overrideCount(config, mode), 0);
	const disabled = MODES.filter((mode) => !modeEnabled(config, mode));
	const background = MODES.filter((mode) => config.overrides?.[mode]?.allowBackground !== undefined);
	return [count && `${count} 条`, disabled.length && `已停用：${disabled.join("、")}`, background.length && `后台覆盖：${background.join("、")}`].filter(Boolean).join(" · ") || "无";
};
const configureOverrides = async (ctx: ExtensionContext, draft: RoutingConfig, getModels: GetModels): Promise<void> => {
	while (true) {
		const modeLabels = MODES.map((mode) => {
			const count = overrideCount(draft, mode);
			return `${mode} · ${modeEnabled(draft, mode) ? "" : "已停用 · "}${count ? `${count} 条覆盖` : "继承预设"} · ${backgroundAllowed(draft, mode) ? "允许后台" : "禁止后台"}`;
		});
		const selectedMode = await ctx.ui.select("模式覆盖", [...modeLabels, "返回"]);
		const mode = MODES[modeLabels.indexOf(selectedMode ?? "")];
		if (!mode) return;
		while (true) {
			const presetLabels = PRESETS.map((preset) => {
				const route = draft.overrides?.[mode]?.[preset];
				return `${PRESET_LABELS[preset]} · ${route ? routeLabel(route) : "继承预设"}`;
			});
			const enabled = modeEnabled(draft, mode);
			const toggle = enabled ? `停用 ${mode}` : `启用 ${mode}`;
			const allowed = backgroundAllowed(draft, mode);
			const backgroundToggle = allowed ? "禁止后台运行" : "允许后台运行";
			const selectedPreset = await ctx.ui.select(`${mode} 覆盖 · ${enabled ? "已启用" : "已停用"}`, [toggle, backgroundToggle, ...presetLabels, "返回"]);
			if (selectedPreset === toggle) {
				if (enabled) ((draft.overrides ??= {})[mode] ??= {}).enabled = false;
				else clearOverride(draft, mode, "enabled");
				continue;
			}
			if (selectedPreset === backgroundToggle) {
				if (allowed === backgroundAllowed({}, mode)) ((draft.overrides ??= {})[mode] ??= {}).allowBackground = !allowed;
				else clearOverride(draft, mode, "allowBackground");
				continue;
			}
			const preset = PRESETS[presetLabels.indexOf(selectedPreset ?? "")];
			if (!preset) break;
			const existing = draft.overrides?.[mode]?.[preset];
			const route = existing ?? { ...draft[preset] };
			const result = await configureRoute(ctx, `${mode} · ${PRESET_LABELS[preset]}`, route, getModels, Boolean(existing), draft.aliases);
			if (result === "edited" && !existing) {
				((draft.overrides ??= {})[mode] ??= {})[preset] = route;
			} else if (result === "cleared") {
				clearOverride(draft, mode, preset);
			}
		}
	}
};

const menuItems = (config: RoutingConfig) => [
	...PRESETS.map((key) => ({ key, label: `${PRESET_LABELS[key]} · ${routeLabel(config[key])}` })),
	{ key: "overrides", label: `模式覆盖 · ${overrideSummary(config)}` },
	{ key: "maxConcurrentWorkers", label: `并发上限 · ${config.maxConcurrentWorkers}` },
	{ key: "defaultTimeoutMs", label: `默认超时 · ${formatDuration(config.defaultTimeoutMs)}` },
	{ key: "maxOutputBytes", label: `最大输出 · ${formatOutput(config.maxOutputBytes)}` },
	{ key: "save", label: "保存并退出" },
	{ key: "cancel", label: "取消" },
] as const;

const saveErrorMessage = (cause: unknown): string => {
	// Services can live in separate extension modules: use structured data,
	// not instanceof, and leave all validation to the capability.
	const data = cause && typeof cause === "object" && "data" in cause ? cause.data as SettingsErrorData : undefined;
	const [scope, mode, overridden] = (data?.field ?? "").split(".");
	const preset = scope === "overrides" && overridden
		? `${mode} · ${PRESET_LABELS[overridden as WorkerPreset] ?? overridden}`
		: PRESET_LABELS[data?.field as WorkerPreset] ?? data?.field ?? "";
	if (data?.code === "model-unavailable") return `${preset} 模型当前不可用：${data.model}`;
	if (data?.code === "thinking-unsupported") return `${preset} 模型不支持 ${data.thinking}`;
	if (data?.code === "invalid-config" && preset) return `${preset} 路由无效：请检查模型和 Thinking`;
	return cause instanceof Error ? cause.message : String(cause);
};

export const configureWorkerSettings = async (
	ctx: ExtensionContext,
	current: RoutingConfig,
	save: (value: unknown) => RoutingConfig,
	getModels: GetModels,
): Promise<RoutingConfig | undefined> => {
	const draft = structuredClone(current);
	const original = JSON.stringify(current);

	while (true) {
		const dirty = JSON.stringify(draft) !== original;
		const items = menuItems(draft);
		const selected = await ctx.ui.select(`Worker 设置${dirty ? "  ·  未保存" : ""}`, items.map((item) => item.label));
		const key = items.find((item) => item.label === selected)?.key;
		if (!selected || key === "cancel") {
			if (!dirty || await ctx.ui.confirm("放弃更改？", "当前修改尚未保存。")) return undefined;
			continue;
		}
		if (key === "save") {
			try { return save(draft); }
			catch (cause) { ctx.ui.notify(saveErrorMessage(cause), "warning"); }
			continue;
		}
		if (key === "normal" || key === "deep") {
			await configureRoute(ctx, PRESET_LABELS[key], draft[key], getModels, false, draft.aliases);
		} else if (key === "overrides") {
			await configureOverrides(ctx, draft, getModels);
		} else if (key) {
			const { title, scale } = INPUTS[key];
			const [min, max] = SETTING_LIMITS[key].map((bound) => bound / scale);
			const current = draft[key] / scale;
			const entered = (await ctx.ui.input(title, `${min}-${max}，当前：${current}`))?.trim();
			const value = Number(entered);
			const valid = Number.isInteger(value) && value >= min && value <= max;
			if (entered && !valid) ctx.ui.notify(`请输入 ${min}-${max} 之间的整数`, "warning");
			draft[key] = (valid ? value : current) * scale;
		}
	}
};
