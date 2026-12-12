import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeRoutingConfig, supportedThinking } from "./config.ts";
import { parseSettings, routeEntries, SettingsError } from "./api.ts";
import type { RoutingConfig } from "./types.ts";

export function saveWorkerSettings(ctx: ExtensionContext, value: unknown, configPath: string): RoutingConfig {
	const config = parseSettings(value);
	const available = ctx.modelRegistry.getAvailable();
	for (const [field, setting] of routeEntries(config, { enabledOnly: true })) {
		const model = available.find((model) => `${model.provider}/${model.id}` === setting.model);
		if (!model) throw new SettingsError({ code: "model-unavailable", field, model: setting.model });
		if (!supportedThinking(model).includes(setting.thinking)) throw new SettingsError({ code: "thinking-unsupported", field, model: setting.model, thinking: setting.thinking });
	}
	try { writeRoutingConfig(configPath, config); }
	catch (error) { throw new SettingsError({ code: "save-failed", message: error instanceof Error ? error.message : String(error) }); }
	return config;
}
