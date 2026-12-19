import { isDeepStrictEqual } from "node:util";
import { parseSettingsDraft, restoreAliasRefs, type SettingsErrorData } from "../../worker/api.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkerCapability } from "../../worker/api.ts";
import type { RoutingConfig } from "../../worker/types.ts";
import { supportsStructuredUI } from "./support.ts";
import { configureWorkerSettings as configureNative } from "./settings-ui.ts";

type SettingsCapability = Pick<WorkerCapability, "getSettings" | "getModels" | "saveSettings">;

/** Menu/RPC transport only. All authoritative writes go through the capability. */
export async function configureWorkerSettings(ctx: ExtensionContext, service: SettingsCapability): Promise<RoutingConfig | undefined> {
	if (!ctx.hasUI) return undefined;
	const current = service.getSettings();
	if (!supportsStructuredUI(ctx)) return configureNative(ctx, current, (value) => service.saveSettings(ctx, value), () => service.getModels(ctx));
	let draft: unknown = current;
	let error: SettingsErrorData | undefined;
	while (true) {
		const response = await ctx.ui.input("pi-goui:worker-settings:v1", JSON.stringify({ config: draft, original: current, models: service.getModels(ctx), error }));
		if (response === undefined) return undefined;
		let parsed;
		try { parsed = JSON.parse(response); } catch { parsed = null; }
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			error = { code: "invalid-config" };
			continue;
		}
		try {
			// A frontend that only round-trips model/thinking must not erase mode overrides.
			if (current.overrides && !Object.hasOwn(parsed, "overrides")) parsed.overrides = structuredClone(current.overrides);
			if (current.aliases && !Object.hasOwn(parsed, "aliases")) parsed.aliases = structuredClone(current.aliases);
			// A frontend that edits aliases owns its routes; stale refs may no longer match.
			if (current.aliases && isDeepStrictEqual(parsed.aliases, current.aliases)) restoreAliasRefs(parsed, current);
			return service.saveSettings(ctx, parsed);
		} catch (cause) {
			try { draft = parseSettingsDraft(parsed); } catch { /* Keep the last structurally valid draft. */ }
			// Providers may be loaded by another extension's module loader; the
			// structured error contract must not depend on shared class identity.
			const data = cause && typeof cause === "object" && "data" in cause ? cause.data : undefined;
			error = data && typeof data === "object" && "code" in data
				? data as SettingsErrorData
				: { code: "save-failed", message: cause instanceof Error ? cause.message : String(cause) };
		}
	}
}
