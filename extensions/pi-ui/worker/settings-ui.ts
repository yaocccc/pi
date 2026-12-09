import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BACKENDS, MODES, PRESETS, backendThinking, routeEntries, type WorkerCapability, type SettingsErrorData } from "../../worker/api.ts";
import type { PresetConfig, WorkerMode, WorkerPreset, RoutingConfig } from "../../worker/types.ts";

type GetModels = () => ReturnType<WorkerCapability["getModels"]>;

type MenuKey = WorkerPreset | "overrides" | "maxConcurrentWorkers" | "defaultTimeoutMs" | "maxOutputBytes" | "save" | "cancel";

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
	`${route.backend && route.backend !== "pi" ? `${route.backend} · ` : ""}${route.model || "未配置"} · ${route.thinking}`;

/** Edits one backend/model/thinking route in place; `clearable` adds the option to drop a mode override. */
const configureRoute = async (ctx: ExtensionContext, title: string, setting: PresetConfig, getModels: GetModels, clearable = false): Promise<"kept" | "edited" | "cleared"> => {
	let result: "kept" | "edited" = "kept";
	while (true) {
		const backend = setting.backend ?? "pi";
		const externalLevels = backendThinking(setting);
		const items = [
			{ key: "backend", label: `后端 · ${backend}` },
			{ key: "model", label: `模型 · ${setting.model || "未配置"}` },
			{ key: "thinking", label: `Thinking · ${setting.thinking}` },
			...(clearable ? [{ key: "clear", label: "清除覆盖" }] : []),
			{ key: "back", label: "返回" },
		];
		const selected = await ctx.ui.select(`${title} 设置`, items.map((item) => item.label));
		if (!selected) return result;
		const key = items.find((item) => item.label === selected)?.key;
		if (key === "back") return result;
		if (key === "clear") return "cleared";

		if (key === "backend") {
			const options = BACKENDS.map((item) => `${item === backend ? "●" : "○"} ${item}`);
			const chosen = BACKENDS[options.indexOf(await ctx.ui.select(`${title} 后端`, options) ?? "")];
			if (!chosen || chosen === backend) continue;
			// Model names are not portable between CLIs: the old one must be re-chosen.
			if (chosen === "pi") delete setting.backend; else setting.backend = chosen;
			setting.model = "";
			result = "edited";
			ctx.ui.notify(chosen === "pi" ? "已切换到 pi：请重新选择模型和 Thinking" : `已切换到 ${chosen} CLI：请填写其模型名并确认 Thinking。该后端不校验 allowedPaths，fork 任务按 new 执行`, "info");
			continue;
		}
		if (externalLevels) {
			// The CLI owns its model list; pi can only offer its effort vocabulary.
			if (key === "model") {
				const entered = (await ctx.ui.input(`${title} 模型（${backend} CLI 的模型名）`, setting.model || (backend === "codex" ? "例如 gpt-5-codex" : "例如 sonnet")))?.trim();
				if (!entered) continue;
				setting.model = entered;
				result = "edited";
			} else if (key === "thinking") {
				const options = externalLevels.map((level) => `${level === setting.thinking ? "●" : "○"} ${level}`);
				const level = externalLevels[options.indexOf(await ctx.ui.select(`${title} Thinking`, options) ?? "")];
				if (!level) continue;
				setting.thinking = level;
				result = "edited";
			}
			continue;
		}
		const available = getModels();
		if (key === "model") {
			const availableIds = new Set(available.map((model) => model.id));
			const modelIds = [...availableIds].sort((a, b) => a.localeCompare(b));
			if (setting.model && !availableIds.has(setting.model)) modelIds.unshift(setting.model);
			const options = modelIds.map((modelId) => [
				modelId === setting.model ? "●" : "○",
				modelId,
				availableIds.has(modelId) ? "" : " · 当前不可用",
			].join(" ").trimEnd());
			const chosen = await ctx.ui.select(`${title} 模型`, options);
			if (!chosen) continue;
			const modelId = modelIds[options.indexOf(chosen)];
			if (!modelId) continue;
			setting.model = modelId;
			result = "edited";
			const model = available.find((item) => item.id === modelId);
			if (model && !model.thinking.includes(setting.thinking)) {
				ctx.ui.notify(`模型不支持当前 Thinking ${setting.thinking}；已保留原值，请显式选择支持的等级`, "warning");
			}
		} else if (key === "thinking") {
			const model = available.find((item) => item.id === setting.model);
			const levels = model?.thinking ?? [];
			if (!levels.length) {
				ctx.ui.notify("当前模型不支持 Worker 所需的 Thinking", "warning");
				continue;
			}
			const options = levels.map((level) => `${level === setting.thinking ? "●" : "○"} ${level}`);
			const chosen = await ctx.ui.select(`${title} Thinking`, options);
			if (!chosen) continue;
			setting.thinking = levels[options.indexOf(chosen)] ?? setting.thinking;
			result = "edited";
		}
	}
};

