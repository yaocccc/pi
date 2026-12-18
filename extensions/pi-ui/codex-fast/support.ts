// Bundled support from pi-ui/shared/portable.ts; update via npm run sync:portable.
// Self-contained at runtime: consumers do not need the source template.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** RPC uses structured UI by default; historical wire names remain compatible. */
export const supportsStructuredUI = (ctx: ExtensionContext): boolean =>
	ctx.mode === "rpc";

// Portable: structured events
export function emitStructuredEvent(ctx: ExtensionContext, name: string, data: Record<string, unknown>): void {
	if (ctx.hasUI && supportsStructuredUI(ctx)) ctx.ui.notify(`pi-goui:event:v1:${JSON.stringify({ name, data })}`, "info");
}
