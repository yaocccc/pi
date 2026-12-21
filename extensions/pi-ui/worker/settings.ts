import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkerCapability } from "../../worker/api.ts";
import type { RoutingConfig } from "../../worker/types.ts";
import { configureWorkerSettings as configureNative } from "./settings-ui.ts";

type SettingsCapability = Pick<WorkerCapability, "getSettings" | "getModels" | "saveSettings">;

/** The capability owns validation and persistence. */
export async function configureWorkerSettings(ctx: ExtensionContext, service: SettingsCapability): Promise<RoutingConfig | undefined> {
	if (!ctx.hasUI) return undefined;
	return configureNative(ctx, service.getSettings(), (value) => service.saveSettings(ctx, value), () => service.getModels(ctx));
}
