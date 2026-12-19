import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { configuredThinking, writeRoutingConfig } from "./config.ts";
import { parseSettings, routeEntries, SettingsError } from "./api.ts";
import type { RoutingConfig } from "./types.ts";

export function saveWorkerSettings(ctx: ExtensionContext, value: unknown, configPath: string): RoutingConfig {
	const config = parseSettings(value);
	const available = ctx.modelRegistry.getAvailable();
	for (const [field, { model, thinking }] of routeEntries(config, { enabledOnly: true })) {
		const levels = configuredThinking(available, model);
		if (!levels) throw new SettingsError({ code: "model-unavailable", field, model });
		if (!levels.includes(thinking)) throw new SettingsError({ code: "thinking-unsupported", field, model, thinking });
	}
	try { writeRoutingConfig(configPath, config); }
	catch (error) { throw new SettingsError({ code: "save-failed", message: error instanceof Error ? error.message : String(error) }); }
	return config;
}