const overrideCount = (config: RoutingConfig, mode?: WorkerMode): number =>
	routeEntries(config).filter(([field]) => field.startsWith(mode ? `overrides.${mode}.` : "overrides.")).length;

/** Mode → preset → route. An override exists only after an explicit choice; empty containers are pruned. */
const configureOverrides = async (ctx: ExtensionContext, draft: RoutingConfig, getModels: GetModels): Promise<void> => {
	while (true) {
		const modeLabels = MODES.map((mode) => `${mode} · ${overrideCount(draft, mode) ? `${overrideCount(draft, mode)} 条覆盖` : "继承预设"}`);
		const selectedMode = await ctx.ui.select("模式覆盖", [...modeLabels, "返回"]);
		const mode = MODES[modeLabels.indexOf(selectedMode ?? "")];
		if (!mode) return;
		while (true) {
			const presetLabels = PRESETS.map((preset) => {
				const route = draft.overrides?.[mode]?.[preset];
				return `${PRESET_LABELS[preset]} · ${route ? routeLabel(route) : "继承预设"}`;
			});
			const selectedPreset = await ctx.ui.select(`${mode} 覆盖`, [...presetLabels, "返回"]);
			const preset = PRESETS[presetLabels.indexOf(selectedPreset ?? "")];
			if (!preset) break;
			const existing = draft.overrides?.[mode]?.[preset];
			const route = existing ?? { ...draft[preset] };
			const result = await configureRoute(ctx, `${mode} · ${PRESET_LABELS[preset]}`, route, getModels, Boolean(existing));
			if (result === "edited" && !existing) {
				((draft.overrides ??= {})[mode] ??= {})[preset] = route;
			} else if (result === "cleared" && draft.overrides?.[mode]) {
				delete draft.overrides[mode]![preset];
				if (!Object.keys(draft.overrides[mode]!).length) delete draft.overrides[mode];
				if (!Object.keys(draft.overrides).length) delete draft.overrides;
			}
		}
	}
};

const inputInteger = async (
	ctx: ExtensionContext,
	title: string,
	placeholder: string,
	current: number,
	minimum: number,
	maximum: number,
): Promise<number> => {
	const entered = (await ctx.ui.input(title, placeholder))?.trim();
	if (!entered) return current;
	const value = Number(entered);
	if (!Number.isInteger(value) || value < minimum || value > maximum) {
		ctx.ui.notify(`请输入 ${minimum}-${maximum} 之间的整数`, "warning");
		return current;
	}
	return value;
};

const menuItems = (config: RoutingConfig): Array<{ key: MenuKey; label: string }> => [
	...PRESETS.map((preset) => ({
		key: preset,
		label: `${PRESET_LABELS[preset]} · ${routeLabel(config[preset])}`,
	})),
	{ key: "overrides", label: `模式覆盖 · ${overrideCount(config) ? `${overrideCount(config)} 条` : "无"}` },
	{ key: "maxConcurrentWorkers", label: `并发上限 · ${config.maxConcurrentWorkers}` },
	{ key: "defaultTimeoutMs", label: `默认超时 · ${formatDuration(config.defaultTimeoutMs)}` },
	{ key: "maxOutputBytes", label: `最大输出 · ${formatOutput(config.maxOutputBytes)}` },
	{ key: "save", label: "保存并退出" },
	{ key: "cancel", label: "取消" },
];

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
	if (data?.code === "invalid-config" && preset) return `${preset} 路由无效：请检查后端、模型和 Thinking`;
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
		if (key && PRESETS.includes(key as WorkerPreset)) {
			await configureRoute(ctx, PRESET_LABELS[key as WorkerPreset], draft[key as WorkerPreset], getModels);
		} else if (key === "overrides") {
			await configureOverrides(ctx, draft, getModels);
		} else if (key === "maxConcurrentWorkers") {
			draft.maxConcurrentWorkers = await inputInteger(ctx, "并发上限", `1-16，当前：${draft.maxConcurrentWorkers}`, draft.maxConcurrentWorkers, 1, 16);
		} else if (key === "defaultTimeoutMs") {
			const seconds = await inputInteger(ctx, "默认超时（秒）", `1-3600，当前：${draft.defaultTimeoutMs / 1_000}`, draft.defaultTimeoutMs / 1_000, 1, 3_600);
			draft.defaultTimeoutMs = seconds * 1_000;
		} else if (key === "maxOutputBytes") {
			const kibibytes = await inputInteger(ctx, "最大输出（KiB）", `8-1024，当前：${draft.maxOutputBytes / 1_024}`, draft.maxOutputBytes / 1_024, 8, 1_024);
			draft.maxOutputBytes = kibibytes * 1_024;
		}
	}
};
